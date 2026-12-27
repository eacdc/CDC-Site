/**
 * Supplier delivery dates read from WhatsApp groups (services/delivery-dates).
 *
 *   sp_waGroups       a supplier's WhatsApp group and the ERP suppliers it is for
 *   sp_waMessages     each group message once, and whether it has been read
 *   sp_dateReadings   a delivery date found in a message: saved by itself, or
 *                     waiting for a buyer to confirm, correct or reject it
 *   sp_promisedDates  what a supplier promised, item by item. Only ever added
 *                     to: the newest row is the promise, the rest its history.
 *                     The ERP's own expected date is never changed.
 *   sp_waOutbox       PO PDFs and notices for a group, written before sending
 */

import mongoose from 'mongoose';
import { SITES } from '../config/constants.js';

const { Schema } = mongoose;
const actor = { email: String, name: String };

export const waGroupSchema = new Schema({
  _id: String, // the WhatsApp group id, "...@g.us"
  name: String,
  // The same supplier has its own ledger in each plant.
  ledgers: [{ _id: false, site: { type: String, enum: SITES }, ledgerId: Number, name: String }],
  reading: { type: Boolean, default: false },
  sendPdf: { type: Boolean, default: false },
  // Everyone seen writing in the group. A date is trusted only from a SUPPLIER.
  people: [{ _id: false, id: String, name: String, role: { type: String, enum: ['SUPPLIER', 'CDC', null], default: null } }],
  joinedAt: Date, // nothing older is read
  lastTs: Date,
  lastRunAt: Date,
  lastError: String,
  updatedBy: actor,
}, { collection: 'sp_waGroups', timestamps: true });
waGroupSchema.index({ 'ledgers.site': 1, 'ledgers.ledgerId': 1 });

export const waMessageSchema = new Schema({
  msgId: { type: String, required: true, unique: true },
  groupId: { type: String, required: true },
  senderId: String,
  senderName: String,
  fromMe: Boolean,
  ts: { type: Date, required: true },
  type: String,
  text: String,
  quotedMsgId: String,
  status: { type: String, enum: ['NEW', 'READ', 'FAILED'], default: 'NEW' },
  tries: { type: Number, default: 0 },
  lastError: String,
}, { collection: 'sp_waMessages', timestamps: true });
waMessageSchema.index({ groupId: 1, ts: -1 });
waMessageSchema.index({ status: 1, groupId: 1 });

export const dateReadingSchema = new Schema({
  // One message can date several POs; the same one is never recorded twice.
  key: { type: String, required: true, unique: true },
  groupId: String,
  groupName: String,
  msgId: String,
  senderName: String,
  sentAt: Date,
  text: String,
  quotedText: String,
  date: String, // yyyy-mm-dd; null when only a person can tell
  po: { site: String, transactionId: Number, voucherNo: String, itemIds: [Number] },
  candidates: [{ _id: false, site: String, transactionId: Number, voucherNo: String }],
  reasons: [String], // why a person must look; empty = every check passed
  status: { type: String, enum: ['TO_CONFIRM', 'SAVED', 'CONFIRMED', 'REJECTED'], required: true },
  // How the buyer's answer differed, to judge when automatic saving is safe.
  corrected: Boolean,
  decidedAt: Date,
  decidedBy: actor,
}, { collection: 'sp_dateReadings', timestamps: true });
dateReadingSchema.index({ status: 1, sentAt: -1 });

export const promisedDateSchema = new Schema({
  site: { type: String, enum: SITES, required: true },
  transactionId: { type: Number, required: true },
  voucherNo: String,
  itemId: { type: Number, required: true },
  date: { type: String, required: true }, // yyyy-mm-dd
  // AUTO: read and passed every check. CONFIRMED: read, then confirmed by a
  // buyer. TYPED: entered by a buyer, after a call for instance.
  source: { type: String, enum: ['AUTO', 'CONFIRMED', 'TYPED'], required: true },
  readingId: String,
  text: String,
  saidAt: Date, // when the supplier said it
  by: actor,
}, { collection: 'sp_promisedDates', timestamps: { createdAt: true, updatedAt: false } });
promisedDateSchema.index({ site: 1, transactionId: 1, itemId: 1, saidAt: -1 });

export const waOutboxSchema = new Schema({
  groupId: { type: String, required: true },
  kind: { type: String, enum: ['PO', 'REVISED', 'CANCELLED'], required: true },
  site: String,
  transactionId: Number,
  voucherNo: String,
  reason: String,
  // UNSURE: WhatsApp did not answer in time, so it may have gone. Not retried
  // by itself: a supplier must not get the same PO twice.
  status: { type: String, enum: ['QUEUED', 'SENDING', 'SENT', 'FAILED', 'UNSURE', 'SWITCHED_OFF', 'DROPPED'], default: 'QUEUED' },
  tries: { type: Number, default: 0 },
  nextTryAt: Date,
  startedAt: Date,
  sentAt: Date,
  msgId: String,
  lastError: String,
  by: actor,
}, { collection: 'sp_waOutbox', timestamps: true });
waOutboxSchema.index({ status: 1, nextTryAt: 1 });
waOutboxSchema.index({ site: 1, transactionId: 1, createdAt: -1 });

export const DELIVERY_SCHEMAS = {
  SpWaGroup: waGroupSchema,
  SpWaMessage: waMessageSchema,
  SpDateReading: dateReadingSchema,
  SpPromisedDate: promisedDateSchema,
  SpWaOutbox: waOutboxSchema,
};
