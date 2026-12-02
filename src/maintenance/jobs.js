/**
 * The Maintenance Module's background work, once a minute: reading the
 * maintenance WhatsApp group(s) into tickets, and sending again any report
 * post that did not go out.
 *
 * Runs only where the WhatsApp monitor runs (WHATSAPP_MONITOR_ENABLED=true),
 * because it reads what the monitor stores and uses its Maytapi session. On a
 * laptop without those settings it does nothing.
 */

import cron from 'node-cron';
import { waGroups, waPollCron } from './config.js';
import { pollMaintenanceGroups, ingestFromWhatsappDb } from './services/wa-ingest.js';
import { retryOutbox } from './services/wa-post.js';

let running = false;

export async function runMaintenanceWhatsappTick({ poll = true } = {}) {
	if (running) return null;
	running = true;
	try {
		if (poll) {
			try {
				await pollMaintenanceGroups();
			} catch (err) {
				console.error('[maintenance] WhatsApp fetch failed:', err?.message || err);
			}
		}
		try {
			const r = await retryOutbox();
			if (r.tried) console.log('[maintenance] WhatsApp posts retried:', JSON.stringify(r));
		} catch (err) {
			console.error('[maintenance] WhatsApp post retry failed:', err?.message || err);
		}
		const result = await ingestFromWhatsappDb();
		if (result && (result.opened || result.merged || result.reply || result.errors)) {
			console.log('[maintenance] WhatsApp → tickets:', JSON.stringify(result));
		}
		return result;
	} catch (err) {
		console.error('[maintenance] WhatsApp → tickets failed:', err?.message || err);
		return null;
	} finally {
		running = false;
	}
}

export async function startMaintenanceJobs() {
	const { config: wa } = await import('../whatsapp-monitor/config.js');
	if (!wa.enabled) {
		console.log('[maintenance] WhatsApp tickets off: the WhatsApp monitor is not enabled here.');
		return false;
	}
	if (!waGroups().size) {
		console.log('[maintenance] WhatsApp tickets off: MAINT_WA_GROUPS names no group.');
		return false;
	}
	const expr = waPollCron();
	const poll = expr !== 'off';
	const schedule = poll ? expr : '* * * * *';
	if (!cron.validate(schedule)) {
		console.error(`[maintenance] MAINT_WA_POLL_CRON "${expr}" is not a valid schedule; WhatsApp tickets off.`);
		return false;
	}
	cron.schedule(schedule, () => runMaintenanceWhatsappTick({ poll }), { timezone: wa.tz });
	console.log(`[maintenance] WhatsApp tickets on: ${[...waGroups().values()].join(', ')}; ${poll ? `fetching every tick (${expr})` : 'reading what the monitor fetches'}.`);
	return true;
}
