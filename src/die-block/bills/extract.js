/**
 * Read a scanned vendor bill into structured data with Claude (vision +
 * structured JSON output), through the backend's shared Claude helper
 * (src/lib/claude.js: streamed, server-side fallback, refusal and cut-off
 * handling, PDFs sent as documents, large photos shrunk).
 *
 * A person always confirms the result before any check runs, so the prompt
 * asks for what is printed and nothing else. Tests swap the reader with
 * setExtractor().
 */

import { askJson, mediaBlock, ClaudeError } from '../../lib/claude.js';
import { llmModel, llmApiKey } from '../config.js';

/*
  The API allows at most 16 fields that can be one of several types (a number
  or null, say). Numbers keep null for "not printed"; text fields and sizes use
  "" and [] instead, and fromReader() turns those back into null, so the rest
  of the portal sees the same shape as before.
*/
const NUM = { anyOf: [{ type: 'number' }, { type: 'null' }] };
const STR = { type: 'string' };
const TEXT_FIELDS = ['vendor_name', 'vendor_gstin', 'vendor_state', 'invoice_no'];

/** "" -> null for text fields, [] -> null for sizes. */
export function fromReader(out) {
	const r = { ...out };
	for (const k of TEXT_FIELDS) if (typeof r[k] === 'string' && !r[k].trim()) r[k] = null;
	r.lines = (r.lines || []).map((ln) => ({
		...ln,
		items: (ln.items || []).map((it) => ({
			...it,
			unit: typeof it.unit === 'string' && !it.unit.trim() ? null : it.unit,
			size_cm: Array.isArray(it.size_cm) && it.size_cm.length ? it.size_cm : null,
		})),
	}));
	return r;
}

export const SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['vendor_name', 'vendor_gstin', 'vendor_state', 'invoice_no', 'invoice_date', 'po_numbers', 'lines', 'header_charges', 'taxable_value', 'cgst', 'sgst', 'igst', 'round_off', 'total'],
	properties: {
		vendor_name: STR,
		vendor_gstin: STR,
		vendor_state: STR,
		invoice_no: STR,
		invoice_date: { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] },
		po_numbers: { type: 'array', items: { type: 'string' } },
		lines: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['description', 'items', 'line_total'],
				properties: {
					description: { type: 'string' },
					items: {
						type: 'array',
						items: {
							type: 'object',
							additionalProperties: false,
							required: ['label', 'qty', 'unit', 'rate', 'amount', 'size_cm'],
							properties: {
								label: { type: 'string' },
								qty: NUM,
								unit: STR,
								rate: NUM,
								amount: NUM,
								size_cm: { type: 'array', items: { type: 'number' } },
							},
						},
					},
					line_total: NUM,
				},
			},
		},
		header_charges: {
			type: 'array',
			items: { type: 'object', additionalProperties: false, required: ['label', 'amount'], properties: { label: { type: 'string' }, amount: NUM } },
		},
		taxable_value: NUM,
		cgst: NUM,
		sgst: NUM,
		igst: NUM,
		round_off: NUM,
		total: NUM,
	},
};

/** The reading instructions. The examples are made up; the buyer's name comes from Settings. */
export function prompt(buyer) {
	const who = buyer ? `${buyer} (the buyer)` : 'the buyer named on the bill';
	return `This is a scanned tax invoice from a supplier of cutting dies, emboss or foil blocks, positive or negative films, EP or foil stamping job work to ${who}. Read it and return the data as JSON in the given schema.

Rules:
- Copy what is printed. Do not calculate, correct or guess. For anything not printed use null for a
  number or date, "" for text, and [] for size_cm.
- Ignore handwriting, rubber stamps, signatures and the buyer's own receipt stamps (for example "Date",
  "Sl. No.", "NON GRN").
- vendor_* is the supplier (the seller), never the buyer. vendor_state is the supplier's state.
- invoice_date as YYYY-MM-DD. Dates on these bills are day first (23-11-26 is 23 November 2026).
- po_numbers: every PO or order number quoted anywhere on the bill, one entry per number
  ("PO No:- 101 & 102" gives "101" and "102"; "PO NO 1201/1202" gives "1201" and "1202"; a range such as
  "PO NO 1201 TO 1205" is copied whole as one entry, "1201 TO 1205"; a PO number with
  a year such as "CDC/FOIL-PO/12/26-27" is copied whole).
- lines: one entry per numbered line of goods. description is the full description text of that line,
  including any extra text printed under it (sizes, job codes, CHNO, PO NO). items are the priced parts:
  * A die line has several priced sub-items under the die name (cutting and creasing rule, perforation or
    "per forting", capsules, corner clips, plywood). Give each as an item with its label, the quantity and
    unit printed in its text (for example 500 and "inch" from (500" x Per Inch Rs- 5.00)), the rate (5.00)
    and the amount in the amount column. An item with no printed quantity or rate, such as Corner Clip(4Pcs)
    or 18mm Plywood-(30x40), has qty null and rate null.
  * A line printed in one row with quantity, rate and amount columns has one item with those values
    (for example a film or die priced by square inch: the square inches as qty, unit "sq inch"; foil stamping
    priced per impression: the impressions as qty).
    If a size such as "7.5cm x 12.5cm" is printed for it, give size_cm as [7.5, 12.5]; otherwise [].
  line_total is the line's amount; for a die line with several sub-items, the sum printed or null.
- header_charges: invoice-level charges that are not goods lines, such as delivery charge or freight
  (keep the label as printed, even if misspelt).
- taxable_value is the value before tax (including header charges if the bill adds them before tax).
- cgst, sgst, igst are tax amounts in rupees (not rates); round_off is signed as printed; total is the
  grand total.
`;
}

export class ExtractionError extends Error {}

let extractor = null;

/** For tests: replace the reader with fn(data, contentType, vendor, buyer). Pass null to restore. */
export function setExtractor(fn) {
	extractor = fn;
}

function friendly(e) {
	const status = e?.status;
	if (status === 401 || status === 403) return 'The ANTHROPIC_API_KEY was refused. Type the bill in by hand.';
	if (status === 429) return 'The invoice reader is busy (rate limited). Try again in a minute.';
	if (status) return `The invoice reader failed (${status}). Try again, or type the bill in.`;
	if (e?.name === 'APIConnectionError' || e?.name === 'APIConnectionTimeoutError') return 'Could not reach the invoice reader. Try again, or type the bill in.';
	if (e instanceof ClaudeError) {
		if (/declined/i.test(e.message)) return 'The invoice reader declined this scan. Type the bill in by hand.';
		if (/cut off/i.test(e.message)) return 'The bill is too long to read in one go. Type it in by hand.';
		if (/JSON/i.test(e.message)) return 'The invoice reader returned unreadable data. Try again, or type the bill in.';
		return `${e.message} Type the bill in by hand.`;
	}
	return null;
}

export async function claudeExtract(data, contentType, vendor, buyer = '') {
	if (!llmApiKey()) throw new ExtractionError('Invoice reading is not set up (ANTHROPIC_API_KEY is empty). Type the bill in by hand.');
	const hint = vendor ? `\nThe coordinator says the supplier is ${vendor.name}.` : '';
	try {
		const scan = await mediaBlock(Buffer.from(data), contentType);
		const { data: out, model } = await askJson({
			model: llmModel(),
			maxTokens: 16000,
			effort: 'high',
			schema: SCHEMA,
			content: [scan, { type: 'text', text: prompt(buyer) + hint }],
			feature: 'die-block-bills',
		});
		return { ...fromReader(out), _model: model };
	} catch (e) {
		const msg = friendly(e);
		if (msg) throw new ExtractionError(msg);
		throw e;
	}
}

export async function extract(data, contentType, vendor, buyer = '') {
	return (extractor || claudeExtract)(data, contentType, vendor, buyer);
}
