/**
 * CDC AI Agent configuration and fixed lists.
 *
 * Read env at call time rather than at import, because server.js loads .env
 * after its imports have been evaluated.
 *
 *   MONGODB_URI_AGENT    Mongo connection for the agent. Falls back to MONGODB_URI.
 *   AGENT_DB_NAME        Database name on that connection (default "cdc-agent").
 *   AGENT_SESSION_DAYS   How long a sign-in lasts (default 14).
 *   AGENT_MODEL          The Claude model that answers (default claude-opus-5-6,
 *                        which needs Anthropic's standard 30-day data retention).
 *   AGENT_EFFORT         low | medium | high | xhigh | max (default medium).
 *   AGENT_DAILY_LIMIT    Questions one person may ask in a day (default 50).
 *
 * Tokens are signed with the backend's existing JWT_SECRET; Claude is called
 * with its existing ANTHROPIC_API_KEY.
 */

import { envModel } from '../lib/claude.js';

/** Where data comes from: the two ERP databases. Panchla and Tangra both run on Kolkata's. */
export const PLANTS = {
	KOL: { code: 'KOL', name: 'Kolkata' },
	AHM: { code: 'AHM', name: 'Ahmedabad' },
};
export const PLANT_CODES = Object.keys(PLANTS);

/**
 * Roles (the plan Manu approved on 1 Jan 2027).
 *   allTools     every tool and plant, prices included, whatever the record lists
 *   maxLevel     the most a tool can be set to for this role
 *   anyChange    may use every change a "change" tool has; otherwise only ticked ones
 */
export const ROLES = {
	super: { label: 'Super admin', about: 'Everything, plus users, roles and the log', allTools: true, maxLevel: 'change', anyChange: true },
	admin: { label: 'Admin', about: 'View and make changes in their allowed tools', allTools: false, maxLevel: 'change', anyChange: true },
	user: { label: 'User', about: 'View, plus the specific changes ticked for them', allTools: false, maxLevel: 'change', anyChange: false },
	viewer: { label: 'Viewer', about: 'View only', allTools: false, maxLevel: 'view', anyChange: false },
};
export const ROLE_CODES = Object.keys(ROLES);
export const SUPER_ROLE = 'super';

/** A tool left out of a user's list is "No access". */
export const LEVELS = ['view', 'change'];

/**
 * The tools a person can be given. `id` is stored on users and never changes;
 * groups, names and links are those of the CDC Applications Hub page. A tool
 * with no `url` gets no link from the agent. Stock Issue is not on the hub; Manu gave its link.
 */
export const TOOLS = [
	{ id: 'qc', group: 'QC', name: 'QC Tool', about: 'Quality checks, logging and reports for jobs', url: 'https://cdc-qc-tool.onrender.com' },
	{ id: 'raw-material-qc', group: 'QC', name: 'Raw Material QC Tool', about: 'Quality checks on incoming material', url: 'https://rm-qc-tool.onrender.com' },
	{ id: 'fg-qc', group: 'QC', name: 'FG Transaction QC', about: 'Inspection of finished goods lots, pass or fail', url: 'https://fg-transaction-qc.onrender.com' },

	{ id: 'inventory-summary', group: 'Inventory', name: 'Inventory Summary', about: 'Stock by item group and item', url: 'https://inventory-summary.onrender.com' },
	{ id: 'previous-items', group: 'Inventory', name: 'Previous Items By Client', about: 'What a client\'s earlier jobs used, orders against deliveries', url: 'https://client-wise-paper-consumption.onrender.com' },
	{ id: 'pending-po', group: 'Inventory', name: 'Pending PO Tool', about: 'Purchase order lines not fully received', url: 'https://pendingpov1.onrender.com' },
	{ id: 'grn-creator', group: 'Inventory', name: 'GRN Creator', about: 'GRNs and purchase invoices from supplier invoices', url: 'https://cdc-grn-creator.onrender.com' },
	{ id: 'stock-issue', group: 'Inventory', name: 'Stock Issue Tool', about: 'Paper and other stock issued to jobs', url: 'https://item-issue-tool.onrender.com' },

	{ id: 'create-po', group: 'Purchase', name: 'Purchase Order Tool', about: 'Requisitions from pending indents and new POs', url: 'https://create-po.onrender.com' },
	{ id: 'die-block', group: 'Purchase', name: 'Die & Block Purchase Portal', about: 'Die and block orders, POs and vendor bills', url: 'https://cdc-die-block-portal.onrender.com' },
	{ id: 'supplier-portal', group: 'Purchase', name: 'Supplier Portal', about: 'Supplier rates, quotes and receiving', url: 'https://cdc-supplier-portal.onrender.com' },

	{ id: 'job-compare', group: 'Job Management', name: 'Compare Jobcard', about: 'A job card checked against client details', url: 'https://compare-jobcard.onrender.com' },
	{ id: 'job-completion', group: 'Job Management', name: 'Job Completion System', about: 'Jobs completed and ready to close', url: 'https://closejob.onrender.com' },
	{ id: 'job-update', group: 'Job Management', name: 'Update Job Card', about: 'Changes to job card details', url: 'https://updatejobcolor.onrender.com' },
	{ id: 'job-cards', group: 'Job Management', name: 'Job Card Generator', about: 'Job cards for production', url: 'https://printjobcard.onrender.com' },
	{ id: 'job-image', group: 'Job Management', name: 'Upload Job Cover Image', about: 'Cover images of jobs', url: 'https://upload-cover-image-jobcard.onrender.com' },

	{ id: 'production', group: 'Production', name: 'Production Tool (CDC Web App)', about: 'Production planning and tracking', url: 'https://cdc-site-web.onrender.com' },
	{ id: 'machine-floor', group: 'Production', name: 'Machine Floor Dashboard', about: 'What each machine is running', url: 'https://machine-dashboard-v1.onrender.com' },
	{ id: 'prepress', group: 'Production', name: 'Prepress FMS Tool', about: 'Artwork, approvals and pending prepress work', url: 'https://prepress-fms-tool.onrender.com' },
	{ id: 'schedule', group: 'Production', name: 'Schedule Reorder', about: 'The order of jobs on each machine', url: 'https://machine-scheduler.onrender.com' },
	{ id: 'maintenance', group: 'Production', name: 'Maintenance Tool', about: 'Breakdown tickets, maintenance POs and spare parts', url: 'https://cdc-maintenance.onrender.com' },

	{ id: 'dispatch', group: 'Dispatch', name: 'GRN Web UI', about: 'Delivery notes and dispatch', url: 'https://cdc-grn-portal.onrender.com' },
	{ id: 'shipment-eta', group: 'Dispatch', name: 'Shipment ETA Tool', about: 'Containers and when they arrive', url: 'https://shipmenteta.onrender.com' },
	{ id: 'packing-slip', group: 'Dispatch', name: 'Packing Slip Generator', about: 'Barcoded carton labels', url: 'https://cdc-packing-slip-generator.onrender.com' },

	{ id: 'contractor-po', group: 'Misc', name: 'Contractor PO System', about: 'Contractor purchase orders, work and bills', url: 'https://contractor-po-v1.onrender.com' },
	{ id: 'concern-person', group: 'Misc', name: 'Concerned Person Tool', about: 'Concerned persons linked to client ledgers', url: 'https://concerned-person-tool.onrender.com' },
	{ id: 'voice-notes', group: 'Misc', name: 'Voice Note Tool', about: 'Production voice notes', url: 'https://voicenotetool.onrender.com' },
	{ id: 'whatsapp-intimation', group: 'Misc', name: 'WhatsApp Intimation Tool', about: 'Job and status messages on WhatsApp', url: 'https://send-whatsapp-cdc.onrender.com' },
	{ id: 'pending-dashboard', group: 'Misc', name: 'Pending Dashboard', about: 'Pending PO lines and pending jobs', url: 'https://pending-processes.onrender.com/' },
	{ id: 'whatsapp-monitor', group: 'Misc', name: 'WhatsApp Group Monitor', about: 'Open concerns from the office WhatsApp groups', url: 'https://whatsappsummarizer.onrender.com' },

	{ id: 'cost-estimation', group: 'Cost Calculator', name: 'Cost Estimation Tool', about: 'Cost estimates for production', url: 'https://costcalcutor.onrender.com' },
	{ id: 'bulk-estimation', group: 'Cost Calculator', name: 'Bulk Estimation Tool', about: 'Pricing many items together', url: 'https://cdc-pricing-grid.onrender.com/login' },

	{ id: 'invoice-inventory', group: 'Accounts', name: 'CDC Invoice Wise Inventory', about: 'Purchase invoices with GRN, PO, weight, rate and value', url: 'https://cdc-purchase-grn.onrender.com' },
	{ id: 'profitability', group: 'Accounts', name: 'CDC Job Wise Profitability', about: 'Cost and margin of each job', url: 'https://cdc-job-wise-profitability.onrender.com' },
	{ id: 'purchase-bills', group: 'Accounts', name: 'CDC Bills', about: 'Purchase bills read from photos and filed', url: 'https://cdc-bills.onrender.com' },
];
export const TOOL_IDS = TOOLS.map((t) => t.id);
const TOOL_BY_ID = new Map(TOOLS.map((t) => [t.id, t]));
export const toolById = (id) => TOOL_BY_ID.get(id) || null;

/** One sign-in opens many tools, so the PIN is six digits, and wrong tries lock it. */
export const PIN_LENGTH = 6;
export const PIN_MAX_TRIES = 5;
export const PIN_LOCK_MINUTES = 15;

/** Longest single question. */
export const MAX_QUESTION_CHARS = 4000;
/** Times the agent may go back to its tools for one question. */
export const MAX_STEPS = 12;
export const MAX_OUTPUT_TOKENS = 16000;
/** A chat this long gets slow and costly with every question: a new one is asked for. */
export const MAX_CONTEXT_TOKENS = 150000;

export function mongoUri() {
	return process.env.MONGODB_URI_AGENT || process.env.MONGODB_URI || '';
}

export function dbName() {
	return (process.env.AGENT_DB_NAME || 'cdc-agent').trim();
}

export function sessionDays() {
	const d = Number(process.env.AGENT_SESSION_DAYS);
	return Number.isFinite(d) && d > 0 ? d : 14;
}

export function agentModel() {
	return envModel('AGENT_MODEL', 'claude-opus-5-6');
}

export function agentEffort() {
	const e = String(process.env.AGENT_EFFORT || '').trim().toLowerCase();
	return ['low', 'medium', 'high', 'xhigh', 'max'].includes(e) ? e : 'medium';
}

export function dailyLimit() {
	const n = Number(process.env.AGENT_DAILY_LIMIT);
	return Number.isInteger(n) && n > 0 ? n : 50;
}
