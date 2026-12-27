/**
 * Supplier Portal MongoDB connection.
 *
 * Its own connection and its own URI (`MONGODB_URI_SupplierPortal`), following
 * the pattern the CDC Bills module already uses. Keeping it separate means the
 * portal can be pointed at a different cluster, backed up on its own schedule,
 * and — most usefully during the first mapping pass — restored without
 * touching anything else.
 *
 * Models are exported as live bindings, populated once `ensureSupplierPortalReady()`
 * resolves. Importing a model before that gives you `null`, which is why every
 * route awaits the ready call first.
 */

import mongoose from 'mongoose';
import { SCHEMAS as BASE_SCHEMAS } from '../models/schemas.js';
import {
  autoQuoteSchema, mappingProposalSchema, supplierCorrectionSchema, quoteRemovalSchema, lockModel, applyCorrections,
} from '../models/proposals.js';
import { poOrderSchema } from '../models/po-orders.js';
import { DELIVERY_SCHEMAS } from '../models/delivery-dates.js';
import { masterCategorySchema, masterProductSchema, masterRateSchema } from '../models/item-master.js';

/** Append-only: insert, and a reviewer's decision, and nothing else (models/proposals.js). */
const APPEND_ONLY = {
  SpAutoQuote: autoQuoteSchema, SpMappingProposal: mappingProposalSchema, SpSupplierCorrection: supplierCorrectionSchema, SpQuoteRemoval: quoteRemovalSchema,
  SpMasterCategory: masterCategorySchema, SpMasterProduct: masterProductSchema, SpMasterRate: masterRateSchema,
};
const SCHEMAS = { ...BASE_SCHEMAS, ...APPEND_ONLY, SpPoOrder: poOrderSchema, ...DELIVERY_SCHEMAS };

let connection = null;
let connecting = null;

/** Live bindings — null until `ensureSupplierPortalReady()` has resolved. */
export let SupplierGroup = null;
export let QuoteDocument = null;
export let DocumentSet = null;
export let AuditLog = null;
export let User = null;
export let Session = null;
export let DeliveryDateSnapshot = null;
export let AutoQuote = null;
export let MappingProposal = null;
export let SupplierCorrection = null;
export let QuoteRemoval = null;
export let PoOrder = null;
export let MasterCategory = null;
export let MasterProduct = null;
export let MasterRate = null;
export let WaGroup = null;
export let WaMessage = null;
export let DateReading = null;
export let PromisedDate = null;
export let WaOutbox = null;

const BINDINGS = [
  'SpSupplierGroup', 'SpQuoteDocument', 'SpDocumentSet', 'SpAuditLog', 'SpUser',
  'SpSession', 'SpDeliveryDateSnapshot', 'SpAutoQuote', 'SpMappingProposal', 'SpSupplierCorrection',
  'SpPoOrder', 'SpMasterCategory', 'SpMasterProduct', 'SpMasterRate', 'SpQuoteRemoval',
  'SpWaGroup', 'SpWaMessage', 'SpDateReading', 'SpPromisedDate', 'SpWaOutbox',
];

function assign(models) {
  ({
    SpSupplierGroup: SupplierGroup,
    SpQuoteDocument: QuoteDocument,
    SpDocumentSet: DocumentSet,
    SpAuditLog: AuditLog,
    SpUser: User,
    SpSession: Session,
    SpDeliveryDateSnapshot: DeliveryDateSnapshot,
    SpAutoQuote: AutoQuote,
    SpMappingProposal: MappingProposal,
    SpSupplierCorrection: SupplierCorrection,
    SpPoOrder: PoOrder,
    SpMasterCategory: MasterCategory,
    SpMasterProduct: MasterProduct,
    SpMasterRate: MasterRate,
    SpQuoteRemoval: QuoteRemoval,
    SpWaGroup: WaGroup,
    SpWaMessage: WaMessage,
    SpDateReading: DateReading,
    SpPromisedDate: PromisedDate,
    SpWaOutbox: WaOutbox,
  } = models);
}

function clear() {
  assign(Object.fromEntries(BINDINGS.map((n) => [n, null])));
}

/**
 * Connect once and register every model on that connection.
 *
 * @throws {Error} if the URI is missing or the connection fails
 */
export async function ensureSupplierPortalReady() {
  if (SupplierGroup) return;

  const uri = process.env.MONGODB_URI_SupplierPortal;
  if (!uri || !String(uri).trim()) {
    throw new Error(
      'MONGODB_URI_SupplierPortal is not set. Add it to backend/.env for the Supplier Portal.',
    );
  }

  if (!connecting) {
    connecting = (async () => {
      const conn = mongoose.createConnection(uri.trim(), { autoIndex: false });
      const models = {};
      for (const [name, schema] of Object.entries(SCHEMAS)) {
        models[name] = conn.model(name, schema);
        if (APPEND_ONLY[name]) lockModel(models[name]);
      }
      await conn.asPromise();
      connection = conn;
      assign(models);
      console.log('✅ Supplier Portal MongoDB connected (MONGODB_URI_SupplierPortal)');

      // Indexes are built explicitly rather than on model registration so a
      // slow build is visible in the logs instead of racing the first request.
      await Promise.all(Object.values(models).map((m) => m.ensureIndexes()));
    })();
  }

  try {
    await connecting;
  } catch (err) {
    connecting = null;
    connection = null;
    clear();
    throw err;
  }
}

/**
 * Quotes or their lines with the supplier an approver corrected to, where one
 * did (models/proposals.js). A quote is found by its own _id, a line by its
 * autoQuoteId: pass `{ quoteIdOf: (q) => q._id }` for quotes.
 */
export async function withSuppliers(records = [], { quoteIdOf = (r) => r.autoQuoteId } = {}) {
  if (!records.length) return records;
  const ids = [...new Set(records.map((r) => String(quoteIdOf(r))))];
  const corrections = await SupplierCorrection.find({ autoQuoteId: { $in: ids } }).lean();
  return applyCorrections(records, corrections, { quoteIdOf });
}

/** The raw connection, for transactions and health checks. */
export function supplierPortalConnection() {
  return connection;
}

export async function closeSupplierPortal() {
  if (!connection) return;
  const conn = connection;
  connection = null;
  connecting = null;
  clear();
  await conn.close();
}
