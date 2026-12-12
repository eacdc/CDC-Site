import { config } from '../config.js';
import { logger } from '../logger.js';
import { groups, messages, runs } from '../db.js';
import { maytapi } from '../maytapi/client.js';
import { normaliseMessages, isLoggedIn } from '../maytapi/normalise.js';
import { filterNewMessages, newestOf } from './cursor.js';
import { assignThreadRoots } from '../detector/threads.js';
import { detectForGroup } from '../detector/detect.js';
import { runEscalations } from '../router/escalate.js';
import { runFirstAlerts } from '../router/first-alert.js';
import { takePollLease, releasePollLease, WHO } from './lock.js';
import { runAckPoll } from '../router/acknowledge.js';
import { runResolutionChecks } from '../detector/resolution.js';
import { runTranscriptions } from '../media/transcribe.js';

let lastSessionAlertAt = 0;
const SESSION_ALERT_COOLDOWN_MS = 30 * 60 * 1000;

export async function checkSession() {
  const raw = await maytapi.getStatus();
  const ok = isLoggedIn(raw);
  if (!ok && Date.now() - lastSessionAlertAt > SESSION_ALERT_COOLDOWN_MS) {
    lastSessionAlertAt = Date.now();
    logger.error({ raw }, 'maytapi session not logged in');
    if (config.adminPhone) {
      try {
        await maytapi.sendMessage(
          config.adminPhone,
          '⚠️ WhatsApp Monitor: the CDC WhatsApp session is not logged in. Re-pair the phone.',
        );
      } catch (err) {
        logger.error({ err: String(err) }, 'failed to send session alert');
      }
    }
  }
  return { ok, raw };
}

/**
 * Fetches back far enough to reach the cursor, a page at a time.
 *
 * `count` keeps each response bounded; without it the payload grows on every
 * call as the WhatsApp-Web session lazily loads more history - one group went
 * 51 -> 101 -> 148 across three consecutive polls. But a bounded page can miss
 * messages when a group is busier than one page per interval, so when a page
 * holds nothing at or older than the cursor there is more to find, and we walk
 * back another page.
 *
 * Stopping at maxPages, or running out of time, is the real possible_gap:
 * messages arrived faster than we could page back, and some may have been
 * missed.
 */
export async function fetchBackToCursor(groupId, state, fetchPage = maytapi.getMessages) {
  const { messageCount, maxPages, groupBudgetMs } = config.maytapi;
  const deadline = Date.now() + groupBudgetMs;
  const seen = new Set();
  const all = [];
  let pages = 0;
  let reachedCursor = false;

  for (let page = 0; page < maxPages; page++) {
    // Checked before the call, not after: one group having a bad day must not
    // stop the others from being polled at all.
    if (page > 0 && Date.now() > deadline) break;

    const batch = normaliseMessages(await fetchPage(groupId, { count: messageCount, page }));
    pages += 1;

    for (const m of batch) {
      if (!seen.has(m.msgId)) {
        seen.add(m.msgId);
        all.push(m);
      }
    }

    // No more history to walk back through.
    if (batch.length === 0) {
      reachedCursor = true;
      break;
    }

    // This page reaches at or past the cursor, so nothing older is missing.
    const { possibleGap } = filterNewMessages(batch, state, config.cursorOverlapSeconds);
    if (!possibleGap) {
      reachedCursor = true;
      break;
    }
  }

  return { fetched: all, pages, reachedCursor };
}

/**
 * Stores a batch of normalised messages, ignoring the ones already there.
 *
 * Shared by the poller and the catch-up script, which differ only in how they
 * decide what to keep - the storing itself, thread roots and duplicate handling
 * included, must not be written twice.
 */
export async function storeMessages(group, keep, now) {
  if (keep.length === 0) return 0;

  // A quoted message is always older than the message quoting it, so its
  // root is already stored - unless it predates joinedAt or has aged out,
  // which assignThreadRoots handles by rooting the thread at the id itself.
  const quoted = [...new Set(keep.map((m) => m.quotedMsgId).filter(Boolean))];
  const known = new Map(
    (await messages().find({ msgId: { $in: quoted } }).toArray()).map((m) => [m.msgId, m]),
  );
  const rooted = assignThreadRoots(keep, (id) => known.get(id) ?? null);

  const docs = rooted.map((m) => ({
    msgId: m.msgId,
    groupId: group._id,
    senderId: m.senderId,
    senderName: m.senderName,
    ts: m.ts,
    receivedAt: now,
    text: m.text,
    type: m.type,
    mediaUrl: m.mediaUrl,
    // The transcriber reads filename to pick the upload extension, so without
    // these it always guesses .oga - right for a voice note only by luck.
    mime: m.mime ?? null,
    filename: m.filename ?? null,
    quotedMsgId: m.quotedMsgId,
    threadRootId: m.threadRootId,
    fromMe: m.fromMe,
    classified: false,
  }));

  try {
    const res = await messages().insertMany(docs, { ordered: false });
    return res.insertedCount;
  } catch (err) {
    // Duplicate-key errors are expected — that is the overlap window working.
    const writeErrors = err?.writeErrors ?? [];
    if (err?.code === 11000 || writeErrors.length) {
      const nonDup = writeErrors.filter((e) => e.code !== 11000);
      if (nonDup.length) throw err;
      return err.result?.nInserted ?? err.insertedCount ?? 0;
    }
    throw err;
  }
}

/**
 * Ids of the chats with activity in the last `days` days, from one cheap call
 * (~1.5s for every chat, against ~1-16s per group for getMessages). Null when
 * the call fails or the answer is not understood: then every group is polled.
 */
export async function recentlyActiveChatIds(days = config.maytapi.activeDays, list = maytapi.getConversations) {
  if (!days) return null;
  try {
    const res = await list({ days });
    const rows = Array.isArray(res?.data) ? res.data : Array.isArray(res?.data?.conversations) ? res.data.conversations : null;
    if (!rows) return null;
    const ids = new Set();
    for (const r of rows) {
      const id = r?._serialized ?? r?.id?._serialized ?? (typeof r?.id === 'string' ? r.id : null);
      if (id) ids.add(id);
    }
    // An empty answer is more likely a hiccup than a silent day across every chat.
    return ids.size ? ids : null;
  } catch (err) {
    logger.warn({ err: String(err) }, 'getConversations failed; polling every group');
    return null;
  }
}

/**
 * Whether a group is fetched this cycle: always when activity is unknown or it
 * had activity recently; otherwise only when it has not been fetched for
 * idlePollMs (a safety net in case the activity list misses it). A quiet group
 * that failed last time waits for that too: with no activity there is nothing
 * new to fetch, and retrying it every cycle is what made cycles overrun.
 */
export function shouldPoll(group, active, now = Date.now()) {
  if (!active) return true;
  if (active.has(group._id)) return true;
  if (!group.lastRunAt) return true;
  return now - new Date(group.lastRunAt).getTime() >= config.maytapi.idlePollMs;
}

/** Poll one group. Never throws — errors are recorded on the group doc. */
export async function pollGroup(group) {
  const now = new Date();
  const startedAt = Date.now();

  // First ever poll: start the clock now, ingest nothing older.
  let joinedAt = group.joinedAt;
  if (!joinedAt) {
    joinedAt = now;
    await groups().updateOne({ _id: group._id }, { $set: { joinedAt } });
    logger.info({ groupId: group._id }, 'first poll - joinedAt set to now');
  }

  try {
    const state = { joinedAt, lastTs: group.lastTs ?? null };
    const { fetched, pages, reachedCursor } = await fetchBackToCursor(group._id, state);

    const { keep } = filterNewMessages(fetched, state, config.cursorOverlapSeconds);

    if (!reachedCursor) {
      logger.warn(
        { groupId: group._id, fetched: fetched.length, pages, lastTs: group.lastTs },
        'possible_gap: paged back the maximum and still found nothing older than the cursor',
      );
    }

    const ingested = await storeMessages(group, keep, now);

    const newest = newestOf(keep) ?? newestOf(fetched);
    const update = { lastRunAt: now, lastRunStatus: 'ok', lastRunError: null };
    if (newest && (!group.lastTs || newest.ts > group.lastTs)) {
      update.lastTs = newest.ts;
      update.lastMsgId = newest.msgId;
    }
    await groups().updateOne({ _id: group._id }, { $set: update });

    logger.info(
      {
        groupId: group._id,
        fetched: fetched.length,
        pages,
        kept: keep.length,
        ingested,
        ms: Date.now() - startedAt,
      },
      'group polled',
    );
    return { ingested };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ groupId: group._id, err: message }, 'group poll failed');
    await groups().updateOne(
      { _id: group._id },
      { $set: { lastRunAt: now, lastRunStatus: 'error', lastRunError: message } },
    );
    return { ingested: 0, error: message };
  }
}

/**
 * One full cycle across every monitored group: fetch, then classify. Never
 * throws.
 *
 * One database is polled by one process. A second instance - a laptop left
 * running `npm start` alongside the deployed service - would classify the same
 * messages again, pay for it again, race the same cursors and could DM the
 * same person twice. The lease makes the second one stand down quietly rather
 * than making it an error, because running two during a cutover is a normal
 * thing to do.
 */
export async function runPoll() {
  // Long enough that a slow cycle is not overtaken by the next machine along,
  // short enough that a process killed mid-run frees it within one interval.
  const leaseMs = 10 * 60_000;
  if (!(await takePollLease(leaseMs))) return null;

  // The release is in a finally rather than at the end of the cycle: a throw
  // on the way through would otherwise hold the lease until it lapsed, and
  // every other instance would sit out the cycles in between.
  try {
    return await runPollCycle();
  } finally {
    await releasePollLease();
  }
}

async function runPollCycle() {
  const run = {
    startedAt: new Date(),
    finishedAt: null,
    // Which instance ran this. "Who sent that alert" should be answerable from
    // the Runs tab rather than by reading the shape of the message.
    host: WHO,
    groupsPolled: 0,
    groupsSkipped: 0,
    // Where the cycle's time went, so a slow cycle says which step was slow.
    phaseMs: {},
    messagesIngested: 0,
    concernsRaised: 0,
    voiceTranscribed: 0,
    concernsAcknowledged: 0,
    concernsPossiblyResolved: 0,
    concernsEscalated: 0,
    errors: [],
  };

  try {
    const session = await checkSession();
    if (!session.ok) run.errors.push({ scope: 'session', message: 'maytapi session not logged in' });
  } catch (err) {
    run.errors.push({ scope: 'session', message: String(err) });
  }

  const monitored = await groups().find({ monitored: true }).toArray();
  // Most groups are quiet most of the time: fetch only those with activity,
  // so a cycle fits inside its five minutes even when Maytapi is slow.
  const active = await recentlyActiveChatIds();
  for (const group of monitored) {
    if (shouldPoll(group, active)) {
      const { ingested, error } = await pollGroup(group);
      run.groupsPolled += 1;
      run.messagesIngested += ingested;
      if (error) run.errors.push({ groupId: group._id, scope: 'poll', message: error });
    } else {
      run.groupsSkipped += 1;
    }

    // Before the detector, so a voice note reported this cycle is classified in
    // the same cycle rather than the next one.
    try {
      run.voiceTranscribed += await runTranscriptions(group);
    } catch (err) {
      run.errors.push({ groupId: group._id, scope: 'transcribe', message: String(err) });
    }

    // Runs even when this cycle ingested nothing — an earlier cycle may have
    // stored messages the detector has not reached yet.
    try {
      run.concernsRaised += await detectForGroup(group);
    } catch (err) {
      run.errors.push({ groupId: group._id, scope: 'detect', message: String(err) });
    }
  }

  // Acknowledgements before escalations, so a concern acknowledged in this same
  // cycle is not escalated a moment later for being unacknowledged. The
  // resolution check sits between them for the same reason: a thread that says
  // the machine is running again should not produce an escalation DM seconds
  // later.
  let mark = Date.now();
  const lap = (name) => { run.phaseMs[name] = Date.now() - mark; mark = Date.now(); };
  run.phaseMs.groups = mark - run.startedAt.getTime();
  run.concernsAcknowledged = await runAckPoll(active);
  lap('ack');
  run.concernsPossiblyResolved = await runResolutionChecks();
  lap('resolution');
  // First alerts go after the resolution check, so a thread that has just said
  // "running" suppresses its own alert in this same cycle, and before
  // escalations, so nothing is escalated in the cycle it was first alerted.
  run.concernsAlerted = await runFirstAlerts();
  lap('firstAlerts');
  run.concernsEscalated = await runEscalations();
  lap('escalations');

  run.finishedAt = new Date();
  await runs().insertOne(run);
  logger.info(
    {
      host: WHO,
      groups: run.groupsPolled,
      skipped: run.groupsSkipped,
      ingested: run.messagesIngested,
      concerns: run.concernsRaised,
      acknowledged: run.concernsAcknowledged,
      escalated: run.concernsEscalated,
      errors: run.errors.length,
    },
    'poll run finished',
  );
  return run;
}
