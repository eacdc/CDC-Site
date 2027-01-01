/** What an answer cost, for the activity log. An estimate from list prices, not the bill. */

/** USD per million tokens: input, output, cache read, cache write (Anthropic list prices, Dec 2026). */
const PRICES = {
	'claude-opus-5-6': [4, 20, 0.2, 5],
	'claude-opus-5-5': [4, 20, 0.2, 5],
	'claude-opus-5': [5, 25, 0.5, 6.25],
	'claude-opus-4-8': [5, 25, 0.5, 6.25],
	'claude-sonnet-5-6': [2, 10, 0.1, 2.5],
	'claude-sonnet-5-5': [2, 10, 0.1, 2.5],
};

/** null when the model is not listed above: shown as unknown, never as free. */
export function costOf(model, usage) {
	const p = PRICES[model];
	if (!p) return null;
	const n = (v) => Number(v) || 0;
	return (n(usage?.input_tokens) * p[0] + n(usage?.output_tokens) * p[1]
		+ n(usage?.cache_read_input_tokens) * p[2] + n(usage?.cache_creation_input_tokens) * p[3]) / 1e6;
}
