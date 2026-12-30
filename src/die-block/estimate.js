/**
 * Tentative value of an order from its measurement and the vendor's rate card.
 * Pure functions. Amounts in rupees, before GST and before bill-level charges.
 */

import { FORMULA_DIE, FORMULA_BLOCK, FORMULA_PLATE, FORMULA_SQ_INCH } from './config.js';
import { money, roundHalfUp, roundToHalf, sumMoney } from './money.js';

/** '1040X725', '1040 x 724 mm' -> '1040X724 MM'; '940X625MM' -> '940X625 MM'. */
export function normaliseWoodSize(text) {
	if (!text) return null;
	const m = /(\d{3,4})\s*[xX*]\s*(\d{3,4})/.exec(text);
	if (!m) return String(text).trim().toUpperCase();
	const w = Number(m[1]);
	let hgt = Number(m[2]);
	if (w === 1040 && (hgt === 724 || hgt === 725)) hgt = 724;
	return `${w}X${hgt} MM`;
}

/** A number as Python's Decimal printed it in labels: 22.5 -> "22.5", 22 -> "22.0" when it came from a float sum. */
const num = (v) => (Number.isInteger(v) ? `${v}.0` : String(v));

function line(code, label, qty, unit, rate) {
	return { code, label, qty: roundHalfUp(qty, 3), unit, rate: Number(rate), amount: money(qty * rate) };
}

function result(lines, warnings, extra = {}) {
	return { lines, total: sumMoney(lines.map((l) => l.amount)), available: true, warnings, ...extra };
}

export function estimateDie(card, totalIn, perforationIn, woodSize) {
	const r = card.rates;
	const total = Number(totalIn);
	const perf = Number(perforationIn || 0);
	const lines = [
		line('rule', 'Cutting and creasing rule (2pt)', total - perf, 'inch', r.rule_per_in),
		line('perforation', 'Perforation rule', perf, 'inch', r.perforation_per_in),
		line('corner_clips', 'Corner clips, set of 4', 1, 'die', r.corner_clips_per_die),
	];
	const warnings = [];
	const ws = normaliseWoodSize(woodSize);
	const board = ws ? (card.boards || {})[ws] : null;
	if (board) {
		const sqft = (Number(board.w_in) * Number(board.h_in)) / 144;
		lines.push(line('plywood', `18 mm plywood ${board.w_in} x ${board.h_in} in`, sqft, 'sq ft', r.plywood_per_sqft));
	} else {
		warnings.push(`No billed board size on the rate card for wood size ${ws || '(blank)'}; plywood left out.`);
	}
	return result(lines, warnings);
}

export function estimateBlock(card, widthCm, heightCm, pieces) {
	const r = card.rates;
	const border = Number(r.border_cm ?? 2);
	const w = roundHalfUp(Number(widthCm) + border, 6);
	const hgt = roundHalfUp(Number(heightCm) + border, 6);
	const area = w * hgt;
	const lines = [line('block', `Block ${num(w)} x ${num(hgt)} cm x ${pieces} pcs`, area * Number(pieces), 'sq cm', r.per_sqcm)];
	return result(lines, [], { size_cm: { w, h: hgt } });
}

export function estimatePlate(card, widthCm, heightCm) {
	const r = card.rates;
	const border = Number(r.border_cm ?? 2);
	const w = roundToHalf(Number(widthCm) + border);
	const hgt = roundToHalf(Number(heightCm) + border);
	const area = w * hgt;
	const lines = [
		line('male', `Male plate, plastic base ${w} x ${hgt} cm`, area, 'sq cm', r.male_per_sqcm),
		line('female', `Female plate, metal base ${w} x ${hgt} cm`, area, 'sq cm', r.female_per_sqcm),
	];
	return result(lines, [], { size_cm: { w, h: hgt } });
}

/** Commercial dies and blocks, positive films: square inches x the rate, never below the card's minimum. */
export function estimateSqInch(card, sqIn) {
	const r = card.rates;
	const lines = [line('sq_inch', 'Area', Number(sqIn), 'sq inch', r.per_sq_inch)];
	const warnings = [];
	const min = Number(r.minimum || 0);
	if (min && lines[0].amount < min) {
		lines[0] = { ...lines[0], amount: money(min) };
		warnings.push(`Below the minimum charge: ${min}.`);
	}
	return result(lines, warnings);
}

/**
 * Estimate from a rate card and the order's (corrected) figures.
 * die: total_in, perforation_in, wood_size; foil_block: width_cm, height_cm, pieces;
 * emboss_block: width_cm, height_cm; per-square-inch types: sq_inch.
 */
export function estimate(card, toolType, m) {
	if (toolType === 'ep') return { lines: [], total: null, available: false, warnings: ['EP has no fixed rate, so no tentative value.'] };
	if (!card) return { lines: [], total: null, available: false, warnings: ['The vendor has no rate card for this tool type.'] };
	const need = (k) => {
		if (m?.[k] === undefined || m?.[k] === null || m?.[k] === '' || !Number.isFinite(Number(m[k]))) throw new MissingFigure(k);
		return Number(m[k]);
	};
	try {
		if (card.formula === FORMULA_DIE) return estimateDie(card, need('total_in'), m.perforation_in || 0, m.wood_size);
		if (card.formula === FORMULA_BLOCK) return estimateBlock(card, need('width_cm'), need('height_cm'), m.pieces || 1);
		if (card.formula === FORMULA_PLATE) return estimatePlate(card, need('width_cm'), need('height_cm'));
		if (card.formula === FORMULA_SQ_INCH) return estimateSqInch(card, need('sq_inch'));
	} catch (e) {
		if (e instanceof MissingFigure) return { lines: [], total: null, available: false, warnings: [`Measurement incomplete: '${e.field}'`] };
		throw e;
	}
	throw new Error(`Unknown formula ${card.formula}`);
}

class MissingFigure extends Error {
	constructor(field) {
		super(field);
		this.field = field;
	}
}
