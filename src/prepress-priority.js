// Prepress FMS: job priorities 1 to 5, per person.
//
// Each person has one set of numbers over Kolkata, Ahmedabad and unordered
// jobs, prepress and plate work together. One document per number in use, and
// its _id is "<person>|<number>", so MongoDB itself refuses a number twice:
//   { _id, person, rank, jobKey, source, jobId, jobLabel, roles, setBy, setAt }
// `roles` holds both 'prepress' and 'plate' when one person does both on the
// same job with the same number.
//
// A number counts only while the job is in that person's pending list. The
// job is moved on in several places (this tool, the ERP), so that is checked
// against the job itself, not trusted from the stored document.
//
// When a job leaves the list (work done, cancelled, given to another person)
// that person's later numbers move up by one. Clearing or changing a number by
// hand moves nothing, so admin can free number 1 for an urgent job.

import { ObjectId } from 'mongodb';

export const PRIORITY_COLLECTION = 'prepressPriorities';
export const RANKS = [1, 2, 3, 4, 5];
const ROLES = ['prepress', 'plate'];
const SITE = { KOL_SQL: 'KOLKATA', AMD_SQL: 'AHMEDABAD' };
const POOL = { KOL_SQL: 'KOL', AMD_SQL: 'AHM' };

const upper = (v) => String(v ?? '').trim().toUpperCase();
const personKey = (v) => (v ? String(v).toLowerCase() : null);
const isYes = (v) => ['YES', 'Y', '1', 'TRUE'].includes(upper(v));

export function jobKeyOf(source, jobId) {
  return source && jobId ? `${source}:${jobId}` : null;
}

export class PriorityError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function hasFileDate(value) {
  if (!value) return false;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) || d.getUTCFullYear() > 1900;
}

/**
 * Why this job cannot have a priority for this role now, or null when it can.
 * The same conditions as the user-wise pending list, so that a used number
 * always belongs to a row its person can see. `job` has the grid's field names.
 */
export function priorityBlock(job, role) {
  const plate = role === 'plate';
  const key = plate ? job.PlateUserKey : job.EmployeeUserKey;
  const name = plate ? job.PlatePerson : job.PrepressPerson;
  if (!key) {
    if (name) return 'This person is not in the FMS user list';
    return plate ? 'Choose the plate person first' : 'Choose the prepress person first';
  }
  if (job.IsCancelled) return 'This unordered job is cancelled';
  // the pending list goes by the job card on the artwork record
  if (job.OldJobCard) return 'Not in the pending list: its artwork record still has the old job card, which was deleted or cancelled';
  if (!hasFileDate(job.FileReceivedDate)) return 'The file is not received yet';
  if (plate) {
    if (['DONE', 'NOT REQUIRED'].includes(upper(job.PlateOutput))) return 'The plate work is closed';
    if (!upper(job.PlateOutput)) return 'Set Plate Output to Pending first';
    if (upper(job.FinallyApproved) !== 'YES') return 'Plate priority can be set after final approval';
    return null;
  }
  const mongo = job.__SourceDB === 'MONGO_UNORDERED';
  const none = 'No soft copy, hard copy or machine proof is pending';
  if (mongo && upper(job.FinallyApproved) === 'YES') return none;
  const open = ['Soft', 'Hard', 'MProof'].some((k) => {
    if (!isYes(job[`${k}ApprovalReqd`])) return false;
    const status = upper(job[`${k}ApprovalStatus`]);
    return mongo ? !['APPROVED', 'SENT'].includes(status) : ['PENDING', 'REDO'].includes(status);
  });
  return open ? null : none;
}

function rolePerson(job, role) {
  return personKey(role === 'plate' ? job.PlateUserKey : job.EmployeeUserKey);
}

function holds(slot, job, role) {
  return slot.roles.includes(role) && rolePerson(job, role) === slot.person && !priorityBlock(job, role);
}

function rowJobKey(row) {
  return jobKeyOf(row.__SourceDB, row.__SourceDB === 'MONGO_UNORDERED' ? row.__MongoId : row.ArtworkProcessApprovalID);
}

const publicSlot = (s, roles = s.roles) => ({
  person: s.person, rank: s.rank, jobKey: s.jobKey, jobLabel: s.jobLabel, roles,
});

/**
 * Add what the prepress table needs to its rows: the job's key, the person
 * keys and why a priority is off for a role. Returns the numbers in use.
 * `sources` are the sources the rows were read from.
 */
export async function attachGridPriorities({ db, getPool }, rows, sources) {
  const [slots, ...old] = await Promise.all([
    db.collection(PRIORITY_COLLECTION).find({ source: { $in: sources } }).toArray(),
    ...sources.filter((s) => POOL[s]).map(async (source) => {
      const pool = await getPool(POOL[source]);
      const { recordset } = await pool.request().query(SQL_OLD_CARDS);
      return (recordset || []).map((r) => jobKeyOf(source, r.ArtworkProcessApprovalID));
    }),
  ]);
  const oldCard = new Set(old.flat());
  const rowsByJob = new Map();
  for (const row of rows) {
    const key = rowJobKey(row);
    row.PriorityJobKey = key;
    row.OldJobCard = oldCard.has(key);
    row.PrepressPersonKey = rolePerson(row, 'prepress');
    row.PlatePersonKey = rolePerson(row, 'plate');
    const missing = key ? null : 'Save the prepress details of this job first';
    row.PrepressPriorityBlock = missing || priorityBlock(row, 'prepress');
    row.PlatePriorityBlock = missing || priorityBlock(row, 'plate');
    if (key) rowsByJob.set(key, row);
  }
  const heldRoles = (slot) => {
    const row = rowsByJob.get(slot.jobKey);
    return row ? slot.roles.filter((r) => holds(slot, row, r)) : [];
  };
  const current = await releaseFinished({ db, getPool }, slots,
    (s) => heldRoles(s).length < s.roles.length, { source: { $in: sources } });
  return current.map((s) => publicSlot(s, heldRoles(s))).filter((s) => s.roles.length);
}

/** A plan date as a day number, whether text ("02-Jan-2026") or a date; null when blank. */
export function planDay(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    const m = value.trim().match(/^(\d{1,2})[-\s]([A-Za-z]{3})[A-Za-z]*[-\s](\d{4})$/);
    if (m) {
      const month = 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(m[2].toLowerCase()) / 3;
      if (Number.isInteger(month) && month >= 0) return Date.UTC(Number(m[3]), month, Number(m[1])) / 86400000;
    }
  }
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) return null;
  return Math.floor((t + 5.5 * 3600000) / 86400000); // the day in India
}

/** One person's pending rows: priority 1 to 5 first, then by plan date, no date last. */
export function sortWorklist(rows) {
  const last = Number.MAX_SAFE_INTEGER;
  return rows
    .map((row, at) => ({ row, at, rank: row.Priority || last, day: planDay(row.PlanDate) ?? last }))
    .sort((a, b) => a.rank - b.rank || a.day - b.day || a.at - b.at)
    .map((x) => x.row);
}

/** Add Priority to one person's pending rows and put them in order. */
export async function prioritiseWorklist(ctx, person, rows) {
  const workKey = (row) => {
    const key = jobKeyOf(row.__SourceDB, row.__SourceDB === 'MONGO_UNORDERED' ? row.__MongoId : row.ID);
    return `${key}|${row.Operation === 'Plate Output' ? 'plate' : 'prepress'}`;
  };
  const listed = new Set(rows.map(workKey));
  const mine = { person: personKey(person) };
  const slots = person
    ? await releaseFinished(ctx, await ctx.db.collection(PRIORITY_COLLECTION).find(mine).toArray(),
      (s) => s.roles.some((r) => !listed.has(`${s.jobKey}|${r}`)), mine)
    : [];
  const rank = new Map();
  for (const s of slots) for (const r of s.roles) rank.set(`${s.jobKey}|${r}`, s.rank);
  return sortWorklist(rows.map((row) => ({ ...row, Priority: rank.get(workKey(row)) ?? null })));
}

// ---------- the job as it is now ----------

async function loadMongoJob(db, id) {
  if (!ObjectId.isValid(String(id))) return null;
  const d = await db.collection('ArtworkUnordered').findOne({ _id: new ObjectId(String(id)) });
  if (!d || d.status?.isDeleted === true || Number(d.iscancelled) === 1) return null;
  const reqd = (a) => (a?.required ? 'Yes' : 'No');
  return {
    __SourceDB: 'MONGO_UNORDERED',
    jobId: String(d._id),
    jobLabel: d.tokenNumber || 'Unordered job',
    EmployeeUserKey: d.assignedTo?.prepressUserKey ?? null,
    PlateUserKey: d.assignedTo?.plateUserKey ?? null,
    FileReceivedDate: d.artwork?.fileReceivedDate ?? null,
    SoftApprovalReqd: reqd(d.approvals?.soft),
    SoftApprovalStatus: d.approvals?.soft?.status ?? null,
    HardApprovalReqd: reqd(d.approvals?.hard),
    HardApprovalStatus: d.approvals?.hard?.status ?? null,
    MProofApprovalReqd: reqd(d.approvals?.machineProof),
    MProofApprovalStatus: d.approvals?.machineProof?.status ?? null,
    FinallyApproved: d.finalApproval?.approved ? 'Yes' : 'No',
    PlateOutput: d.plate?.output ?? null,
  };
}

// Artwork records whose own job card was deleted or cancelled, with another card in use.
const SQL_OLD_CARDS = `
  SELECT a.ArtworkProcessApprovalID
  FROM dbo.ArtworkProcessApproval a
  JOIN dbo.JobBookingJobCard c ON c.JobBookingID = a.JobBookingID
  WHERE ISNULL(c.IsDeletedTransaction, 0) <> 0 OR ISNULL(c.IsCancel, 0) <> 0`;

// Only a job the prepress table still lists (not deleted, cancelled or closed).
const SQL_JOB = `
  SELECT TOP 1
    a.ArtworkProcessApprovalID, a.EmployeeID, a.PlatePersonID, a.FileReceivedDate,
    a.SoftApprovalReqd, a.SoftApprovalStatus, a.HardApprovalReqd, a.HardApprovalStatus,
    a.MProofApprovalReqd, a.MProofApprovalStatus, a.FinallyApproved, a.PlateOutput,
    JobLabel = COALESCE(NULLIF(j.JobBookingNo, ''), d.SalesOrderNo),
    OldJobCard = CASE WHEN ISNULL(c.IsDeletedTransaction, 0) <> 0 OR ISNULL(c.IsCancel, 0) <> 0 THEN 1 ELSE 0 END
  FROM dbo.ArtworkProcessApproval a
  JOIN dbo.JobOrderBookingDetails d
    ON d.OrderBookingDetailsID = a.OrderBookingDetailsID AND ISNULL(d.IsDeletedTransaction, 0) = 0
  LEFT JOIN dbo.JobBookingJobCard j
    ON j.OrderBookingDetailsID = a.OrderBookingDetailsID AND ISNULL(j.IsDeletedTransaction, 0) = 0
  LEFT JOIN dbo.JobBookingJobCard c ON c.JobBookingID = a.JobBookingID
  WHERE ISNULL(j.IsCancel, 0) <> 1 AND ISNULL(j.IsClose, 0) <> 1 AND `;

async function loadSqlJob(db, getPool, source, { jobId, orderBookingDetailsId }) {
  const byOrder = orderBookingDetailsId !== undefined && orderBookingDetailsId !== null;
  const id = Number(byOrder ? orderBookingDetailsId : jobId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const pool = await getPool(POOL[source]);
  const result = await pool.request()
    .input('id', id)
    .query(SQL_JOB + (byOrder ? 'a.OrderBookingDetailsID = @id' : 'a.ArtworkProcessApprovalID = @id'));
  const r = result.recordset?.[0];
  if (!r) return null;

  const path = `erp.${SITE[source]}.ledgerId`;
  const ids = [r.EmployeeID, r.PlatePersonID].filter(Boolean).map(Number);
  const users = ids.length
    ? await db.collection('user').find({ active: true, [path]: { $in: ids } }, { projection: { erp: 1 } }).toArray()
    : [];
  const keys = new Map(users.map((u) => [Number(u.erp[SITE[source]].ledgerId), u._id]));
  return {
    ...r,
    __SourceDB: source,
    jobId: String(r.ArtworkProcessApprovalID),
    jobLabel: r.JobLabel || `Job ${r.ArtworkProcessApprovalID}`,
    EmployeeUserKey: keys.get(Number(r.EmployeeID)) ?? null,
    PlateUserKey: keys.get(Number(r.PlatePersonID)) ?? null,
    PrepressPerson: r.EmployeeID ? 'set' : null,
    PlatePerson: r.PlatePersonID ? 'set' : null,
  };
}

async function loadJob({ db, getPool }, source, ref) {
  if (source === 'MONGO_UNORDERED') return loadMongoJob(db, ref.jobId);
  if (SITE[source]) return loadSqlJob(db, getPool, source, ref);
  throw new PriorityError(400, `Unknown source ${source}`);
}

// ---------- changes ----------

async function dropRoles(col, filter, roles, session) {
  await col.updateMany({ ...filter, roles: { $in: roles } }, { $pull: { roles: { $in: roles } } }, { session });
  const { deletedCount } = await col.deleteMany({ ...filter, roles: { $size: 0 } }, { session });
  return deletedCount;
}

/** All of `work` or none of it, also when two saves touch the same numbers. */
function inTransaction(db, work) {
  return db.client.withSession((session) => session.withTransaction(() => work(session)));
}

/** End `gone` roles of a slot; when nothing is left of it, the person's later numbers move up by one. */
async function endRoles(db, slot, gone) {
  const col = db.collection(PRIORITY_COLLECTION);
  await inTransaction(db, async (session) => {
    const { _id, jobKey, person, rank } = slot;
    // 0: its other role still needs the number, or another save has already ended it and moved the rest
    if (!(await dropRoles(col, { _id, jobKey }, gone, session))) return;
    const later = await col.find({ person, rank: { $gt: rank } }, { session }).toArray();
    if (!later.length) return;
    await col.deleteMany({ _id: { $in: later.map((s) => s._id) } }, { session });
    await col.insertMany(later.map((s) => ({ ...s, _id: `${person}|${s.rank - 1}`, rank: s.rank - 1 })), { session });
  });
}

/**
 * Work can also be finished in the ERP, without a save here. Check the slots
 * that look finished against the job itself, then read the numbers again.
 */
async function releaseFinished(ctx, slots, looksFinished, filter) {
  const jobs = new Map(slots.filter(looksFinished).map((s) => [s.jobKey, s]));
  if (!jobs.size) return slots;
  for (const s of jobs.values()) await releaseStaleQuietly(ctx, s.source, { jobId: s.jobId });
  return ctx.db.collection(PRIORITY_COLLECTION).find(filter).toArray();
}

/** Free a job's numbers that no longer hold: work done, or given to another person. */
export async function releaseStale(ctx, source, ref) {
  const col = ctx.db.collection(PRIORITY_COLLECTION);
  // nearly every save is for a job without a priority: do not read the ERP for it
  if (!(await col.findOne({ source }, { projection: { _id: 1 } }))) return;
  if (ref.jobId && !(await col.findOne({ jobKey: jobKeyOf(source, ref.jobId) }))) return;
  const job = await loadJob(ctx, source, ref);
  const jobKey = jobKeyOf(source, job ? job.jobId : ref.jobId);
  if (!jobKey) return;
  // the highest number first: ending one moves only the numbers after it
  for (const slot of await col.find({ jobKey }).sort({ rank: -1 }).toArray()) {
    const gone = slot.roles.filter((r) => !job || !holds(slot, job, r));
    if (gone.length) await endRoles(ctx.db, slot, gone);
  }
}

/** releaseStale after a save: the save itself is done, so a failure here is only logged. */
export async function releaseStaleQuietly(ctx, source, ref) {
  try {
    await releaseStale(ctx, source, ref);
  } catch (e) {
    console.error('[PRIORITY] Could not refresh priorities after a save:', e.message);
  }
}

/**
 * Give a job a priority (1 to 5) for its prepress or plate person, or clear it
 * (rank null). Returns the job's key and that person's numbers now in use.
 */
export async function setPriority(ctx, { source, ref, role, rank, setBy }) {
  if (!ROLES.includes(role)) throw new PriorityError(400, 'role must be prepress or plate');
  if (rank !== null && !RANKS.includes(rank)) throw new PriorityError(400, 'Priority must be 1 to 5, or blank');
  const col = ctx.db.collection(PRIORITY_COLLECTION);
  const job = await loadJob(ctx, source, ref);
  if (!job) throw new PriorityError(404, 'This job is no longer in the prepress table. Refresh the page.');
  const jobKey = jobKeyOf(source, job.jobId);
  const person = rolePerson(job, role);

  if (rank === null) {
    await dropRoles(col, { jobKey }, [role]);
  } else {
    const block = priorityBlock(job, role);
    if (block) throw new PriorityError(422, `${job.jobLabel}: ${block}.`);
    const _id = `${person}|${rank}`;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await inTransaction(ctx.db, async (session) => {
          await col.updateOne(
            { _id, jobKey },
            {
              $addToSet: { roles: role },
              $set: { source, jobId: job.jobId, jobLabel: job.jobLabel, setBy: setBy || 'admin', setAt: new Date() },
              $setOnInsert: { person, rank },
            },
            { upsert: true, session }
          );
          await dropRoles(col, { jobKey, _id: { $ne: _id } }, [role], session);
        });
        break;
      } catch (e) {
        if (e.code !== 11000) throw e;
      }
      // Another job has this number. It is free only if that job no longer needs it.
      const holder = await col.findOne({ _id });
      if (holder && holder.jobKey !== jobKey) {
        await releaseStale(ctx, holder.source, { jobId: holder.jobId });
        const still = await col.findOne({ _id });
        if (still && still.jobKey !== jobKey) {
          throw new PriorityError(409, still.jobKey === holder.jobKey
            ? `Priority ${rank} is already used by ${still.jobLabel} for this person. Change or clear that one first.`
            : `${holder.jobLabel} is finished, so the numbers moved up and ${still.jobLabel} is now priority ${rank}. Refresh the page to see them.`);
        }
      }
      if (attempt >= 3) throw new PriorityError(409, `Priority ${rank} was taken just now. Try again.`);
    }
  }

  const slots = person ? await col.find({ person }).toArray() : [];
  return { jobKey, role, person, slots: slots.map((s) => publicSlot(s)) };
}
