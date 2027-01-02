import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import mongoose from 'mongoose';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import routes from './routes.js';
import pendingRoutes from './routes-pending.js';
import pendingUpdateRoutes from './routes-pending-update.js';
import prepressPendingRoutes from './routes-prepress-pending.js';
import jobCardRoutes from './routes-job-card.js';
import jobCardCompareRoutes from './routes-job-card-compare.js';
import poProductMatchRoutes from './routes-po-product-match.js';
import googleSheetRoutes from './routes-google-sheet.js';
import scheduleRoutes from './routes-schedule.js';
import rawQcRoutes from './routes-raw-qc.js';
import shipmentEtaRoutes from './routes-shipment-eta.js';
import concernPersonRoutes from './routes-concern-person.js';
import { startWhatsappMonitor, whatsappMonitorHealth } from './whatsapp-monitor/index.js';
import { close as closeWhatsappMonitor } from './whatsapp-monitor/db.js';
import whatsappMonitorRoutes from './routes-whatsapp-monitor.js';
import previousItemsByClientRoutes from './routes-previous-items-by-client.js';
import jobProductImageRoutes from './routes-job-product-image.js';
import jobWiseProfitabilityRoutes from './routes-job-wise-profitability.js';
import fgQcRoutes from './routes-fg-qc.js';
import pendingDashboardRoutes from './routes-pending-dashboard.js';
import packingSlipRoutes from './routes-packing-slip.js';
import purchaseBillsRoutes from './routes-purchase-bills.js';
import cdcBillsAuthRoutes from './routes-cdc-bills-auth.js';
import supplierPortalRoutes from './supplier-portal/routes/index.js';
import issueToolRoutes from './issue-tool/routes.js';
import plateIssueRoutes from './plate-issue/routes.js';
import maintenanceRoutes from './maintenance/routes.js';
import { closeMaintenance } from './maintenance/db.js';
import { startMaintenanceJobs } from './maintenance/jobs.js';
import { appUrl as maintenanceAppUrl, ASSET_ID_PATTERN as MAINT_ASSET_ID } from './maintenance/config.js';
import dieBlockRoutes from './die-block/routes.js';
import { ready as dieBlockReady, closeDieBlock } from './die-block/db.js';
import expenseRoutes from './expenses/routes.js';
import { closeExpenses } from './expenses/db.js';
import agentRoutes from './agent/routes.js';
import { closeAgent } from './agent/db.js';
import { corsOrigins as issueToolCorsOrigins } from './issue-tool/config.js';
import { scheduleJobs as scheduleSupplierPortalJobs } from './supplier-portal/jobs/index.js';
import { closeSupplierPortal } from './supplier-portal/db/mongo.js';
import { closeWritePools as closeSupplierPortalWritePools } from './supplier-portal/db/mssql.js';
import { closeAllPools } from './db.js';
import { closeVoiceNotesConnection } from './db-voice-notes.js';
import { closePurchaseBillsMongo } from './db-purchase-bills.js';

// Create require function for CommonJS modules
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

dotenv.config({ path: join(__dirname, '..', '.env') });

const app = express();
const port = process.env.PORT || 3001;

// Enable CORS for all routes, including file:// (Origin: null) and
// Chrome Private Network Access preflights to localhost.
app.use((req, res, next) => {
	res.setHeader('Access-Control-Allow-Private-Network', 'true');
	next();
});

// Set CORS_ORIGINS to a comma-separated list to restrict which sites' pages may
// call this API from a browser, e.g.
//
//   CORS_ORIGINS=https://whatsappsummarizer.onrender.com,http://localhost:3000
//
// Left UNSET, every origin is reflected back, which is what this has always
// done. That is the default on purpose: this server also carries the CDC Bills
// routes, and quietly cutting off a caller nobody remembered would be a worse
// failure than a permissive header. Turn it on deliberately, once the list of
// callers is known.
//
// It only governs what a BROWSER will allow one page to do to another; it is
// not authentication, and anything holding a token can still call the API
// directly.
const allowedOrigins = (process.env.CORS_ORIGINS ?? '')
	.split(',')
	.map((o) => o.trim())
	.filter(Boolean);
// The Stock Issue Tool frontend is added to the list only when the list is in
// force; appending it to an empty list would switch the restriction on.
if (allowedOrigins.length > 0) {
	allowedOrigins.push(...issueToolCorsOrigins());
}

app.use(cors({
	origin: (origin, callback) => {
		if (!origin || origin === 'null') {
			return callback(null, '*');
		}
		if (allowedOrigins.length === 0) {
			return callback(null, origin);
		}
		return callback(null, allowedOrigins.includes(origin) ? origin : false);
	},
	credentials: true
}));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
// Simple console request logger for visibility
app.use((req, res, next) => {
	const start = Date.now();
	console.log(`[REQ] ${req.method} ${req.originalUrl}`);
	res.on('finish', () => {
		const ms = Date.now() - start;
		console.log(`[RES] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${ms}ms)`);
	});
	next();
});
// MongoDB Connection
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/contractor-po-system';

mongoose.connect(MONGODB_URI)
	.then(async () => {
		console.log('✅ Connected to MongoDB');
		// Drop the stale 'label_1' unique index from AdhocWorkOrders if it still exists
		// (leftover from when the unique field was called 'label' before being renamed to 'adhocId')
		try {
			const col = mongoose.connection.collection('AdhocWorkOrders');
			const indexes = await col.indexes();
			const stale = indexes.find(idx => idx.name === 'label_1');
			if (stale) {
				await col.dropIndex('label_1');
				console.log('✅ Dropped stale label_1 index from AdhocWorkOrders');
			}
		} catch (idxErr) {
			console.warn('⚠️  Could not clean up AdhocWorkOrders indexes:', idxErr.message);
		}
	})
	.catch((error) => {
		console.error('❌ MongoDB connection error:', error);
		// Don't exit, let it retry - MongoDB features will retry when needed
	});

app.use('/api', routes);
app.use('/api', pendingRoutes);
app.use('/api', pendingUpdateRoutes);
app.use('/api', prepressPendingRoutes);
app.use('/api', jobCardRoutes);
app.use('/api', jobCardCompareRoutes);
app.use('/api', poProductMatchRoutes);
app.use('/api', googleSheetRoutes);
app.use('/api', scheduleRoutes);
app.use('/api', rawQcRoutes);
app.use('/api', shipmentEtaRoutes);
app.use('/api', concernPersonRoutes);
app.use('/api', previousItemsByClientRoutes);
app.use('/api', jobProductImageRoutes);
app.use('/api', jobWiseProfitabilityRoutes);
app.use('/api', fgQcRoutes);
app.use('/api', pendingDashboardRoutes);

const fgQcDir = join(__dirname, '..', '..', 'FG Transaction QC');
app.use('/fg-qc', express.static(fgQcDir));

const pendingDashboardDir = join(__dirname, '..', '..', 'Pending Dashboard');
app.use('/pending-dashboard', express.static(pendingDashboardDir));

// Packing Slip Barcode - carton labels (replaces the VB6 generator). Writes are
// a dry run until PACKING_SLIP_ALLOW_WRITES=true.
app.use('/api/packing-slip', packingSlipRoutes);
const packingSlipDir = join(__dirname, '..', '..', 'Packing Slip Barcode');
app.use('/packing-slip', express.static(packingSlipDir));

// GRN Creator - supplier invoice to a GRN + purchase invoice. Static only; it
// drives the supplier portal's own /receiving endpoints and holds no logic of
// its own, so the checks and the write gate stay server-side.
const grnCreatorDir = join(__dirname, '..', '..', 'GRN Creator');
app.use('/grn-creator', express.static(grnCreatorDir));

// CDC Bills Digitization Platform
app.use('/api/cdc-bills/auth', cdcBillsAuthRoutes);
app.use('/api/purchase-bills', purchaseBillsRoutes);

// CDC Supplier Portal — rate capture, matching, comparison, PO check, receiving.
// Self-contained under its own prefix, with its own Mongo connection
// (MONGODB_URI_SupplierPortal) and its own site-scoped MSSQL access.
app.use('/api/supplier-portal', supplierPortalRoutes);
// Reviewing the scheduled run's mapping proposals. Static; it calls /proposals.
app.use('/supplier-portal/review', express.static(join(__dirname, 'supplier-portal', 'review')));
app.use('/api/whatsapp-monitor', whatsappMonitorRoutes);

// CDC Stock Issue Tool — issues paper and other stock to jobs (-19 vouchers).
// Self-contained under its own prefix; signs in with username + database like
// the production entry tool. Every post is a dry run until
// ISSUE_TOOL_ALLOW_WRITES=true.
app.use('/api/issue-tool', issueToolRoutes);

// CDC Plate Issue Tool — plates issued against a job card, with a reason for
// extras. PLATE_ISSUE_ALLOW_WRITES=true switches it on and takes plates out of
// the Stock Issue Tool in the same moment; until then it only dry-runs.
app.use('/api/plate-issue', plateIssueRoutes);

// CDC Maintenance Module — machine register and tickets.
// Own Mongo database (MAINT_DB_NAME), own mobile + PIN users. /m/:assetId is
// what a machine's printed QR label opens; it forwards to the module's screens
// so the screens can move without reprinting labels.
app.use('/api/maintenance', maintenanceRoutes);
app.get('/m/:assetId', (req, res) => {
	const id = String(req.params.assetId || '').toUpperCase();
	if (!MAINT_ASSET_ID.test(id)) return res.status(404).send('Unknown machine');
	res.redirect(302, `${maintenanceAppUrl()}/?m=${encodeURIComponent(id)}`);
});

// Die and Block Purchase Portal: die / emboss / foil block orders, POs and vendor bills.
// Own Mongo database (MONGODB_URI_dieBlock, DIE_BLOCK_DB_NAME), own email + password
// users. Its screens are the "Die Block Portal" folder of CDC Site.
app.use('/api/die-block', dieBlockRoutes);

// Expense Tracker: daily expenses against monthly / yearly budgets per category.
// Own Mongo database (MONGODB_URI_EXPENSES or MONGODB_URI, EXPENSE_DB_NAME); sign-in
// by mobile number, each number its own tracker. Screens: repo eacdc/expense-tracker.
app.use('/api/expenses', expenseRoutes);

// CDC AI Agent: chat over the other tools, with its own users, roles and activity log.
// Own Mongo database (MONGODB_URI_AGENT or MONGODB_URI, AGENT_DB_NAME), mobile + PIN
// sign-in. Screens: the "CDC Agent" folder of CDC Site.
app.use('/api/agent', agentRoutes);

// Contractor PO System routes (loaded as CommonJS via createRequire)
// Keep Contractor PO under a dedicated prefix to avoid collisions with shared /api routes.
app.use('/api/contractor-po/auth',        require('./contractor-po/routes/auth.js'));
app.use('/api/contractor-po/jobs',        require('./contractor-po/routes/jobs.js'));
app.use('/api/contractor-po/operations',  require('./contractor-po/routes/operations.js'));
app.use('/api/contractor-po/work',        require('./contractor-po/routes/work.js'));
app.use('/api/contractor-po/contractors', require('./contractor-po/routes/contractors.js'));
app.use('/api/contractor-po/bills',       require('./contractor-po/routes/bills.js'));
app.use('/api/contractor-po/series',      require('./contractor-po/routes/series.js'));

// Legacy mounts retained for backward compatibility.
app.use('/api/auth',        require('./contractor-po/routes/auth.js'));
app.use('/api/jobs',        require('./contractor-po/routes/jobs.js'));
app.use('/api/operations',  require('./contractor-po/routes/operations.js'));
app.use('/api/work',        require('./contractor-po/routes/work.js'));
app.use('/api/contractors', require('./contractor-po/routes/contractors.js'));
app.use('/api/bills',       require('./contractor-po/routes/bills.js'));
app.use('/api/series',      require('./contractor-po/routes/series.js'));

app.get('/health', async (req, res) => {
	res.json({ status: 'ok', whatsappMonitor: await whatsappMonitorHealth() });
});

const server = app.listen(port, () => {
	console.log(`Server running on port ${port}`);
	// The delivery-date snapshot cannot be reconstructed after the fact — the
	// ERP edits ExpectedDeliveryDate in place — so it starts with the server.
	scheduleSupplierPortalJobs();
	// No-op unless WHATSAPP_MONITOR_ENABLED=true. Never throws — the monitor
	// must not be able to stop the backend from booting.
	startWhatsappMonitor().catch((err) => {
		console.error('WhatsApp monitor failed to start:', err);
	});
	// Maintenance tickets from the WhatsApp group; only where the monitor runs.
	startMaintenanceJobs().catch((err) => {
		console.error('Maintenance WhatsApp tickets failed to start:', err);
	});
	// Connect the Die and Block Portal early (indexes, first admin). Never throws.
	dieBlockReady().catch((err) => {
		console.error('Die and Block Portal database not ready:', err.message);
	});
});

// Graceful shutdown
process.on('SIGINT', async () => {
	console.log('Received SIGINT, shutting down gracefully...');
	await closeAllPools();
	await closeVoiceNotesConnection();
	await closeWhatsappMonitor().catch(() => {});
	await closePurchaseBillsMongo();
	await closeSupplierPortalWritePools();
	await closeSupplierPortal();
	await closeDieBlock();
	await closeExpenses();
	await closeAgent();
	await mongoose.connection.close();
	server.close(() => {
		console.log('Server closed');
		process.exit(0);
	});
});

process.on('SIGTERM', async () => {
	console.log('Received SIGTERM, shutting down gracefully...');
	await closeAllPools();
	await closeVoiceNotesConnection();
	await closePurchaseBillsMongo();
	await closeSupplierPortalWritePools();
	await closeSupplierPortal();
	await closeDieBlock();
	await closeExpenses();
	await closeAgent();
	await mongoose.connection.close();
	server.close(() => {
		console.log('Server closed');
		process.exit(0);
	});
});

process.on('unhandledRejection', (reason) => {
	console.error('Unhandled promise rejection:', reason);
});

process.on('uncaughtException', (error) => {
	console.error('Uncaught exception:', error);
});


