/**
 * When a delivery date read from a WhatsApp message may be trusted.
 *
 * Claude finds the date; this file decides. Everything here is plain text
 * matching on the message itself, with no model involved, so a date is saved
 * without a person only when the supplier's own words carry all of it:
 * a PO number, a full calendar date, delivery (not dispatch), nothing partial
 * or doubtful. Any reason returned sends the reading to the "Please confirm"
 * list, in words the buyer can act on.
 *
 * Pure functions: no database, no network (tests/delivery-rules.test.js).
 */

const MONTHS = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_WORDS = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');
const DAY_MS = 86400000;

/** The furthest ahead a promised date is believed without a person. */
export const MAX_DAYS_AHEAD = 120;

// ── PO numbers ──────────────────────────────────────────────────────────────

/**
 * The PO numbers written in a text: "PO04321_26_27", "PO 4321", "P.O. no. 4321".
 * A number with no "PO" in front is not taken: it may be a weight or a bill.
 *
 * @returns {{ seq: number, fy: string|null }[]} distinct, in order
 */
export function poRefs(text) {
  const s = String(text || '');
  const out = [];
  const re = /\bp\.?\s?o\.?\s*(?:no|num|number|#)?\s*[.:#-]?\s*(\d{1,5})(?:[_/-](\d{2})[_/-](\d{2}))?(?!\d)/gi;
  for (const m of s.matchAll(re)) {
    // "PO 28/12" and "PO 28-12-26" are dates after the word PO, not PO 28.
    if (m[1].length <= 2 && (m[2] || /^[/.-]\d/.test(s.slice(m.index + m[0].length)))) continue;
    const seq = Number(m[1]);
    if (!seq) continue;
    const fy = m[2] && Number(m[3]) === (Number(m[2]) + 1) % 100 ? `${m[2]}_${m[3]}` : null;
    // "PO 4321" and "PO04321_26_27" in one message are the same PO.
    const same = out.find((r) => r.seq === seq && (r.fy === fy || !r.fy || !fy));
    if (same) same.fy = same.fy || fy;
    else out.push({ seq, fy });
  }
  return out;
}

/** "PO04321_26_27" -> { seq: 4321, fy: "26_27" } */
export function voucherParts(voucherNo) {
  const m = String(voucherNo || '').match(/^PO0*(\d+)_(\d{2}_\d{2})$/i);
  return m ? { seq: Number(m[1]), fy: m[2] } : null;
}

/** The open POs a written number can mean. More than one is possible: both plants number alike. */
export function matchPos(ref, openPos) {
  return openPos.filter((po) => {
    const v = voucherParts(po.voucherNo);
    return v && v.seq === ref.seq && (!ref.fy || ref.fy === v.fy);
  });
}

// ── dates ───────────────────────────────────────────────────────────────────

/** A message's day in India, yyyy-mm-dd. */
export function istDay(at) {
  return new Date(new Date(at).getTime() + 330 * 60000).toISOString().slice(0, 10);
}

function isoOf(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
}

/**
 * The full calendar dates written in a text, day first as in India: "28 Dec",
 * "28th December 2026", "Dec 28", "28/12", "28.12.26". Without a year, the
 * first such day on or after the message's own day. "Monday", "kal" and
 * "tomorrow" are not here: they go to a person.
 *
 * @returns {{ iso: string, text: string, index: number }[]}
 */
export function writtenDates(text, sentOn) {
  const s = String(text || '');
  const found = [];
  const taken = [];
  const add = (m, day, month, year) => {
    const from = m.index;
    const to = from + m[0].length;
    if (taken.some(([a, b]) => from < b && to > a)) return;
    let y = year ? Number(year) : null;
    if (y != null && y < 100) y += 2000;
    const base = Number(sentOn.slice(0, 4));
    let iso = isoOf(y ?? base, month, Number(day));
    if (iso && y == null && iso < sentOn) iso = isoOf(base + 1, month, Number(day));
    if (!iso) return;
    taken.push([from, to]);
    found.push({ iso, text: m[0].trim(), index: from });
  };
  const year = "(?:[ \\t,.'/-]*(20\\d{2}|\\d{2})(?![\\d:]|\\s*(?:kg|kgs|mt|ton|tons|pcs|sheets?|reams?|rolls?|am|pm)\\b))?";
  for (const m of s.matchAll(new RegExp(`(?<![\\d./-])(\\d{1,2})(?:st|nd|rd|th)?[\\s.,/-]*(${MONTH_WORDS})\\b${year}`, 'gi'))) {
    add(m, m[1], MONTHS[m[2].toLowerCase()], m[3]);
  }
  for (const m of s.matchAll(new RegExp(`\\b(${MONTH_WORDS})[\\s.,-]*(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)(?:[\\s,]+(20\\d{2}))?`, 'gi'))) {
    add(m, m[2], MONTHS[m[1].toLowerCase()], m[3]);
  }
  for (const m of s.matchAll(/(?<![\d./_-])(\d{1,2})([/.-])(\d{1,2})(?:\2(20\d{2}|\d{2}))?(?![\d/_-]|\.\d)/g)) {
    // "2.5" is a weight more often than 2 May: dots need the year.
    if (m[2] === '.' && !m[4]) continue;
    // "10-12 days" is a range, not 10 December.
    if (!m[4] && /^\s*(days?|din|kgs?|mt|tons?|pcs|sheets?|%)/i.test(s.slice(m.index + m[0].length))) continue;
    add(m, m[1], Number(m[3]), m[4]);
  }
  return found.sort((a, b) => a.index - b.index);
}

// ── words that need a person ────────────────────────────────────────────────

const DISPATCH = /\b(dis?patch\w*|despatch\w*|load(?:ed|ing)?|ship(?:ped|ping|ment)?|ready|ex[\s-]?(?:mill|works|godown)|leav(?:e|ing)|nikal\w*|nikl\w*|bhej\w*|rawana|send(?:ing)?|sent)\b/i;
const PARTIAL = /\b(half|part(?:ial|ly)?|balance|bal|rest|remaining|adha|aadha|baki|baaki|some|first lot|lot|split|tranche|phase)\b|\d\s?%|\d\s*(?:kgs?|mt|tons?|sheets?|reams?|rolls?|pcs)\b/i;
const DOUBT = /\?|\b(approx\w*|around|about|tentative\w*|expected|expect|may ?be|might|probabl\w*|hope\w*|try(?:ing)?|should|shayad|lagbhag|takriban|koshish|subject to|if|between)\b/i;
/** "28 or 29 Dec", "28 to 30 Dec": one of several days. */
const DAY_CHOICE = new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s*(?:or|to|ya|se|and|&|,|-|–)\\s*\\d{1,2}(?:st|nd|rd|th)?[\\s.-]*(?:${MONTH_WORDS})\\b`, 'i');
const NEGATIVE = /\b(not|no|cannot|can't|cant|won't|wont|nahi|nahin|nhi|na|hobe na|cancel\w*|delay\w*|late|instead|earlier|before|after|hold|stop)\b/i;
const WHOLE_PO = /\b(all|full|complete(?:ly)?|entire|whole|sab|sabhi|pura|poora|sob|total)\b/i;

/** "PO no" and "no." are not a refusal. */
function withoutPoWords(text) {
  return String(text || '').replace(/\bp\.?\s?o\.?\s*(?:no|num|number)?\b\.?/gi, ' ');
}

/** The line of a message holding a position, so one reply can list several POs. */
function lineAt(text, index) {
  const start = text.lastIndexOf('\n', index - 1) + 1;
  const end = text.indexOf('\n', index);
  return text.slice(start, end === -1 ? undefined : end);
}

/** The POs of the one plant a line names; all of them when it names none or both. */
function namedPlant(line, pos) {
  const named = Object.entries({ KOL: /\b(kol|kolkata|calcutta)\b/i, AHM: /\b(ahm|ahmedabad|amdavad)\b/i }).filter(([, re]) => re.test(line));
  return named.length === 1 ? pos.filter((p) => p.site === named[0][0]) : pos;
}

// ── the decision ────────────────────────────────────────────────────────────

/**
 * Judge one reading.
 *
 * @param {Object} reading   what Claude found: { date, items: number[], coversWholePo, meaning, partial, poSeq }
 * @param {Object} message   { text, type, ts, fromMe, senderRole: 'SUPPLIER'|'CDC'|null }
 * @param {Object|null} quoted  the message replied to: { text }
 * @param {Object[]} openPos  this supplier's open POs: { site, transactionId, voucherNo, lines: [{ itemId, itemName }] }
 * @returns {{ po: Object|null, itemIds: number[], reasons: string[], candidates: Object[] }}
 *   no reasons = every check passed
 */
export function judge(reading, message, quoted, openPos) {
  const reasons = [];
  const text = String(message.text || '');
  const sentOn = istDay(message.ts);

  // Who said it, and how.
  if (message.fromMe || message.senderRole === 'CDC') reasons.push('Written by CDC, not by the supplier.');
  else if (message.senderRole !== 'SUPPLIER') reasons.push('The sender is not marked as the supplier\'s person yet.');
  if (message.type !== 'text' && message.type !== 'chat') {
    reasons.push(message.type === 'ptt' || message.type === 'audio' ? 'It is a voice message.' : 'It came with a photo or file.');
  }

  // The date, in the supplier's own words.
  const dates = writtenDates(text, sentOn);
  const hit = dates.find((d) => d.iso === reading.date);
  if (!hit) reasons.push('The message does not give this as a full date (day and month).');
  if (reading.date < sentOn) reasons.push('The date is before the message was sent.');
  else if (new Date(reading.date) - new Date(sentOn) > MAX_DAYS_AHEAD * DAY_MS) reasons.push(`The date is more than ${MAX_DAYS_AHEAD} days away.`);

  // The PO: on the date's own line, else the only one in the message, else in the message replied to.
  const line = hit ? lineAt(text, hit.index) : text;
  const own = poRefs(line);
  const whole = poRefs(text);
  const asked = poRefs(quoted?.text);
  let refs = own;
  if (!own.length) refs = whole.length ? whole : asked;
  let candidates = [];
  let po = null;
  if (refs.length === 1) {
    candidates = matchPos(refs[0], openPos);
    // The ask message names the plant when both have a PO, and suppliers copy it.
    if (candidates.length > 1) candidates = namedPlant(line, candidates);
    if (candidates.length === 1) [po] = candidates;
    else if (!candidates.length) reasons.push('No open PO of this supplier has that number.');
    else reasons.push('More than one open PO has that number (both plants or two years).');
  } else if (!refs.length) {
    reasons.push('No PO number in the message or in the one it replies to.');
  } else {
    candidates = refs.flatMap((r) => matchPos(r, openPos));
    reasons.push('Several PO numbers, and it is not clear which one the date is for.');
  }
  // Claude's own idea of the PO is only a suggestion, or a second opinion.
  const suggested = openPos.find((p) => p.site === reading.site && p.transactionId === reading.transactionId);
  if (po && suggested && suggested !== po) reasons.push('The PO read from the message does not match the number written.');
  if (!po && suggested && !candidates.includes(suggested)) candidates = [suggested, ...candidates];

  // Two dates on one line: one of them is something else, or a change of mind.
  const lineDates = new Set(writtenDates(line, sentOn).map((d) => d.iso));
  if (lineDates.size > 1) reasons.push('More than one date is written together.');

  // Which items.
  const target = po || (candidates.length === 1 ? candidates[0] : null);
  const allItems = (target?.lines || []).map((l) => l.itemId);
  let itemIds = (reading.items || []).filter((id) => allItems.includes(id));
  if (allItems.length > 1 && !(WHOLE_PO.test(line) && reading.coversWholePo)) {
    reasons.push(`The PO has ${allItems.length} items, and the message does not say the date is for all of them.`);
  }
  if (!itemIds.length || reading.coversWholePo) itemIds = allItems;

  // Words that change what the date means.
  const plain = withoutPoWords(line);
  if (reading.meaning !== 'DELIVERY' || DISPATCH.test(plain)) reasons.push('It may be a dispatch date, not delivery.');
  if (reading.partial || PARTIAL.test(plain)) reasons.push('It may be for part of the quantity.');
  if (DOUBT.test(plain) || DAY_CHOICE.test(plain)) reasons.push('The supplier does not sound certain.');
  if (NEGATIVE.test(plain)) reasons.push('The message may be about a delay or a change; please read it.');

  return { po, itemIds, reasons, candidates };
}
