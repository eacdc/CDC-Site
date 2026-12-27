/** Which dates read from WhatsApp may be saved without a person (services/delivery-dates/rules.js). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { poRefs, writtenDates, matchPos, judge, istDay } from '../services/delivery-dates/rules.js';

const TS = new Date('2026-12-26T06:00:00Z'); // 11:30 in India
const line = (itemId, itemName = `Item ${itemId}`) => ({ itemId, itemName, qty: 1000, unit: 'KG' });
const ONE = { site: 'KOL', transactionId: 1, voucherNo: 'PO04321_26_27', lines: [line(11)] };
const TWO = { site: 'KOL', transactionId: 2, voucherNo: 'PO04322_26_27', lines: [line(21), line(22)] };
const KOL_347 = { site: 'KOL', transactionId: 3, voucherNo: 'PO00347_26_27', lines: [line(31)] };
const AHM_347 = { site: 'AHM', transactionId: 4, voucherNo: 'PO00347_26_27', lines: [line(41)] };
const OPEN = [ONE, TWO, KOL_347, AHM_347];

function check(text, { date = '2026-12-28', po = ONE, quoted = null, items = [], whole = false, meaning = 'DELIVERY', partial = false, ...msg } = {}) {
  return judge(
    { date, meaning, partial, coversWholePo: whole, items, site: po?.site, transactionId: po?.transactionId },
    { text, type: 'text', ts: TS, fromMe: false, senderRole: 'SUPPLIER', ...msg }, quoted ? { text: quoted } : null, OPEN,
  );
}
const passes = (text, opts) => {
  const v = check(text, opts);
  assert.deepEqual(v.reasons, [], `"${text}" should pass`);
  return v;
};
const stops = (text, why, opts) => {
  const v = check(text, opts);
  assert.ok(v.reasons.some((r) => why.test(r)), `"${text}" should be stopped by ${why}, got ${JSON.stringify(v.reasons)}`);
  return v;
};

test('PO numbers as people write them', () => {
  const seqs = (t) => poRefs(t).map((r) => r.seq);
  for (const t of ['PO04321_26_27', 'po 4321', 'P.O. No. 4321', 'PO-04321', 'PO#4321', 'PO no 4321', 'po:4321']) assert.deepEqual(seqs(t), [4321], t);
  assert.deepEqual(poRefs('PO04321_26_27')[0], { seq: 4321, fy: '26_27' });
  assert.deepEqual(seqs('PO 4321 aur PO04321_26_27'), [4321]);
  assert.deepEqual(seqs('PO04321 & PO04322'), [4321, 4322]);
  assert.deepEqual(seqs('4321 kg on 28 Dec'), []);
  assert.deepEqual(seqs('PO 28/12 ko milega'), []);
  assert.deepEqual(seqs('PO 28-12-26'), []);
  assert.deepEqual(seqs('PO04321-28-12-26'), [4321]);
  assert.deepEqual(seqs('PO 1234567'), []);
});

test('calendar dates, day first, and nothing that only looks like one', () => {
  const isos = (t) => writtenDates(t, '2026-12-26').map((d) => d.iso);
  for (const t of ['28 Dec', '28th December', '28-Dec-26', 'Dec 28', '28/12', '28-12-2026', '28.12.26', '28dec']) assert.deepEqual(isos(t), ['2026-12-28'], t);
  assert.deepEqual(isos('5 Jan'), ['2027-01-05'], 'next year when the day has passed');
  assert.deepEqual(isos('28 Dec\n30 Dec'), ['2026-12-28', '2026-12-30']);
  for (const t of ['2.5 ton', '10-12 days', 'PO04321_26_27', '31/02', '12/28', 'Monday', 'kal', '23x36', '28-30 dec']) assert.deepEqual(isos(t), [], t);
  assert.deepEqual(isos('28 Dec 11am'), ['2026-12-28']);
  assert.equal(istDay('2026-12-25T19:00:00Z'), '2026-12-26');
});

test('a plain promise passes', () => {
  assert.equal(passes('PO04321 - 28 Dec').po, ONE);
  passes('PO 4321 delivery 28/12');
  passes('Will deliver on 28th December', { quoted: 'Delivery date for PO04321_26_27 please?' });
  passes('28 dec', { quoted: 'PO no. 4321 kab milega' });
});

test('a list of POs, one to a line, is read line by line', () => {
  const text = 'PO04321 - 28 Dec\nPO04322 - 30 Dec all items';
  assert.equal(passes(text).po, ONE);
  const second = passes(text, { date: '2026-12-30', po: TWO, whole: true });
  assert.equal(second.po, TWO);
  assert.deepEqual(second.itemIds, [21, 22]);
});

test('the PO must be certain', () => {
  stops('28 Dec', /No PO number/);
  stops('4321 28 Dec', /No PO number/);
  stops('PO04321, PO04322 28 Dec', /Several PO numbers/);
  stops('28 Dec', /Several PO numbers/, { quoted: '1) PO04321\n2) PO04322' });
  stops('PO 9999 28 Dec', /No open PO/, { po: null });
  stops('PO04322 28 Dec sab', /does not match the number/, { po: ONE, whole: true });
  const both = stops('PO00347 28 Dec', /More than one open PO/, { po: null });
  assert.equal(both.po, null);
  assert.equal(both.candidates.length, 2);
  assert.equal(passes('PO00347 (Ahmedabad) - 28 Dec', { po: AHM_347 }).po, AHM_347);
  assert.equal(matchPos({ seq: 347, fy: null }, OPEN).length, 2);
});

test('the date must be in the supplier\'s own words', () => {
  for (const t of ['PO04321 kal', 'PO04321 Monday', 'PO04321 tomorrow', 'PO04321 in 2 days']) stops(t, /full date/);
  stops('PO04321 27 Dec', /full date/); // Claude said the 28th
  stops('PO04321 28 Dec', /before the message/, { date: '2026-12-20' });
  stops('PO04321 28 Jul', /more than 120 days/, { date: '2027-07-28' });
  stops('ok', /full date/, { quoted: 'PO04321 28 Dec delivery ok?' });
});

test('several items need the message to say all of them', () => {
  stops('PO04322 28 Dec', /2 items/, { po: TWO });
  stops('PO04322 28 Dec', /2 items/, { po: TWO, whole: true }); // Claude's word alone is not enough
  stops('PO04322 FBB 230 28 Dec', /2 items/, { po: TWO, items: [21] });
  assert.deepEqual(check('PO04322 FBB 230 28 Dec', { po: TWO, items: [21] }).itemIds, [21], 'still suggested to the buyer');
});

test('dispatch, part quantities, doubt and refusals go to a person', () => {
  for (const t of ['PO04321 dispatch 28 Dec', 'PO04321 ready 28 Dec', 'PO04321 loading 28 Dec', 'PO04321 28 Dec ko niklega', 'PO04321 28 Dec bhej denge']) stops(t, /dispatch/);
  stops('PO04321 28 Dec', /dispatch/, { meaning: 'UNCLEAR' });
  for (const t of ['PO04321 half 28 Dec', 'PO04321 500 kg 28 Dec', 'PO04321 balance 28 Dec', 'PO04321 50% 28 Dec', 'PO04321 2nd lot 28 Dec']) stops(t, /part of the quantity/);
  for (const t of ['PO04321 28 Dec?', 'PO04321 approx 28 Dec', 'PO04321 will try 28 Dec', 'PO04321 shayad 28 Dec', 'PO04321 28 or 29 Dec', 'PO04321 27 to 28 Dec']) stops(t, /certain/);
  for (const t of ['PO04321 28 Dec not possible', 'PO04321 28 Dec nahi hoga', 'PO04321 cannot give 28 Dec', 'PO04321 after 28 Dec', 'PO04321 before 28 Dec']) stops(t, /delay or a change/);
  stops('PO04321 earlier 28 Dec now 30 Dec', /More than one date/, { date: '2026-12-30' });
});

test('only a written message from someone marked as the supplier', () => {
  stops('PO04321 28 Dec', /Written by CDC/, { senderRole: 'CDC' });
  stops('PO04321 28 Dec', /Written by CDC/, { fromMe: true });
  stops('PO04321 28 Dec', /not marked/, { senderRole: null });
  stops('PO04321 28 Dec', /voice/, { type: 'ptt' });
  stops('PO04321 28 Dec', /photo/, { type: 'image' });
});
