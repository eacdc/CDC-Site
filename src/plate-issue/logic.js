/** Pure rules of the Plate Issue Tool: reading a scan, matching stores and plate sizes. */

/**
 * What a job card QR or a typed number means.
 *   'J00101_26_27[1_3]'  one content (the QR)            { contentNo }
 *   'J00101_26_27'       every content of the job        { jobNo }
 *   'J12345' or '12345'  that number in any year         { jobNumber: 'J12345' }
 * Older QR codes have a space before the bracket. Anything else is null.
 */
export function parseJobCode(text) {
	const code = String(text ?? '').replace(/\s+/g, '').toUpperCase();
	if (/^J\d+_\d{2}_\d{2}\[\d+_\d+\]$/.test(code)) return { contentNo: code };
	if (/^J\d+_\d{2}_\d{2}$/.test(code)) return { jobNo: code };
	const m = /^J?(\d{1,6})$/.exec(code);
	return m ? { jobNumber: `J${m[1].padStart(5, '0')}` } : null;
}

/**
 * The floor a store's plates go to: "Floor-<store>" when there is one, else the
 * plant's only floor. Null when it cannot be told.
 */
export function floorForStore(storeName, floors) {
	const key = (s) => String(s ?? '').trim().toLowerCase();
	return floors.find((f) => key(f.warehouseName) === `floor-${key(storeName)}`)
		?? (floors.length === 1 ? floors[0] : null);
}

/** The two sides of a plate, smaller first, from an item name like "CTP-790 X 1030", or null. */
export function plateSizeFromName(name) {
	const m = /(\d{3,4})\s*x\s*(\d{3,4})/i.exec(String(name ?? ''));
	return m ? [Number(m[1]), Number(m[2])].sort((a, b) => a - b) : null;
}

/**
 * Plates in the order the operator most likely wants them: used before on the
 * job's machine, then the machine's plate size, then most stock. The size alone
 * is not enough: the machine master does not always carry the real plate size.
 */
export function orderPlates(plates, { plateLength, plateWidth } = {}) {
	const want = plateLength && plateWidth ? [plateLength, plateWidth].map(Number).sort((a, b) => a - b) : null;
	return plates
		.map((p) => {
			const size = plateSizeFromName(p.itemName);
			const sizeMatch = Boolean(want && size && size[0] === want[0] && size[1] === want[1]);
			return { ...p, sizeMatch, suggested: p.usedOnMachine > 0 || sizeMatch };
		})
		.sort((a, b) => b.usedOnMachine - a.usedOnMachine
			|| Number(b.sizeMatch) - Number(a.sizeMatch)
			|| b.stock - a.stock
			|| String(a.itemName).localeCompare(String(b.itemName)));
}
