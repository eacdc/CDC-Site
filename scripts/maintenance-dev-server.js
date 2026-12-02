/**
 * Local-only server for the Maintenance Module: just its API and the QR
 * redirect, without the rest of the backend's jobs and monitors. For working
 * on the module's screens.
 *
 *   MAINT_DB_NAME=cdc-maintenance-dev PORT=3091 node scripts/maintenance-dev-server.js
 */
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '..', '.env') });
if (!process.env.MAINT_DB_NAME) process.env.MAINT_DB_NAME = 'cdc-maintenance-dev';
// A copy of the data must not message real people: WhatsApp stays off unless asked for.
if (!process.env.MAINT_WA_SEND) process.env.MAINT_WA_SEND = 'off';

const { default: routes } = await import('../src/maintenance/routes.js');
const { appUrl } = await import('../src/maintenance/config.js');

const app = express();
app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use('/api/maintenance', routes);
app.get('/m/:assetId', (req, res) => res.redirect(302, `${appUrl()}/?m=${encodeURIComponent(String(req.params.assetId).toUpperCase())}`));
const port = Number(process.env.PORT) || 3091;
app.listen(port, () => console.log(`Maintenance dev API on http://localhost:${port}/api/maintenance (db ${process.env.MAINT_DB_NAME})`));
