/**
 * The Maintenance Module's background work: once a minute, send again any
 * WhatsApp message (new ticket, closed ticket, assignment) that did not go
 * out the first time. The module does not read WhatsApp.
 *
 * Runs only where messages can be sent: Maytapi set up and MAINT_WA_SEND not
 * "off". On a laptop without those settings it does nothing.
 */

import cron from 'node-cron';
import { canSend, retryOutbox } from './services/wa-post.js';

let running = false;

export async function runMaintenanceWhatsappTick() {
	if (running) return null;
	running = true;
	try {
		const r = await retryOutbox();
		if (r.tried) console.log('[maintenance] WhatsApp messages retried:', JSON.stringify(r));
		return r;
	} catch (err) {
		console.error('[maintenance] WhatsApp retry failed:', err?.message || err);
		return null;
	} finally {
		running = false;
	}
}

export async function startMaintenanceJobs() {
	if (!await canSend()) {
		console.log('[maintenance] WhatsApp messages off: Maytapi not set up here, or MAINT_WA_SEND=off.');
		return false;
	}
	cron.schedule('* * * * *', () => runMaintenanceWhatsappTick(), { timezone: 'Asia/Kolkata' });
	console.log('[maintenance] WhatsApp messages on: retrying unsent ones every minute.');
	return true;
}
