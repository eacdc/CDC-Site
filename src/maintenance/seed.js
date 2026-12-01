/**
 * Starting lists for the register: departments and machine types with their
 * standard sub-assemblies. Loaded into Mongo the first time the module starts
 * (insert-if-missing, never overwriting), after which they are edited in the
 * module like any other record.
 *
 * Department codes go into the asset ID (PAN-PRT-001), so they are short and
 * never change once a machine carries them. The ERP department names they
 * match are listed so a sheet row with only an ERP machine lands in the right
 * department.
 */

export const DEFAULT_DEPARTMENTS = [
	{ code: 'PRE', name: 'Pre-press', erpNames: [] },
	{ code: 'PRT', name: 'Printing', erpNames: ['PRINTING'] },
	{ code: 'CUT', name: 'Cutting', erpNames: ['CUTTING'] },
	{ code: 'LAM', name: 'Lamination', erpNames: ['LAMINATION'] },
	{ code: 'CTG', name: 'Coating', erpNames: ['COATING'] },
	{ code: 'FOI', name: 'Foil and embossing', erpNames: ['FOIL AND EMBOSSING'] },
	{ code: 'PNC', name: 'Punching', erpNames: ['PUNCHING'] },
	{ code: 'PST', name: 'Pasting', erpNames: ['PASTING'] },
	{ code: 'COR', name: 'Corrugation', erpNames: ['CORRUGATION PASTING'] },
	{ code: 'PPR', name: 'Post press', erpNames: ['POST PRESS'] },
	{ code: 'BND', name: 'Binding', erpNames: ['BINDING'] },
	{ code: 'PKG', name: 'Packing and dispatch', erpNames: [] },
	{ code: 'UTL', name: 'Utilities', erpNames: [] },
	{ code: 'MHE', name: 'Material handling', erpNames: [] },
	{ code: 'BLD', name: 'Building and services', erpNames: [] },
];

/**
 * Machine types and their standard sub-assemblies. A new machine of a type
 * starts with this list; it can then be edited per machine.
 */
export const DEFAULT_MACHINE_TYPES = [
	{ name: 'Sheetfed offset press', kind: 'Production', parts: ['Feeder', 'Infeed and registration', 'Printing units', 'Inking system', 'Dampening system', 'Coating unit', 'Dryer (IR/UV)', 'Delivery', 'Washing system', 'Main drive and gears', 'Electrical and controls', 'Pneumatics and vacuum', 'Lubrication'] },
	{ name: 'Web offset press', kind: 'Production', parts: ['Reel stand and splicer', 'Infeed and web tension', 'Printing units', 'Inking system', 'Dampening system', 'Folder', 'Sheeter and delivery', 'Main drive', 'Electrical and controls', 'Pneumatics', 'Lubrication'] },
	{ name: 'Digital press', kind: 'Production', parts: ['Feeder', 'Imaging unit', 'Fuser', 'Delivery', 'Electronics and software'] },
	{ name: 'CTP and plate processor', kind: 'Production', parts: ['Plate loader', 'Imaging head', 'Processor', 'Chemistry and filtration', 'Electronics and software'] },
	{ name: 'Reel to sheet cutter', kind: 'Production', parts: ['Unwind stand', 'Web guide', 'Cross cutter', 'Slitters', 'Delivery and stacker', 'Drive and controls'] },
	{ name: 'Guillotine', kind: 'Production', parts: ['Knife and knife carrier', 'Clamp', 'Back gauge', 'Hydraulics', 'Safety light curtain', 'Controls'] },
	{ name: 'Lamination machine', kind: 'Production', parts: ['Feeder', 'Film unwind', 'Glue unit', 'Heated roller', 'Separator / cutter', 'Delivery', 'Drive and controls'] },
	{ name: 'Coating / UV machine', kind: 'Production', parts: ['Feeder', 'Coating unit', 'UV / IR lamps', 'Conveyor', 'Delivery', 'Drive and controls'] },
	{ name: 'Foiling machine', kind: 'Production', parts: ['Feeder', 'Foil unit', 'Heating plate', 'Platen / cylinder', 'Delivery', 'Drive and controls'] },
	{ name: 'Die-cutting / punching machine', kind: 'Production', parts: ['Feeder', 'Feed table and registration', 'Die-cutting section', 'Stripping section', 'Blanking section', 'Delivery', 'Gripper bars and chains', 'Main drive', 'Electrical and controls', 'Pneumatics', 'Lubrication'] },
	{ name: 'Folder-gluer', kind: 'Production', parts: ['Feeder', 'Pre-folder', 'Crash-lock section', 'Glue system', 'Folding section', 'Transfer and compression', 'Drive and controls'] },
	{ name: 'Window patching machine', kind: 'Production', parts: ['Feeder', 'Glue unit', 'Film unwind and cutter', 'Delivery', 'Drive and controls'] },
	{ name: 'Corrugation / flute laminator', kind: 'Production', parts: ['Top sheet feeder', 'Bottom sheet feeder', 'Glue unit', 'Press section', 'Delivery', 'Drive and controls'] },
	{ name: 'Carton erector', kind: 'Production', parts: ['Feeder', 'Forming section', 'Glue system', 'Delivery', 'Drive and controls'] },
	{ name: 'Perfect binder', kind: 'Production', parts: ['Gathering / loading', 'Clamps', 'Milling', 'Glue tanks', 'Cover feeder', 'Nipping station', 'Delivery', 'Three-knife trimmer', 'Drive and controls'] },
	{ name: 'Sewing machine', kind: 'Production', parts: ['Feeder', 'Sewing head', 'Needles and hooks', 'Thread system', 'Delivery', 'Drive and controls'] },
	{ name: 'Stitching machine', kind: 'Production', parts: ['Feeder / gathering', 'Stitching heads', 'Wire feed', 'Folder', 'Trimmer', 'Drive and controls'] },
	{ name: 'Folding machine', kind: 'Production', parts: ['Feeder', 'Buckle plates', 'Knife folds', 'Delivery', 'Drive and controls'] },
	{ name: 'Case making / casing-in', kind: 'Production', parts: ['Board feeder', 'Glue unit', 'Turn-in section', 'Press', 'Delivery', 'Drive and controls'] },
	{ name: 'Wire-O / spiral binding', kind: 'Production', parts: ['Punch', 'Closer', 'Drive and controls'] },
	{ name: 'Other production machine', kind: 'Production', parts: ['Mechanical', 'Electrical and controls'] },
	{ name: 'Air compressor', kind: 'Utility', parts: ['Air end', 'Motor', 'Cooler', 'Dryer', 'Receiver tank', 'Filters', 'Controls'] },
	{ name: 'Chiller', kind: 'Utility', parts: ['Compressor', 'Condenser', 'Evaporator', 'Pump', 'Controls'] },
	{ name: 'DG set', kind: 'Utility', parts: ['Engine', 'Alternator', 'Battery and starter', 'Fuel system', 'Cooling system', 'Control panel / AMF'] },
	{ name: 'Transformer / electrical panel', kind: 'Utility', parts: ['Transformer', 'HT panel', 'LT panel', 'Capacitor bank', 'Earthing'] },
	{ name: 'HVAC / air conditioning', kind: 'Utility', parts: ['Compressor', 'Indoor unit', 'Outdoor unit', 'Ducting', 'Controls'] },
	{ name: 'Humidification', kind: 'Utility', parts: ['Pump', 'Nozzles', 'Water treatment', 'Controls'] },
	{ name: 'Vacuum pump / blower', kind: 'Utility', parts: ['Pump', 'Motor', 'Filters'] },
	{ name: 'Forklift', kind: 'Material handling', parts: ['Engine / battery', 'Mast and forks', 'Hydraulics', 'Brakes', 'Tyres', 'Electricals'] },
	{ name: 'Pallet truck / stacker', kind: 'Material handling', parts: ['Hydraulics', 'Wheels', 'Battery and charger', 'Forks'] },
	{ name: 'Lift / hoist', kind: 'Material handling', parts: ['Motor and gearbox', 'Ropes / chains', 'Brakes', 'Controls', 'Safety devices'] },
	{ name: 'Other support equipment', kind: 'Support', parts: ['Mechanical', 'Electrical'] },
];

/**
 * A first guess at a machine type from an ERP machine's name and type, for
 * the download sheet. The sheet shows the guess; whoever fills it can change it.
 */
export function guessMachineType({ name = '', erpType = '', department = '' }) {
	const n = `${name} ${erpType}`.toLowerCase();
	const d = department.toLowerCase();
	const rules = [
		[/web|manugraph/, 'Web offset press'],
		[/digital/, 'Digital press'],
		[/reel to sheet/, 'Reel to sheet cutter'],
		[/sheetfed|\bsm ?10|\bcd ?10|cd2008|mitsu|ryobi|pm ?74|heidelberg/, 'Sheetfed offset press'],
		[/flute|corrugat/, 'Corrugation / flute laminator'],
		[/laminat/, 'Lamination machine'],
		[/uv|coater|coating/, 'Coating / UV machine'],
		[/foil/, 'Foiling machine'],
		[/punch|bobst|e-cut|eterna 1450|platen/, 'Die-cutting / punching machine'],
		[/carton erector/, 'Carton erector'],
		[/past|fold.*glu|vishon|dgm/, 'Folder-gluer'],
		[/window/, 'Window patching machine'],
		[/sew|aster|polygraph/, 'Sewing machine'],
		[/stitch/, 'Stitching machine'],
		[/perfect|\bpb\b|kolbus|bindex|hxcp|bindwel|lucro/, 'Perfect binder'],
		[/case making|casing/, 'Case making / casing-in'],
		[/wire o/, 'Wire-O / spiral binding'],
		[/folding/, 'Folding machine'],
		[/cutting|guillotine|protech|hpm/, 'Guillotine'],
	];
	for (const [re, type] of rules) if (re.test(n)) return type;
	if (d.includes('binding')) return 'Other production machine';
	return 'Other production machine';
}
