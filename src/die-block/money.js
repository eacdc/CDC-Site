/**
 * Rupee arithmetic. Amounts are rounded half away from zero to 2 places, as
 * Python's Decimal ROUND_HALF_UP did, after clearing binary float noise
 * (777.7777 stays 777.78; 0.125 * 100 rounds to 13 paise, not 12).
 */

/** Round to `places` decimals, half away from zero. */
export function roundHalfUp(v, places = 2) {
	const x = Number(v);
	if (!Number.isFinite(x)) return x;
	const f = 10 ** places;
	const scaled = Number((Math.abs(x) * f).toPrecision(15));
	const r = Math.floor(scaled + 0.5) / f;
	return x < 0 ? -r : r;
}

export const money = (v) => roundHalfUp(v, 2);

/** 3.25 -> 3.5, 3.24 -> 3.0: to the nearest half, halves up. */
export function roundToHalf(v) {
	return roundHalfUp(Number(v) * 2, 0) / 2;
}

/** Sum of amounts in paise, so many small lines add up exactly. */
export function sumMoney(values) {
	return Math.round(values.reduce((s, v) => s + Math.round(roundHalfUp(v, 2) * 100), 0)) / 100;
}
