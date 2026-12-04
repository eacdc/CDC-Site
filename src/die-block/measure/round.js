/**
 * Python's round(x, n) for measurements: the decimal nearest the stored number,
 * exact halves to the even digit (so figures print as the Python portal printed them).
 */
export function pyRound(x, places) {
	if (!Number.isFinite(x)) return x;
	const exact = x.toFixed(20);
	const re = new RegExp(`^(-?\\d+\\.\\d{${places}})50*$`);
	const tie = places > 0 ? re.exec(exact) : /^(-?\d+)\.50*$/.exec(exact);
	if (tie) {
		const down = Number(tie[1]);
		const lastDigit = Number(tie[1].slice(-1));
		if (lastDigit % 2 === 0) return down;
		return Number((down + Math.sign(x) * 10 ** -places).toFixed(places));
	}
	return Number(x.toFixed(places));
}

export const round1 = (x) => pyRound(x, 1);
export const round2 = (x) => pyRound(x, 2);
