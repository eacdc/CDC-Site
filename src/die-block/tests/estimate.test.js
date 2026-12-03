/** Tentative values and money rounding: made-up rate cards, plus the spec's figures on the real cards (private). */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { estimate, normaliseWoodSize } from '../estimate.js';
import { money, roundToHalf, sumMoney } from '../money.js';
import { TEST_CARD, REAL, SKIP_REAL } from './helpers.js';

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

test('die: rule less perforation, perforation, corner clips, plywood by board size', () => {
	// 498 in x 5 + 2 in x 8 + 40 + (28 x 40 in = 7.778 sq ft) x 100
	const est = estimate(TEST_CARD['Acme Dies'], 'die', { total_in: 500, perforation_in: 2, wood_size: '1000 x 700 mm' });
	const amounts = Object.fromEntries(est.lines.map((l) => [l.code, l.amount]));
	assert.deepEqual(amounts, { rule: 2490, perforation: 16, corner_clips: 40, plywood: 777.78 });
	assert.equal(est.total, 3323.78);
	assert.equal(est.lines.find((l) => l.code === 'plywood').qty, 7.778);
	assert.deepEqual(est.warnings, []);
});

test('unknown wood size leaves out plywood with a warning; no rate card; missing figure', () => {
	let est = estimate(TEST_CARD['Acme Dies'], 'die', { total_in: 100, perforation_in: 0, wood_size: '800X600 MM' });
	assert.ok(!est.lines.some((l) => l.code === 'plywood'));
	assert.ok(est.warnings.length);
	est = estimate(null, 'die', { total_in: 100 });
	assert.equal(est.available, false);
	assert.equal(est.total, null);
	est = estimate(TEST_CARD['Acme Dies'], 'die', { perforation_in: 1 });
	assert.equal(est.available, false);
	assert.match(est.warnings[0], /incomplete/);
});

test('foil block: (width + border) x (height + border) x pieces', () => {
	// (5.4 + 2) x (9.6 + 2) = 85.84 sq cm x 9 pcs x 10
	const est = estimate(TEST_CARD['Gamma Foils'], 'foil_block', { width_cm: 5.4, height_cm: 9.6, pieces: 9 });
	assert.equal(est.total, 7725.6);
	assert.deepEqual(est.size_cm, { w: 7.4, h: 11.6 });
	assert.equal(est.lines[0].label, 'Block 7.4 x 11.6 cm x 9 pcs');
});

test('emboss plates: border added, rounded to the half cm, male + female', () => {
	for (const [[w, hgt], plate, total] of [
		[[18.62, 16.6], [20.5, 18.5], 1137.75], // 379.25 sq cm x (1 + 2)
		[[19.42, 12.29], [21.5, 14.5], 935.25], // 311.75 sq cm x (1 + 2)
	]) {
		const est = estimate(TEST_CARD['Beta Plates'], 'emboss_block', { width_cm: w, height_cm: hgt });
		assert.deepEqual([est.size_cm.w, est.size_cm.h], plate);
		assert.equal(est.total, total);
	}
});

test('rounding helpers', () => {
	assert.equal(roundToHalf(20.62), 20.5);
	assert.equal(roundToHalf(21.75), 22);
	assert.equal(roundToHalf(14.29), 14.5);
	assert.equal(money(1.005), 1.01);
	assert.equal(money(0.125), 0.13);
	assert.equal(money(-2.345), -2.35);
	assert.equal(money((28 * 40) / 144 * 100), 777.78);
	assert.equal(sumMoney([0.1, 0.2, 0.3]), 0.6);
	assert.equal(normaliseWoodSize('1040 x 725 mm'), '1040X724 MM');
	assert.equal(normaliseWoodSize('940X625MM'), '940X625 MM');
	assert.equal(normaliseWoodSize(''), null);
});

describe('spec acceptance on the real rate cards', { skip: SKIP_REAL }, () => {
	test('exact die estimate, lines rounded to paise', () => {
		const x = REAL.expected.die_estimate;
		const est = estimate(REAL.card('die'), 'die', x.figures);
		const amounts = Object.fromEntries(est.lines.map((l) => [l.code, l.amount]));
		assert.equal(amounts.plywood, x.plywood);
		assert.equal(amounts.corner_clips, x.corner_clips);
		near(est.total, x.total, 0.05);
	});

	test('tentative value of every sample die within Rs 10', () => {
		for (const [no, [, , perf, total, tentative]] of Object.entries(REAL.expected.dies)) {
			const est = estimate(REAL.card('die'), 'die', { total_in: total, perforation_in: perf, wood_size: REAL.expected.wood_size });
			assert.ok(est.available, no);
			near(est.total, tentative, 10);
		}
	});

	test('foil and emboss blocks', () => {
		for (const f of REAL.expected.foils) {
			const est = estimate(REAL.card('foil'), 'foil_block', { width_cm: f.w / 10, height_cm: f.h / 10, pieces: f.pieces });
			near(est.total, f.total, 0.01);
			assert.deepEqual([est.size_cm.w, est.size_cm.h], f.size);
		}
		for (const e of REAL.expected.embosses) {
			const est = estimate(REAL.card('emboss'), 'emboss_block', { width_cm: e.extent[0], height_cm: e.extent[1] });
			assert.deepEqual([est.size_cm.w, est.size_cm.h], e.plate);
			near(est.total, e.total, 0.01);
		}
	});
});
