// Prepress priorities: one person's numbers 1 to 5, over all sources and both roles.
// Run: node --test src/prepress-priority.test.js   (made-up jobs and people)
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import {
  attachGridPriorities, planDay, prioritiseWorklist, PRIORITY_COLLECTION, priorityBlock, releaseStale, setPriority, sortWorklist,
} from './prepress-priority.js';

let mongod; let client; let db; let erp; let ctx;

// person a: ledger 11 in Kolkata, 21 in Ahmedabad; person b: 12 / 22
const base = {
  FileReceivedDate: new Date('2026-12-01'), FinallyApproved: 'No', PlateOutput: 'Pending',
  SoftApprovalReqd: 'Yes', SoftApprovalStatus: 'Pending', HardApprovalReqd: 'No', HardApprovalStatus: null,
  MProofApprovalReqd: 'No', MProofApprovalStatus: null,
};
const job = (id, employee, plate, extra = {}) => ({
  ArtworkProcessApprovalID: String(id), OrderBookingDetailsID: id + 1000, EmployeeID: employee, PlatePersonID: plate,
  JobLabel: `J${id}`, ...base, ...extra,
});
const fakePool = (site) => ({
  request() {
    let id;
    return {
      input(_n, v) { id = v; return this; },
      async query(sql) {
        if (!sql.includes('@id')) return { recordset: erp[site].filter((r) => r.OldJobCard) };
        const field = /a\.OrderBookingDetailsID = @id$/.test(sql) ? 'OrderBookingDetailsID' : 'ArtworkProcessApprovalID';
        return { recordset: erp[site].filter((r) => Number(r[field]) === id) };
      },
    };
  },
});
const set = (source, id, role, rank) => setPriority(ctx, {
  source, role, rank, ref: source === 'MONGO_UNORDERED' ? { jobId: String(id) } : { orderBookingDetailsId: id + 1000 },
});
const inUse = async () => (await db.collection(PRIORITY_COLLECTION).find().sort({ _id: 1 }).toArray())
  .map((s) => `${s._id} ${s.jobKey} ${s.roles.join('+')}`);
const refused = (status, text) => (e) => {
  assert.equal(e.status, status); assert.match(e.message, text); return true;
};

before(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ launchTimeout: 120000 }] });
  client = await MongoClient.connect(mongod.getUri());
  db = client.db('prepress');
  ctx = { db, getPool: async (key) => fakePool(key) };
});
after(async () => { await client?.close(); await mongod?.stop(); });
beforeEach(async () => {
  await db.dropDatabase();
  await db.collection('user').insertMany([
    { _id: 'a', active: true, erp: { KOLKATA: { ledgerId: 11 }, AHMEDABAD: { ledgerId: 21 } } },
    { _id: 'b', active: true, erp: { KOLKATA: { ledgerId: 12 }, AHMEDABAD: { ledgerId: 22 } } },
  ]);
  erp = {
    KOL: [job(1, 11, 11), job(2, 11, 12), job(3, 12, 11, { FinallyApproved: 'Yes', SoftApprovalStatus: 'Approved' })],
    AHM: [job(1, 21, 22)],
  };
});

test('a number is given once per person, over both plants and both roles', async () => {
  await set('KOL_SQL', 1, 'prepress', 1);
  await assert.rejects(set('KOL_SQL', 2, 'prepress', 1), refused(409, /already used by J1 /));
  await assert.rejects(set('AMD_SQL', 1, 'prepress', 1), refused(409, /already used by J1 /));
  await assert.rejects(set('KOL_SQL', 3, 'plate', 1), refused(409, /already used by J1 /));
  const r = await set('KOL_SQL', 3, 'plate', 2);
  assert.deepEqual(r.slots.map((s) => s.rank).sort(), [1, 2]);
});

test('two admins picking the same number together: only one gets it', async () => {
  const done = await Promise.allSettled([set('KOL_SQL', 1, 'prepress', 1), set('KOL_SQL', 2, 'prepress', 1), set('AMD_SQL', 1, 'prepress', 1)]);
  assert.equal(done.filter((d) => d.status === 'fulfilled').length, 1);
  assert.equal((await inUse()).length, 1);
});

test('changing or clearing a priority frees the old number', async () => {
  await set('KOL_SQL', 1, 'prepress', 1);
  await set('KOL_SQL', 1, 'prepress', 3);
  assert.deepEqual(await inUse(), ['a|3 KOL_SQL:1 prepress']);
  await set('KOL_SQL', 2, 'prepress', 1);
  await set('KOL_SQL', 1, 'prepress', null);
  assert.deepEqual(await inUse(), ['a|1 KOL_SQL:2 prepress']);
});

test('one person with both roles on a job can use the same number for both', async () => {
  // soft copy still pending although finally approved: both kinds of work are open
  erp.KOL[0].FinallyApproved = 'Yes';
  await set('KOL_SQL', 1, 'prepress', 1);
  await set('KOL_SQL', 1, 'plate', 1);
  assert.deepEqual(await inUse(), ['a|1 KOL_SQL:1 prepress+plate']);
  await set('KOL_SQL', 1, 'plate', 2);
  assert.deepEqual(await inUse(), ['a|1 KOL_SQL:1 prepress', 'a|2 KOL_SQL:1 plate']);
});

test('finished work frees the number, also when it was finished outside this tool', async () => {
  await set('KOL_SQL', 1, 'prepress', 1);
  erp.KOL[0].SoftApprovalStatus = 'Sent';
  await set('KOL_SQL', 2, 'prepress', 1); // no save of job 1 through the tool: found out here
  assert.deepEqual(await inUse(), ['a|1 KOL_SQL:2 prepress']);
});

test('after a save the number goes if the work is done or the job has another person', async () => {
  await set('KOL_SQL', 1, 'prepress', 1);
  await releaseStale(ctx, 'KOL_SQL', { jobId: '1' });
  assert.equal((await inUse()).length, 1);
  erp.KOL[0].EmployeeID = 12;
  await releaseStale(ctx, 'KOL_SQL', { orderBookingDetailsId: 1001 });
  assert.deepEqual(await inUse(), []);
  await set('KOL_SQL', 3, 'plate', 4);
  erp.KOL[2].PlateOutput = 'Done';
  await releaseStale(ctx, 'KOL_SQL', { jobId: '3' });
  assert.deepEqual(await inUse(), []);
});

const three = async () => {
  erp.KOL.push(job(4, 11, 12), job(5, 11, 12));
  await set('KOL_SQL', 1, 'prepress', 1);
  await set('KOL_SQL', 2, 'prepress', 2);
  await set('AMD_SQL', 1, 'prepress', 3);
};

test('when a job is finished the later numbers move up by one, for that person only', async () => {
  await three();
  await set('KOL_SQL', 2, 'plate', 2).catch(() => {}); // not approved yet: refused
  await set('KOL_SQL', 3, 'prepress', 2).catch(() => {});
  erp.KOL[2].FinallyApproved = 'Yes'; erp.KOL[2].PlatePersonID = 12;
  await set('KOL_SQL', 3, 'plate', 2); // person b
  erp.KOL[0].SoftApprovalStatus = 'Sent';
  await releaseStale(ctx, 'KOL_SQL', { jobId: '1' });
  assert.deepEqual(await inUse(), ['a|1 KOL_SQL:2 prepress', 'a|2 AMD_SQL:1 prepress', 'b|2 KOL_SQL:3 plate']);
  await releaseStale(ctx, 'KOL_SQL', { jobId: '1' }); // again: nothing more moves
  assert.equal((await inUse())[0], 'a|1 KOL_SQL:2 prepress');
});

test('finishing a middle job leaves the numbers before it', async () => {
  await three();
  erp.KOL[1].EmployeeID = 12; // given to another person
  await releaseStale(ctx, 'KOL_SQL', { jobId: '2' });
  assert.deepEqual(await inUse(), ['a|1 KOL_SQL:1 prepress', 'a|2 AMD_SQL:1 prepress']);
});

test('clearing a number by hand moves nothing, so an urgent job can take it', async () => {
  await three();
  await set('KOL_SQL', 1, 'prepress', null);
  assert.deepEqual(await inUse(), ['a|2 KOL_SQL:2 prepress', 'a|3 AMD_SQL:1 prepress']);
  await set('KOL_SQL', 4, 'prepress', 1);
  assert.equal((await inUse())[0], 'a|1 KOL_SQL:4 prepress');
});

test('two jobs finished at the same moment, or one saved twice: every other job moves up correctly', async () => {
  for (let i = 0; i < 5; i += 1) {
    await db.collection(PRIORITY_COLLECTION).deleteMany({});
    erp.KOL = [job(1, 11, 12), job(2, 11, 12)];
    await three();
    await set('KOL_SQL', 4, 'prepress', 4);
    await set('KOL_SQL', 5, 'prepress', 5);
    erp.KOL[0].SoftApprovalStatus = 'Sent';
    erp.AHM[0].SoftApprovalStatus = 'Sent';
    await Promise.all([
      releaseStale(ctx, 'KOL_SQL', { jobId: '1' }), releaseStale(ctx, 'AMD_SQL', { jobId: '1' }),
      releaseStale(ctx, 'KOL_SQL', { jobId: '1' }),
    ]);
    assert.deepEqual(await inUse(), ['a|1 KOL_SQL:2 prepress', 'a|2 KOL_SQL:4 prepress', 'a|3 KOL_SQL:5 prepress']);
    erp.AHM[0].SoftApprovalStatus = 'Pending';
  }
});

test('a finished job saved twice at once, with an empty number after it, moves the rest one step only', async () => {
  await three();
  await set('KOL_SQL', 2, 'prepress', null);
  erp.KOL[0].SoftApprovalStatus = 'Sent';
  await Promise.all([1, 2, 3].map(() => releaseStale(ctx, 'KOL_SQL', { jobId: '1' })));
  assert.deepEqual(await inUse(), ['a|2 AMD_SQL:1 prepress']);
});

test('one job with two numbers for the same person: the plate number stays and moves up', async () => {
  erp.KOL[0].FinallyApproved = 'Yes';
  await set('KOL_SQL', 1, 'prepress', 1);
  await set('KOL_SQL', 1, 'plate', 2);
  await set('KOL_SQL', 2, 'prepress', 3);
  erp.KOL[0].SoftApprovalStatus = 'Approved';
  await releaseStale(ctx, 'KOL_SQL', { jobId: '1' });
  assert.deepEqual(await inUse(), ['a|1 KOL_SQL:1 plate', 'a|2 KOL_SQL:2 prepress']);
});

test('work finished in the ERP: both screens move the numbers up when they are opened', async () => {
  await three();
  erp.KOL[0].SoftApprovalStatus = 'Sent';
  const list = await prioritiseWorklist(ctx, 'a', [
    { __SourceDB: 'AMD_SQL', ID: '1', Operation: 'Soft Copy Approval' }, { __SourceDB: 'KOL_SQL', ID: '2', Operation: 'Soft Copy Approval' },
  ]);
  assert.deepEqual(list.map((r) => [r.ID, r.Priority]), [['2', 1], ['1', 2]]);
  erp.KOL[1].SoftApprovalStatus = 'Sent';
  const live = await attachGridPriorities(ctx, [
    { ...erp.KOL[1], __SourceDB: 'KOL_SQL', EmployeeUserKey: 'a' }, { ...erp.AHM[0], __SourceDB: 'AMD_SQL', EmployeeUserKey: 'a' },
  ], ['KOL_SQL', 'AMD_SQL']);
  assert.deepEqual(live.map((s) => [s.rank, s.jobKey]), [[1, 'AMD_SQL:1']]);
});

test('if the ERP cannot be read, no number is lost or moved', async () => {
  await three();
  const down = { db, getPool: async () => { throw new Error('ERP down'); } };
  const list = await prioritiseWorklist(down, 'a', [{ __SourceDB: 'KOL_SQL', ID: '2', Operation: 'Soft Copy Approval' }]);
  assert.equal(list[0].Priority, 2);
  assert.equal((await inUse()).length, 3);
});

test('picking the number of a finished job says that the numbers moved', async () => {
  await three();
  erp.KOL[0].SoftApprovalStatus = 'Sent';
  await assert.rejects(set('KOL_SQL', 4, 'prepress', 1), refused(409, /J1 is finished.*J2 is now priority 1/));
  await set('KOL_SQL', 4, 'prepress', 3);
});

test('a job that is not in the person\'s list cannot take a number', async () => {
  await assert.rejects(set('KOL_SQL', 1, 'plate', 1), refused(422, /after final approval/));
  await assert.rejects(set('KOL_SQL', 3, 'prepress', 1), refused(422, /No soft copy/));
  await assert.rejects(set('KOL_SQL', 9, 'prepress', 1), refused(404, /no longer/));
  await assert.rejects(set('KOL_SQL', 1, 'prepress', 6), refused(400, /1 to 5/));
  await assert.rejects(set('KOL_SQL', 1, 'other', 1), refused(400, /role/));
  assert.match(priorityBlock({ ...base, EmployeeUserKey: 'a', FileReceivedDate: null }, 'prepress'), /file/i);
  assert.match(priorityBlock({ ...base }, 'prepress'), /Choose the prepress person/);
});

test('unordered jobs share the same numbers', async () => {
  const _id = new ObjectId();
  await db.collection('ArtworkUnordered').insertOne({
    _id, tokenNumber: 'UN-1', assignedTo: { prepressUserKey: 'a', plateUserKey: 'b' }, artwork: { fileReceivedDate: new Date() },
    approvals: { soft: { required: true, status: 'Pending' } }, finalApproval: { approved: false }, plate: { output: 'Pending' },
  });
  await set('MONGO_UNORDERED', _id, 'prepress', 1);
  await assert.rejects(set('KOL_SQL', 1, 'prepress', 1), refused(409, /UN-1/));
  await db.collection('ArtworkUnordered').updateOne({ _id }, { $set: { iscancelled: 1 } });
  await set('KOL_SQL', 1, 'prepress', 1);
  assert.deepEqual(await inUse(), ['a|1 KOL_SQL:1 prepress']);
});

test('the prepress table gets the live numbers only, and why a priority is off', async () => {
  await set('KOL_SQL', 1, 'prepress', 1);
  await set('KOL_SQL', 2, 'prepress', 2);
  const rows = [
    { ...erp.KOL[0], __SourceDB: 'KOL_SQL', EmployeeUserKey: 'a', PlateUserKey: 'a' },
    { ...erp.KOL[1], __SourceDB: 'KOL_SQL', EmployeeUserKey: 'b', PlateUserKey: 'b' }, // reassigned meanwhile
    { ...base, __SourceDB: 'KOL_SQL', ArtworkProcessApprovalID: null },
  ];
  const live = await attachGridPriorities(ctx, rows, ['KOL_SQL']);
  assert.deepEqual(live.map((s) => [s.person, s.rank, s.jobKey, s.jobLabel]), [['a', 1, 'KOL_SQL:1', 'J1']]);
  assert.equal(rows[0].PrepressPriorityBlock, null);
  assert.match(rows[0].PlatePriorityBlock, /final approval/);
  assert.match(rows[2].PrepressPriorityBlock, /Save/);
});

test('a job the pending list hides cannot take or keep a number', async () => {
  await set('KOL_SQL', 1, 'prepress', 1);
  erp.KOL[0].OldJobCard = 1; // the card on the artwork record was deleted and made again
  await assert.rejects(set('KOL_SQL', 1, 'prepress', 2), refused(422, /old job card/));
  const rows = [
    { ...erp.KOL[0], OldJobCard: undefined, __SourceDB: 'KOL_SQL', EmployeeUserKey: 'a' },
    { ...base, __SourceDB: 'MONGO_UNORDERED', __MongoId: 'x', EmployeeUserKey: 'a', IsCancelled: true },
  ];
  assert.deepEqual(await attachGridPriorities(ctx, rows, ['KOL_SQL', 'MONGO_UNORDERED']), []);
  assert.match(rows[0].PrepressPriorityBlock, /old job card/);
  assert.match(rows[1].PrepressPriorityBlock, /cancelled/);
  await set('KOL_SQL', 2, 'prepress', 1);
});

test('the pending list: 1 to 5 first, then plan date over all sources, no date last', async () => {
  await set('KOL_SQL', 2, 'prepress', 2);
  await set('AMD_SQL', 1, 'prepress', 1);
  const row = (src, ID, Operation, PlanDate) => ({ __SourceDB: src, ID, Operation, PlanDate });
  const out = await prioritiseWorklist(ctx, 'a', [
    row('KOL_SQL', '7', 'Soft Copy Approval', null),
    row('KOL_SQL', '8', 'Soft Copy Approval', '02-Jan-2027'),
    row('KOL_SQL', '2', 'Soft Copy Approval', '05-Jan-2027'),
    row('KOL_SQL', '2', 'Plate Output', '09-Jan-2027'), // the prepress number is not the plate's
    row('AMD_SQL', '9', 'Hard Copy Approval', '28-Dec-2026'),
    row('AMD_SQL', '1', 'Hard Copy Approval', '20-Jan-2027'),
    { __SourceDB: 'MONGO_UNORDERED', __MongoId: 'x', Operation: 'Soft Copy Approval', PlanDate: new Date('2026-12-31T20:00:00Z') },
  ]);
  assert.deepEqual(out.map((r) => [r.ID ?? 'UN', r.Operation[0], r.Priority]), [
    ['1', 'H', 1], ['2', 'S', 2], ['9', 'H', null], ['UN', 'S', null], ['8', 'S', null], ['2', 'P', null], ['7', 'S', null],
  ]);
});

test('plan dates as text and as dates fall on the same day in India', () => {
  assert.equal(planDay('01-Jan-2027'), planDay(new Date('2026-12-31T20:00:00Z')));
  assert.equal(planDay('02-Jan-2027') - planDay('28-Dec-2026'), 5);
  assert.equal(planDay(''), null);
  assert.deepEqual(sortWorklist([]), []);
});
