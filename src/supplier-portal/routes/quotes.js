/**
 * Quote files uploaded on the review page's Upload tab.
 *
 *   POST /quotes/file        { file, plantScope, supplierGroupId | supplierName, note } (BUYER, APPROVER)
 *   POST /quotes/worksheet   the same, under its old name
 *   POST /quotes/:id/check   read the uploaded file with Claude and match its lines to the master (BUYER, APPROVER)
 *   GET  /quotes/:id/check   where that check stands: CHECKING, CHECKED, FAILED or WAITING
 *
 * Uploading stores the file. Check reads it (services/quote-check.js), in the
 * background; its lines then appear on the Item master tab.
 */

import { Router } from 'express';
import multer from 'multer';
import { requireAuth, requireRole, requireSite } from '../middleware/auth.js';
import { ensureSupplierPortalReady, QuoteDocument, SupplierGroup } from '../db/mongo.js';
import { sha256Of, sameFileUploaded } from '../services/quote-files.js';
import { startCheck, checkStatus } from '../services/quote-check.js';
import { uploadBuffer } from '../../lib/r2-storage.js';

const router = Router();
router.use(requireAuth);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

/**
 * A document type from the file itself.
 *
 * A guess, and a replaceable one — the review screen shows it and a reviewer
 * can change it. It exists so that "upload the file" really is the whole
 * interaction: docType gates nothing except which extraction path runs, and
 * getting it wrong on a PDF costs a dropdown change, not a re-upload.
 */
function docTypeFor({ mimeType, originalFilename }) {
  const text = `${mimeType || ''} ${originalFilename || ''}`;
  if (/spreadsheet|excel|\.xlsx?$|\.csv$/i.test(text)) return 'WORKSHEET';
  if (/\.eml$|\.msg$|message\/rfc822/i.test(text)) return 'EMAIL';
  if (/proforma|\bpi\b/i.test(text)) return 'PROFORMA_INVOICE';
  return 'PRICE_LIST';
}

/**
 * Upload a quote: store it, for Check to read.
 *
 * The file comes through the API rather than going straight to storage on a
 * presigned URL. That costs a hop through this process — 25 MB at CDC's volume
 * is nothing — and buys two things:
 *
 *  - **It works without configuring CORS on the bucket.** A browser PUT to
 *    `*.r2.cloudflarestorage.com` is a cross-origin request and fails with a
 *    bare "Load failed" until the bucket's CORS policy names the frontend
 *    origin. That is a Cloudflare dashboard setting nobody remembers, and its
 *    failure mode tells the user nothing.
 *  - **One request, one answer.** The client uploads and is told at once if
 *    the same file is already in.
 */
async function uploadQuoteFile(req, res, next) {
  try {
    await ensureSupplierPortalReady();
    if (!req.file) return res.status(400).json({ error: 'No file was uploaded.' });
    if (!readableQuoteFile(req.file.originalname)) {
      return res.status(415).json({
        error: `The run cannot read ${req.file.originalname}. Upload a PDF, a photo (JPG, PNG, WEBP), Excel or CSV, Word (.docx) or a text file.`,
      });
    }
    const supplierGroupId = /^[0-9a-f]{24}$/.test(String(req.body.supplierGroupId || '')) ? req.body.supplierGroupId : null;
    if (supplierGroupId && !(await SupplierGroup.exists({ _id: supplierGroupId }))) {
      return res.status(404).json({ error: 'Supplier not found.' });
    }
    const typedName = String(req.body.supplierName || '').replace(/\s+/g, ' ').trim().slice(0, 200);

    const sha256 = sha256Of(req.file.buffer);
    const earlier = await sameFileUploaded(sha256);
    if (earlier) {
      return res.status(409).json({
        error: `This file was already uploaded on ${new Date(earlier.createdAt).toLocaleDateString('en-IN')} as "${earlier.originalFilename}".`,
        existingDocumentId: earlier._id,
      });
    }

    const stored = await uploadBuffer({
      folder: 'supplier-portal/quotes',
      buffer: req.file.buffer,
      contentType: req.file.mimetype,
    });
    const storageKey = stored.key || stored;

    const doc = await QuoteDocument.create({
      supplierGroupId,
      uploaderSupplier: !supplierGroupId && typedName ? { name: typedName } : undefined,
      uploadNote: String(req.body.note || '').trim().slice(0, 1000) || undefined,
      docType: req.body.docType
        || docTypeFor({ mimeType: req.file.mimetype, originalFilename: req.file.originalname }),
      storageKey,
      originalFilename: req.file.originalname,
      mimeType: req.file.mimetype,
      sha256,
      plantScope: req.body.plantScope ? JSON.parse(req.body.plantScope) : [],
      plantScopeBasis: req.body.plantScope ? 'STATED' : 'ASSUMED',
      status: 'UPLOADED',
      uploadedBy: req.sp.actor,
    });

    return res.status(201).json({ documentId: doc._id, message: 'Uploaded. Click Check to read it.' });
  } catch (err) { return next(err); }
}

/** What Check can read (services/quote-check.js). */
export const READABLE_QUOTE_FILES = ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.xlsx', '.xls', '.csv', '.docx', '.txt'];
export const readableQuoteFile = (name) => READABLE_QUOTE_FILES.includes(String(name || '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0]);

const uploadGuards = [requireSite, requireRole('BUYER', 'APPROVER'), upload.single('file')];

router.post('/file', ...uploadGuards, uploadQuoteFile);
// The same handler under its old name. `/worksheet` predates this route
// handling every format, and a deployed frontend may still be calling it.
router.post('/worksheet', ...uploadGuards, uploadQuoteFile);

const objectId = (req, res, next) => (/^[0-9a-f]{24}$/.test(req.params.id) ? next() : res.status(404).json({ error: 'Upload not found.' }));

router.post('/:id/check', objectId, requireRole('BUYER', 'APPROVER'), async (req, res, next) => {
  try { res.status(202).json(await startCheck(req.params.id, req.sp.actor)); } catch (err) { next(err); }
});

router.get('/:id/check', objectId, async (req, res, next) => {
  try { res.json(await checkStatus(req.params.id)); } catch (err) { next(err); }
});

export default router;
