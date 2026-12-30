/**
 * CDC Maintenance Module API: the machine register (phase 1) and tickets.
 *
 * Mounted at `/api/maintenance` by src/server.js; paths below are relative to
 * that. docs/maintenance-api.md is the contract the screens are built from.
 *
 *   POST /auth/login                     mobile + PIN → session token
 *   GET  /qr/:assetId.svg                QR code for a machine label (no sign-in: it only encodes a URL)
 *
 *   GET  /session                        who is signed in, what they may do
 *   POST /me/pin                         change own PIN
 *   POST /me/language                    change own language
 *   GET  /lookups                        plants, departments, machine types, roles, statuses
 *
 *   GET  /machines                       register list with filters and counts
 *   POST /machines                       add a machine
 *   GET  /machines/:assetId              one machine with its change history
 *   PUT  /machines/:assetId              edit a machine
 *   POST /machines/:assetId/status       Running ↔ Idle (the other statuses come from tickets)
 *   POST /machines/:assetId/criticality  rate A / B / C (admin, management)
 *   POST /machines/:assetId/retire       retire (never deleted; the ID is not reused)
 *   POST /machines/:assetId/restore
 *   PUT  /machines/:assetId/pm-plan      { plan: { startDate, unit: months|days, every } | null } (admin)
 *   POST /machines/:assetId/pm-done      { dueDate, doneOn, note } mark a planned maintenance done
 *   DELETE /machines/:assetId/pm-done/:dueDate  undo that
 *   GET  /pm?plant&from=YYYY-MM&to=YYYY-MM   planned maintenance due in those months
 *   GET  /pm.xlsx?plant&from&to          the monthly maintenance plan sheet(s) to download
 *
 *   GET  /labels?ids=PAN-PRT-001,…       machines for the QR label sheet
 *   GET  /labels.pdf?ids=…&size=small|large  the label sheets as a PDF to download
 *
 *   GET  /erp/machines?plant=PAN         ERP machine master, with which register machines use each
 *   GET  /sheet                          register + unloaded ERP machines as .xlsx
 *   POST /sheet                          upload .xlsx: preview, or apply
 *
 *   GET  /public/machines/:assetId       what a QR scan shows (no sign-in)
 *   POST /public/machines/:assetId/report  the QR report form: saves a ticket, posts it to the WhatsApp group (no sign-in)
 *
 *   GET  /tickets                        open (default), closed or all tickets, with counts
 *   POST /tickets/export                 { ticketNos } the tickets on screen as Excel
 *   POST /tickets                        open a ticket from the screens (or add to the machine's open one)
 *   GET  /tickets/:ticketNo              one ticket with its timeline
 *   POST /tickets/:ticketNo/assign       { userId }
 *   POST /tickets/:ticketNo/start
 *   POST /tickets/:ticketNo/stop         { at? }  the machine is stopped for this Issue / planned maintenance (posted in the WhatsApp group)
 *   POST /tickets/:ticketNo/running      { at? }  it runs again
 *   POST /tickets/:ticketNo/stops        { stops: [{ from, to }] }  admin: correct a ticket's stops
 *   POST /tickets/:ticketNo/close        { note, runningAt?, stopped?: { from, to } }
 *   POST /tickets/:ticketNo/close-time   { closedAt, runningAt? }  admin: correct a closed ticket's times
 *   POST /tickets/:ticketNo/cancel       { reason }
 *   POST /tickets/:ticketNo/note         { text }
 *   POST /tickets/:ticketNo/type         { type: Breakdown | Issue }
 *   GET  /assignees?plant=PAN            who a ticket can be given to
 *   GET  /mis?plant                      the weekly MIS numbers (last and current week, both finished), and the sheet link for admin
 *   GET  /public/mis.csv?key=…&plant     the same as CSV for Google Sheets' IMPORTDATA (no sign-in: the key), with the downtime by criticality below it
 *   GET  /public/mis-data.csv?key=…&plant  the tickets behind those numbers, one row each, to check by hand
 *   GET  /downtime?plant                 machine downtime by criticality (A/B/C/not rated) over six periods: breakdowns, stops for repair and for planned maintenance
 *   GET  /downtime/breakdowns.csv?plant  the breakdowns and stops behind it, to download
 *   GET  /public/downtime.csv?key=…&plant · /public/downtime-data.csv?key=…&plant  the same for Google Sheets (no sign-in: the key)
 *
 * Purchase orders (admin): PO numbers go in URLs with _ for / (PO_CDC-K_298_26-27).
 *   GET  /po/setup                       types, addresses, next PO number per plant
 *   GET  /suppliers · POST /suppliers · PUT /suppliers/:id
 *   GET  /items                          the parts list
 *   GET  /pos?plant&status&supplierId&assetId&type&search&from&to
 *   POST /pos                            a new PO (number given here)
 *   GET  /pos/:key · PUT /pos/:key       one PO; change it while nothing is billed or received
 *   GET  /pos/:key/pdf                   the page to send to the supplier
 *   POST /pos/:key/close { reason } · POST /pos/:key/reopen
 *   POST /pos/export { poNos } · POST /bills/export { billIds }   the ones on screen as Excel (pending items, every line, one row each)
 *   POST /pos/import { fileBase64, apply }  the Excel PO register: preview, or bring in
 *
 * Bills (admin): upload → Claude reads and matches → review → submit.
 *   POST /bills (multipart: plant, files)  upload a bill (PDF or photos); reading starts
 *   GET  /bills?plant&poNo&assetId · GET /bills/:id
 *   GET  /bills/:id/pdf                  the bill and where its lines went, with the bill's own pages, as one PDF
 *   PUT  /bills/:id                      corrections and line matches (in review)
 *   POST /bills/:id/supplier             add the supplier read on it as a new supplier
 *   POST /bills/:id/read                 read it again · POST /bills/:id/discard
 *   POST /bills/:id/submit               bill the PO lines · POST /bills/:id/cancel { reason }
 *   POST /bills/:id/reopen               a submitted bill back to review (quantities off the POs)
 *   POST /bills/:id/manual               a bill that could not be read, to fill in by hand
 *
 * Stock (parts of stock POs, per plant):
 *   GET  /stock?plant&from&to&all        register: opening / in / out / adjust / closing per part
 *   GET  /stock.xlsx?plant&from&to       the register as Excel
 *   GET  /stock/items/:code?plant        one part's ledger · GET /stock/in-stock?plant  parts to issue
 *   GET  /stock/receivable?plant&poNo    stock PO lines still to receive
 *   POST /stock/receipts                 goods receipt against a PO (admin) · POST /stock/receipts/:grnNo/cancel
 *   GET  /stock/receipts?poNo
 *   POST /stock/issues                   a part from the store: { ticketNo } or { plant, assetId?, issuedTo?, note } · GET /stock/issues?ticketNo
 *   POST /stock/opening · POST /stock/adjust (admin) · POST /stock/moves/:id/undo { reason }
 *   GET  /stock/opening.xlsx?plant      count sheet (parts with nothing in or out) · POST /stock/opening/import { plant, date, fileBase64, apply }
 *   GET  /whatsapp/health                when the maintenance group was last read
 *
 *   GET  /users  POST /users  PUT /users/:id         (admin, coordinator)
 *   POST /departments  PUT /departments/:code        (admin, coordinator)
 *   POST /machine-types                               (admin, coordinator; upsert by name)
 */

import { Router } from 'express';
import qr from 'qr-image';
import multer from 'multer';
import { login, authenticate, requireCan, viewOnlyGuard } from './auth.js';
import { errorHandler, ApiError } from './errors.js';
import { ready, Department, MachineType, Machine, audit } from './db.js';
import {
	PLANTS, PLANT_CODES, ROLES, STATUSES, MANUAL_STATUSES, CRITICALITY, KINDS, LANGUAGES, CAN, can, ASSET_ID_PATTERN,
	TICKET_TYPES, TICKET_STATUSES, TICKET_TARGETS,
} from './config.js';
import {
	parse, loginBody, machinesQuery, machineCreateBody, machineUpdateBody, assetIdParam, statusBody, criticalityBody,
	retireBody, userCreateBody, userUpdateBody, userIdParam, myPinBody, myLanguageBody, departmentBody, departmentUpdateBody, machineTypeBody,
	erpMachinesQuery, sheetBody, labelsQuery, pmPlanBody, pmDoneBody, pmDueParam, pmQuery,
	supplierBody, supplierIdParam, poKeyParam, poListQuery, poBody, poUpdateBody, closePoBody,
	billIdParam, billUploadBody, billsQuery, billSaveBody, cancelBillBody,
	itemCodeParam, stockQuery, plantQuery, receivableQuery, receiveBody, grnNoParam, issueBody, openingBody, adjustBody, moveIdParam, undoBody, openingImportBody,
	posExportBody, billsExportBody,
	ticketsQuery, ticketsExportBody, ticketNoParam, raiseTicketBody, publicReportBody, assignBody, closeBody, closeTimeBody, stopTimeBody, stopsBody, cancelBody, noteBody, ticketTypeBody, assigneesQuery,
} from './schemas.js';
import {
	listTickets, ticketsWorkbook, getTicket, raiseTicket, assignTicket, closeTicket, setCloseTime, stopMachine, machineRunning, setStops, cancelTicket, noteTicket, setTicketType,
	assignees, machineTickets, publicMachine, reportFromForm,
} from './services/tickets.js';
import { whatsappStatus } from './services/wa-post.js';
import { misWeeks, misCsv, misData, misDataCsv, misKey, misKeyOk } from './services/mis.js';
import { downtimeReport, downtimeCsv, downtimeDataCsv } from './services/downtime.js';
import { posWorkbook, billsWorkbook } from './services/purchase-export.js';
import {
	listMachines, getMachine, createMachine, updateMachine, setStatus, setCriticality, retireMachine, restoreMachine,
	machinesForLabels, qrUrl,
} from './services/machines.js';
import { listUsers, createUser, updateUser, changeOwnPin, setOwnLanguage } from './services/users.js';
import { erpMachines } from './services/erp.js';
import { buildSheet, importSheet } from './services/sheet.js';
import { buildLabelsPdf } from './services/labels-pdf.js';
import { setPmPlan, recordPmDone, undoPmDone, pmSchedule, buildPmWorkbook } from './services/pm-plan.js';
import {
	listSuppliers, saveSupplier, listItems, listPos, getPo, findPo, poSetup, createPo, updatePo, closePo, reopenPo,
} from './services/purchase.js';
import { buildPoPdf } from './services/po-pdf.js';
import { importRegister } from './services/po-import.js';
import {
	createBill, listBills, getBill, saveBill, supplierFromBill, rereadBill, submitBill, cancelBill, discardBill, reopenBill, enterByHand, billPdf,
} from './services/bills.js';
import {
	stockRegister, partLedger, inStock, receivable, receiveGoods, cancelReceipt, poReceipts, issueStock, ticketParts,
	addOpening, adjustStock, undoMove, registerWorkbook, openingSheet, importOpening,
} from './services/stock.js';

const router = Router();

router.use((req, res, next) => {
	res.set('Cache-Control', 'no-store');
	next();
});

router.post('/auth/login', async (req, res) => {
	res.json(await login(parse(loginBody, req.body)));
});

// A printed label's QR. It encodes only the machine's public URL, so it needs
// no sign-in, and it can be cached: the URL for an ID never changes.
router.get('/qr/:file', (req, res) => {
	const m = /^([A-Z0-9-]+)\.svg$/i.exec(req.params.file);
	const assetId = m?.[1]?.toUpperCase();
	if (!assetId || !ASSET_ID_PATTERN.test(assetId)) throw new ApiError(404, 'UNKNOWN_MACHINE', 'Not a machine ID.');
	const svg = qr.imageSync(qrUrl(assetId), { type: 'svg', ec_level: 'M', margin: 1 });
	res.set('Cache-Control', 'public, max-age=86400');
	res.type('image/svg+xml').send(svg);
});

// What a QR scan opens. No sign-in: anyone at the machine can report on it,
// so this shows only what identifies the machine and its open ticket.
router.get('/public/machines/:assetId', async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	res.json(await publicMachine(assetId));
});

// The QR report form. Multipart, because a photo can come with it.
const reportUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 1, fields: 10 } }).single('photo');
function acceptPhoto(req, res, next) {
	reportUpload(req, res, (err) => {
		if (!err) return next();
		if (err.code === 'LIMIT_FILE_SIZE') return next(new ApiError(413, 'PHOTO_TOO_LARGE', 'The photo is too large (6 MB at most).'));
		return next(new ApiError(400, 'BAD_FORM', 'The report could not be read. Try again.'));
	});
}

// No sign-in means anyone with the link can send; keep it to a sane pace per
// phone and per network so a stuck button or a prank cannot flood the group.
const recent = new Map();
function tooMany(key, max, windowMs) {
	const now = Date.now();
	const hits = (recent.get(key) || []).filter((t) => now - t < windowMs);
	if (hits.length >= max) return true;
	hits.push(now);
	recent.set(key, hits);
	if (recent.size > 5000) recent.clear();
	return false;
}
function clientIp(req) {
	return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '';
}

router.post('/public/machines/:assetId/report', acceptPhoto, async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	const body = parse(publicReportBody, req.body || {});
	if (tooMany(`m:${body.mobile}`, 5, 10 * 60 * 1000) || tooMany(`ip:${clientIp(req)}`, 15, 10 * 60 * 1000)) {
		throw new ApiError(429, 'TOO_MANY', 'Too many reports from this phone. Wait a few minutes, or call the maintenance coordinator.');
	}
	const out = await reportFromForm({ assetId, ...body, photo: req.file?.buffer || null });
	res.status(201).json(out);
});

// The weekly MIS for the Google Sheet. No sign-in: the key in the link is the
// permission, and it shows only counts.
router.get('/public/mis.csv', async (req, res) => {
	if (!misKeyOk(req.query.key)) throw new ApiError(404, 'NOT_FOUND', 'Not found.');
	const plant = PLANT_CODES.includes(String(req.query.plant || '')) ? String(req.query.plant) : '';
	// The MIS table (rows 1-11), then the downtime by criticality below it (from row 13).
	const [mis, downtime] = await Promise.all([misWeeks({ plant }), downtimeReport({ plants: plant ? [plant] : null })]);
	res.type('text/csv').send(misCsv(mis) + '\r\n' + downtimeCsv(downtime));
});

// The tickets behind the MIS numbers, to check them by hand.
router.get('/public/mis-data.csv', async (req, res) => {
	if (!misKeyOk(req.query.key)) throw new ApiError(404, 'NOT_FOUND', 'Not found.');
	const plant = PLANT_CODES.includes(String(req.query.plant || '')) ? String(req.query.plant) : '';
	res.set('Content-Disposition', 'inline; filename="maintenance-mis-tickets.csv"');
	res.type('text/csv').send(misDataCsv(await misData({ plant })));
});

// Downtime by criticality for the Google Sheet, with the same key as the MIS.
router.get('/public/downtime.csv', async (req, res) => {
	if (!misKeyOk(req.query.key)) throw new ApiError(404, 'NOT_FOUND', 'Not found.');
	const plant = PLANT_CODES.includes(String(req.query.plant || '')) ? String(req.query.plant) : '';
	res.type('text/csv').send(downtimeCsv(await downtimeReport({ plants: plant ? [plant] : null })));
});
router.get('/public/downtime-data.csv', async (req, res) => {
	if (!misKeyOk(req.query.key)) throw new ApiError(404, 'NOT_FOUND', 'Not found.');
	const plant = PLANT_CODES.includes(String(req.query.plant || '')) ? String(req.query.plant) : '';
	res.set('Content-Disposition', 'inline; filename="machine-downtime-breakdowns.csv"');
	res.type('text/csv').send(downtimeDataCsv(await downtimeReport({ plants: plant ? [plant] : null })));
});

router.use(authenticate);
router.use(viewOnlyGuard);

router.get('/session', (req, res) => {
	const { user } = req.mt;
	res.json({
		user,
		permissions: Object.fromEntries(Object.keys(CAN).map((k) => [k, can(user.role, k)])),
	});
});

router.post('/me/pin', async (req, res) => {
	const { currentPin, newPin } = parse(myPinBody, req.body);
	res.json(await changeOwnPin(req.mt.user, currentPin, newPin));
});

router.post('/me/language', async (req, res) => {
	const { language } = parse(myLanguageBody, req.body);
	res.json(await setOwnLanguage(req.mt.user, language));
});

router.get('/lookups', async (req, res) => {
	await ready();
	const [departments, machineTypes] = await Promise.all([
		Department.find().sort({ sort: 1, name: 1 }).lean(),
		MachineType.find().sort({ kind: 1, name: 1 }).lean(),
	]);
	res.json({
		plants: req.mt.user.visiblePlants.map((p) => PLANTS[p]),
		allPlants: Object.values(PLANTS),
		departments: departments.map(({ code, name, erpNames, active }) => ({ code, name, erpNames, active })),
		machineTypes: machineTypes.map(({ name, kind, parts, active }) => ({ name, kind, parts, active })),
		roles: Object.entries(ROLES).map(([code, r]) => ({ code, label: r.label, allPlants: r.allPlants })),
		statuses: STATUSES,
		ticketTypes: TICKET_TYPES,
		ticketStatuses: TICKET_STATUSES,
		ticketTargets: TICKET_TARGETS,
		manualStatuses: MANUAL_STATUSES,
		criticality: CRITICALITY,
		kinds: KINDS,
		languages: LANGUAGES,
	});
});

router.get('/machines', async (req, res) => {
	res.json(await listMachines(req.mt.user, parse(machinesQuery, req.query)));
});

router.post('/machines', requireCan('editMachines'), async (req, res) => {
	res.status(201).json({ machine: await createMachine(req.mt.user, parse(machineCreateBody, req.body)) });
});

router.get('/machines/:assetId', async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	const out = await getMachine(req.mt.user, assetId);
	res.json({ ...out, tickets: await machineTickets(req.mt.user, assetId) });
});

router.put('/machines/:assetId', requireCan('editMachines'), async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	res.json(await updateMachine(req.mt.user, assetId, parse(machineUpdateBody, req.body)));
});

// Idle / back to running: the coordinator, the plant head, or anyone at the
// machine (operator, engineer) may say a machine has no load.
router.post('/machines/:assetId/status', async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	const { status } = parse(statusBody, req.body);
	if (['stores', 'purchase', 'viewer'].includes(req.mt.user.role)) throw new ApiError(403, 'NOT_ALLOWED', 'Your role cannot change machine status.');
	res.json({ machine: await setStatus(req.mt.user, assetId, status) });
});

router.post('/machines/:assetId/criticality', requireCan('rateCriticality'), async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	const { criticality } = parse(criticalityBody, req.body);
	res.json({ machine: await setCriticality(req.mt.user, assetId, criticality) });
});

router.post('/machines/:assetId/retire', requireCan('editMachines'), async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	const { reason } = parse(retireBody, req.body);
	res.json({ machine: await retireMachine(req.mt.user, assetId, reason) });
});

router.put('/machines/:assetId/pm-plan', requireCan('planMaintenance'), async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	const { plan } = parse(pmPlanBody, req.body);
	res.json(await setPmPlan(req.mt.user, assetId, plan));
});

router.post('/machines/:assetId/pm-done', requireCan('recordMaintenance'), async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	res.json(await recordPmDone(req.mt.user, assetId, parse(pmDoneBody, req.body)));
});

router.delete('/machines/:assetId/pm-done/:dueDate', requireCan('recordMaintenance'), async (req, res) => {
	const { assetId } = parse(assetIdParam, { assetId: req.params.assetId });
	const { dueDate } = parse(pmDueParam, { dueDate: req.params.dueDate });
	res.json(await undoPmDone(req.mt.user, assetId, dueDate));
});

router.get('/pm', async (req, res) => {
	res.json(await pmSchedule(req.mt.user, parse(pmQuery, req.query)));
});

router.get('/pm.xlsx', async (req, res) => {
	const q = parse(pmQuery, req.query);
	const buf = await buildPmWorkbook(req.mt.user, q);
	const span = q.to && q.to !== q.from ? `${q.from}-to-${q.to}` : q.from;
	res.set('Content-Disposition', `attachment; filename="maintenance-plan-${q.plant || 'all'}-${span}.xlsx"`);
	res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buf);
});

router.post('/machines/:assetId/restore', requireCan('editMachines'), async (req, res) => {
	const { assetId } = parse(assetIdParam, req.params);
	res.json({ machine: await restoreMachine(req.mt.user, assetId) });
});

router.get('/labels', async (req, res) => {
	const { ids } = parse(labelsQuery, req.query);
	res.json({ machines: await machinesForLabels(req.mt.user, ids) });
});

// The same label sheets as a PDF to download (vector QR codes, A4).
router.get('/labels.pdf', async (req, res) => {
	const { ids } = parse(labelsQuery, req.query);
	const size = req.query.size === 'large' ? 'large' : 'small';
	const pdf = await buildLabelsPdf(await machinesForLabels(req.mt.user, ids), size);
	const day = new Date().toISOString().slice(0, 10);
	res.set('Content-Disposition', `attachment; filename="qr-labels-${size}-${day}.pdf"`);
	res.type('application/pdf').send(pdf);
});

router.get('/erp/machines', requireCan('editMachines'), async (req, res) => {
	const { plant } = parse(erpMachinesQuery, req.query);
	if (!req.mt.user.visiblePlants.includes(plant)) throw new ApiError(403, 'NOT_YOUR_PLANT', 'Not your plant.');
	await ready();
	const [rows, linked] = await Promise.all([
		erpMachines(plant),
		Machine.find({ plant, erpMachineId: { $ne: null }, retired: { $ne: true } }, { assetId: 1, erpMachineId: 1, name: 1 }).lean(),
	]);
	const usedBy = new Map();
	for (const m of linked) {
		if (!usedBy.has(m.erpMachineId)) usedBy.set(m.erpMachineId, []);
		usedBy.get(m.erpMachineId).push(m.assetId);
	}
	res.json({ machines: rows.map((r) => ({ ...r, usedBy: usedBy.get(r.erpMachineId) || [] })) });
});

router.get('/sheet', requireCan('editMachines'), async (req, res) => {
	const buf = await buildSheet(req.mt.user);
	const day = new Date().toISOString().slice(0, 10);
	res.set('Content-Disposition', `attachment; filename="machine-register-${day}.xlsx"`);
	res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buf);
});

// Rating criticality is part of what the sheet is for, so management (who
// cannot edit machines otherwise) may upload too; the planner refuses any
// non-criticality change their role does not allow.
router.post('/sheet', async (req, res) => {
	const user = req.mt.user;
	if (!can(user.role, 'editMachines') && !can(user.role, 'rateCriticality')) throw new ApiError(403, 'NOT_ALLOWED', 'Your role cannot load the register sheet.');
	const { fileBase64, apply } = parse(sheetBody, req.body);
	const buffer = Buffer.from(fileBase64.replace(/^data:[^,]*,/, ''), 'base64');
	res.json(await importSheet(user, buffer, { apply }));
});

router.get('/tickets', async (req, res) => {
	res.json(await listTickets(req.mt.user, parse(ticketsQuery, req.query)));
});

router.post('/tickets/export', async (req, res) => {
	const { ticketNos } = parse(ticketsExportBody, req.body);
	const buffer = await ticketsWorkbook(req.mt.user, ticketNos);
	res.set('Content-Disposition', `attachment; filename="tickets-${new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)}.xlsx"`);
	res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buffer);
});

router.post('/tickets', requireCan('raiseTickets'), async (req, res) => {
	res.status(201).json(await raiseTicket(req.mt.user, parse(raiseTicketBody, req.body)));
});

router.get('/tickets/:ticketNo', async (req, res) => {
	const { ticketNo } = parse(ticketNoParam, req.params);
	res.json(await getTicket(req.mt.user, ticketNo));
});

const ticketAction = (permission, schema, fn) => [requireCan(permission), async (req, res) => {
	const { ticketNo } = parse(ticketNoParam, req.params);
	const body = schema ? parse(schema, req.body) : {};
	const out = await fn(req.mt.user, ticketNo, body);
	// A ticket on its own, or { ticket, posted / messaged } when WhatsApp was involved.
	res.json(out?.ticketNo ? { ticket: out } : out);
}];

router.post('/tickets/:ticketNo/assign', ...ticketAction('manageTickets', assignBody, (u, no, b) => assignTicket(u, no, b)));
router.post('/tickets/:ticketNo/stop', ...ticketAction('workTickets', stopTimeBody, (u, no, b) => stopMachine(u, no, b)));
router.post('/tickets/:ticketNo/running', ...ticketAction('workTickets', stopTimeBody, (u, no, b) => machineRunning(u, no, b)));
router.post('/tickets/:ticketNo/stops', ...ticketAction('editTicketTimes', stopsBody, (u, no, b) => setStops(u, no, b)));
router.post('/tickets/:ticketNo/close', ...ticketAction('workTickets', closeBody, (u, no, b) => closeTicket(u, no, b)));
router.post('/tickets/:ticketNo/close-time', ...ticketAction('editTicketTimes', closeTimeBody, (u, no, b) => setCloseTime(u, no, b)));
router.post('/tickets/:ticketNo/cancel', ...ticketAction('manageTickets', cancelBody, (u, no, b) => cancelTicket(u, no, b.reason)));
router.post('/tickets/:ticketNo/note', ...ticketAction('workTickets', noteBody, (u, no, b) => noteTicket(u, no, b.text)));
router.post('/tickets/:ticketNo/type', ...ticketAction('manageTickets', ticketTypeBody, (u, no, b) => setTicketType(u, no, b.type)));

router.get('/mis', async (req, res) => {
	const user = req.mt.user;
	if (!can(user.role, 'manageTickets') && user.role !== 'viewer') throw new ApiError(403, 'NOT_ALLOWED', 'Your role cannot see the MIS.');
	const plant = PLANT_CODES.includes(String(req.query.plant || '')) ? String(req.query.plant) : '';
	const out = await misWeeks({ plant });
	if (user.role === 'admin') {
		const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0];
		out.link = `${proto}://${req.get('host')}${req.baseUrl}/public/mis.csv?key=${misKey()}`;
		out.dataLink = `${proto}://${req.get('host')}${req.baseUrl}/public/mis-data.csv?key=${misKey()}`;
	}
	res.json(out);
});

/** The plants a report covers: the user's, or one of them. */
function reportPlants(req) {
	const plant = String(req.query.plant || '');
	const mine = req.mt.user.visiblePlants || [];
	return plant && mine.includes(plant) ? [plant] : mine;
}

router.get('/downtime', requireCan('viewReports'), async (req, res) => {
	const out = await downtimeReport({ plants: reportPlants(req) });
	if (req.mt.user.role === 'admin') {
		const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0];
		const base = `${proto}://${req.get('host')}${req.baseUrl}/public`;
		out.link = `${base}/downtime.csv?key=${misKey()}`;
		out.dataLink = `${base}/downtime-data.csv?key=${misKey()}`;
	}
	res.json(out);
});

router.get('/downtime/breakdowns.csv', requireCan('viewReports'), async (req, res) => {
	res.set('Content-Disposition', 'attachment; filename="machine-downtime-breakdowns.csv"');
	res.type('text/csv').send(downtimeDataCsv(await downtimeReport({ plants: reportPlants(req) })));
});

router.get('/assignees', requireCan('manageTickets'), async (req, res) => {
	const { plant } = parse(assigneesQuery, req.query);
	res.json({ users: await assignees(req.mt.user, plant) });
});

router.get('/whatsapp/health', async (req, res) => {
	res.json(await whatsappStatus());
});

router.get('/users', requireCan('manageUsers'), async (req, res) => {
	res.json(await listUsers());
});

router.post('/users', requireCan('manageUsers'), async (req, res) => {
	res.status(201).json({ user: await createUser(req.mt.user, parse(userCreateBody, req.body)) });
});

router.put('/users/:id', requireCan('manageUsers'), async (req, res) => {
	const { id } = parse(userIdParam, req.params);
	res.json({ user: await updateUser(req.mt.user, id, parse(userUpdateBody, req.body)) });
});

router.post('/departments', requireCan('editDepartments'), async (req, res) => {
	await ready();
	const body = parse(departmentBody, req.body);
	if (await Department.exists({ code: body.code })) throw new ApiError(409, 'DUPLICATE', `Department code ${body.code} is taken.`);
	const last = await Department.findOne().sort({ sort: -1 }).lean();
	const d = await Department.create({ ...body, sort: (last?.sort || 0) + 10 });
	await audit({ user: req.mt.user, entity: 'department', entityId: d.code, action: 'created', note: d.name });
	res.status(201).json({ department: { code: d.code, name: d.name, erpNames: d.erpNames, active: d.active } });
});

// The code is in every asset ID of the department, so only the name, ERP
// names and active flag can change.
router.put('/departments/:code', requireCan('editDepartments'), async (req, res) => {
	await ready();
	const code = String(req.params.code || '').toUpperCase();
	const d = await Department.findOne({ code });
	if (!d) throw new ApiError(404, 'UNKNOWN_DEPARTMENT', `No department ${code}.`);
	const { name, erpNames, active } = parse(departmentUpdateBody, req.body);
	if (name !== undefined) d.name = name;
	if (erpNames !== undefined) d.erpNames = erpNames;
	if (active !== undefined) {
		if (active === false && await Machine.exists({ departmentCode: code, retired: { $ne: true } })) {
			throw new ApiError(409, 'DEPARTMENT_IN_USE', 'Machines are still in this department. Move them first.');
		}
		d.active = Boolean(active);
	}
	await d.save();
	await audit({ user: req.mt.user, entity: 'department', entityId: code, action: 'edited' });
	res.json({ department: { code: d.code, name: d.name, erpNames: d.erpNames, active: d.active } });
});

router.post('/machine-types', requireCan('editDepartments'), async (req, res) => {
	await ready();
	const body = parse(machineTypeBody, req.body);
	const t = await MachineType.findOneAndUpdate({ name: body.name }, { $set: { ...body, active: true } }, { upsert: true, new: true });
	await audit({ user: req.mt.user, entity: 'machine-type', entityId: t.name, action: 'saved', note: t.parts.join(' | ') });
	res.json({ machineType: { name: t.name, kind: t.kind, parts: t.parts, active: t.active } });
});

// ── purchase orders ─────────────────────────────────────────────────────

const buying = requireCan('purchaseOrders');
/** Looking only: also the view-only role. */
const seeBuying = requireCan('viewPurchase');

router.get('/po/setup', seeBuying, async (req, res) => {
	res.json(await poSetup(req.mt.user));
});

router.get('/suppliers', seeBuying, async (req, res) => {
	res.json({ suppliers: await listSuppliers() });
});

router.post('/suppliers', buying, async (req, res) => {
	res.status(201).json({ supplier: await saveSupplier(req.mt.user, null, parse(supplierBody, req.body)) });
});

router.put('/suppliers/:id', buying, async (req, res) => {
	const { id } = parse(supplierIdParam, req.params);
	res.json({ supplier: await saveSupplier(req.mt.user, id, parse(supplierBody, req.body)) });
});

router.get('/items', seeBuying, async (req, res) => {
	res.json({ items: await listItems() });
});

const xlsx = (res, name, buffer) => {
	res.set('Content-Disposition', `attachment; filename="${name}-${new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10)}.xlsx"`);
	res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buffer);
};

// The POs on screen as Excel: pending items, every item, and one row per PO.
router.post('/pos/export', seeBuying, async (req, res) => {
	xlsx(res, 'purchase-orders', await posWorkbook(req.mt.user, parse(posExportBody, req.body).poNos));
});

// The bills on screen as Excel: every bill line with where it went, and one row per bill.
router.post('/bills/export', seeBuying, async (req, res) => {
	xlsx(res, 'bills', await billsWorkbook(req.mt.user, parse(billsExportBody, req.body).billIds));
});

router.get('/pos', seeBuying, async (req, res) => {
	res.json(await listPos(req.mt.user, parse(poListQuery, req.query)));
});

router.post('/pos', buying, async (req, res) => {
	res.status(201).json({ po: await createPo(req.mt.user, parse(poBody, req.body)) });
});

// Before /pos/:key, so "import" is not read as a PO number.
router.post('/pos/import', buying, async (req, res) => {
	const { fileBase64, apply } = parse(sheetBody, req.body);
	res.json(await importRegister(req.mt.user, Buffer.from(fileBase64, 'base64'), { apply }));
});

router.get('/pos/:key', seeBuying, async (req, res) => {
	const { key } = parse(poKeyParam, req.params);
	res.json({ po: await getPo(req.mt.user, key) });
});

router.put('/pos/:key', buying, async (req, res) => {
	const { key } = parse(poKeyParam, req.params);
	res.json({ po: await updatePo(req.mt.user, key, parse(poUpdateBody, req.body)) });
});

router.get('/pos/:key/pdf', seeBuying, async (req, res) => {
	const { key } = parse(poKeyParam, req.params);
	const po = await findPo(req.mt.user, key);
	const pdf = await buildPoPdf(po.toObject());
	res.set('Content-Disposition', `attachment; filename="${key.replace(/\//g, '-')}.pdf"`);
	res.type('application/pdf').send(pdf);
});

router.post('/pos/:key/close', buying, async (req, res) => {
	const { key } = parse(poKeyParam, req.params);
	res.json({ po: await closePo(req.mt.user, key, parse(closePoBody, req.body).reason) });
});

router.post('/pos/:key/reopen', buying, async (req, res) => {
	const { key } = parse(poKeyParam, req.params);
	res.json({ po: await reopenPo(req.mt.user, key) });
});

// ── bills ───────────────────────────────────────────────────────────────

const billFiles = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 10, fields: 5 } }).array('files', 10);
function acceptBillFiles(req, res, next) {
	billFiles(req, res, (err) => {
		if (!err) return next();
		if (err.code === 'LIMIT_FILE_SIZE') return next(new ApiError(413, 'FILE_TOO_LARGE', 'A file is too large (15 MB at most).'));
		if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') return next(new ApiError(400, 'TOO_MANY_FILES', 'At most 10 files (pages) per bill.'));
		return next(new ApiError(400, 'BAD_FORM', 'The upload could not be read. Try again.'));
	});
}

router.post('/bills', buying, acceptBillFiles, async (req, res) => {
	const { plant } = parse(billUploadBody, req.body);
	res.status(201).json({ bill: await createBill(req.mt.user, { plant, files: req.files }) });
});

router.get('/bills', seeBuying, async (req, res) => {
	res.json(await listBills(req.mt.user, parse(billsQuery, req.query)));
});

router.get('/bills/:id', seeBuying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json(await getBill(req.mt.user, id));
});

router.get('/bills/:id/pdf', seeBuying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	const { pdf, filename } = await billPdf(req.mt.user, id);
	res.set('Content-Disposition', `attachment; filename="${filename}"`);
	res.type('application/pdf').send(pdf);
});

router.put('/bills/:id', buying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json(await saveBill(req.mt.user, id, parse(billSaveBody, req.body)));
});

router.post('/bills/:id/supplier', buying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json(await supplierFromBill(req.mt.user, id, parse(supplierBody, req.body)));
});

router.post('/bills/:id/read', buying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json({ bill: await rereadBill(req.mt.user, id) });
});

router.post('/bills/:id/submit', buying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json(await submitBill(req.mt.user, id));
});

router.post('/bills/:id/cancel', buying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json(await cancelBill(req.mt.user, id, parse(cancelBillBody, req.body).reason));
});

router.post('/bills/:id/reopen', buying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json(await reopenBill(req.mt.user, id));
});

router.post('/bills/:id/manual', buying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json(await enterByHand(req.mt.user, id));
});

router.post('/bills/:id/discard', buying, async (req, res) => {
	const { id } = parse(billIdParam, req.params);
	res.json(await discardBill(req.mt.user, id));
});

// ── stock ───────────────────────────────────────────────────────────────

const stockView = requireCan('viewStock');
const stockManage = requireCan('manageStock');

router.get('/stock', stockView, async (req, res) => {
	const q = parse(stockQuery, req.query);
	res.json(await stockRegister(req.mt.user, { ...q, all: Boolean(q.all) }));
});

router.get('/stock.xlsx', stockView, async (req, res) => {
	const q = parse(stockQuery, req.query);
	const { buffer, from, to } = await registerWorkbook(req.mt.user, q);
	res.set('Content-Disposition', `attachment; filename="stock-register-${q.plant || 'all'}-${from}-to-${to}.xlsx"`);
	res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buffer);
});

router.get('/stock/in-stock', requireCan('issueStock'), async (req, res) => {
	res.json({ parts: await inStock(req.mt.user, parse(plantQuery, req.query).plant) });
});

router.get('/stock/items/:code', stockView, async (req, res) => {
	const { code } = parse(itemCodeParam, req.params);
	res.json(await partLedger(req.mt.user, parse(plantQuery, req.query).plant, code));
});

router.get('/stock/receivable', stockManage, async (req, res) => {
	res.json(await receivable(req.mt.user, parse(receivableQuery, req.query)));
});

router.get('/stock/receipts', stockView, async (req, res) => {
	const { poNo } = parse(receivableQuery, req.query);
	if (!poNo) throw new ApiError(400, 'VALIDATION_FAILED', 'Give the PO number.');
	res.json({ receipts: await poReceipts(req.mt.user, poNo) });
});

router.post('/stock/receipts', stockManage, async (req, res) => {
	res.status(201).json(await receiveGoods(req.mt.user, parse(receiveBody, req.body)));
});

router.post('/stock/receipts/:grnNo/cancel', stockManage, async (req, res) => {
	const { grnNo } = parse(grnNoParam, req.params);
	res.json(await cancelReceipt(req.mt.user, grnNo, parse(undoBody, req.body).reason));
});

router.get('/stock/issues', async (req, res) => {
	const ticketNo = String(req.query.ticketNo || '').toUpperCase();
	if (!/^TK-[A-Z]+-\d+$/.test(ticketNo)) throw new ApiError(400, 'VALIDATION_FAILED', 'Give the ticket number.');
	res.json(await ticketParts(req.mt.user, ticketNo));
});

router.post('/stock/issues', requireCan('issueStock'), async (req, res) => {
	res.status(201).json(await issueStock(req.mt.user, parse(issueBody, req.body)));
});

// The count sheet: parts with nothing in or out yet, to fill in and import.
router.get('/stock/opening.xlsx', stockManage, async (req, res) => {
	const { plant } = parse(plantQuery, req.query);
	const { buffer } = await openingSheet(req.mt.user, plant);
	res.set('Content-Disposition', `attachment; filename="opening-count-${plant}.xlsx"`);
	res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buffer);
});

router.post('/stock/opening/import', stockManage, async (req, res) => {
	const { plant, date, fileBase64, apply } = parse(openingImportBody, req.body);
	res.json(await importOpening(req.mt.user, { plant, date, buffer: Buffer.from(fileBase64, 'base64'), apply }));
});

router.post('/stock/opening', stockManage, async (req, res) => {
	res.status(201).json(await addOpening(req.mt.user, parse(openingBody, req.body)));
});

router.post('/stock/adjust', stockManage, async (req, res) => {
	res.status(201).json(await adjustStock(req.mt.user, parse(adjustBody, req.body)));
});

router.post('/stock/moves/:id/undo', requireCan('issueStock'), async (req, res) => {
	const { id } = parse(moveIdParam, req.params);
	res.json(await undoMove(req.mt.user, id, parse(undoBody, req.body).reason, { canManage: can(req.mt.user.role, 'manageStock') }));
});

router.use(errorHandler);

export default router;
