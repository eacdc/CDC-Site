/**
 * Supplier Portal Mongo schemas (Part 3 of the build spec).
 *
 * Mongo holds only what the ERP does not have: suppliers, uploaded quote
 * files, receiving document sets, users, sessions, audit and delivery-date
 * snapshots. The item master and the run's readings have their own files
 * (models/item-master.js, models/proposals.js).
 * Item masters, ledgers, stock and PO status are read live from MSSQL on every
 * request and are never cached here.
 *
 * The rule that shapes almost every schema below: **no bare ERP id is ever
 * stored**. ItemID 3845 in Kolkata is a different item from ItemID 3845 in
 * Ahmedabad, so every reference carries its site.
 *
 * Schemas are exported rather than models — they are registered against the
 * Supplier Portal's own connection in `db/mongo.js`.
 */

import mongoose from 'mongoose';
import { SITES } from '../config/constants.js';

const { Schema } = mongoose;

/** `{site, ledgerId}` — ledgers are per-database too. */
const ledgerRefSchema = new Schema({
  site: { type: String, enum: SITES, required: true },
  ledgerId: { type: Number, required: true },
}, { _id: false });

/** A stored validation result. Shape matches config/validations.js `check()`. */
const checkSchema = new Schema({
  code: { type: String, required: true },
  severity: { type: String, enum: ['BLOCK', 'WARN', 'INFO'], required: true },
  scope: String,
  passed: { type: Boolean, required: true },
  message: String,
  actualValue: Schema.Types.Mixed,
  expectedValue: Schema.Types.Mixed,
  lineNo: Number,
  /**
   * Set when a WARN was accepted. A BLOCK carries one only on a GRN, where a
   * person ignored it with a reason (services/check-overrides.js).
   * overriddenBy is the account key; overriddenByName the name people know.
   */
  overrideReason: String,
  overriddenBy: String,
  overriddenByName: String,
  overriddenAt: Date,
}, { _id: false });

// ── 10.1 supplierGroups ─────────────────────────────────────────────────────

/**
 * One supplier — normally one ERP ledger, created automatically by Sync.
 *
 * Suppliers are independent by default. Two ledgers that turn out to be the
 * same firm (a rename, a branch, the same firm's ledger in the other plant's
 * database) are joined with `mergeGroups` when somebody notices, which is a
 * pointer change only because a supplier is its own record rather than a bare
 * LedgerID. `aliases` and `gstins` are what let a later quote printing the old
 * name or number still identify.
 */
export const supplierGroupSchema = new Schema({
  name: { type: String, required: true, unique: true, trim: true },
  ledgerRefs: { type: [ledgerRefSchema], default: [] },
  aliases: { type: [String], default: [] },
  /**
   * Every GSTIN this supplier has traded under, harvested from their ledgers.
   *
   * A name on a letterhead is a guess; a GSTIN is an identifier. When an
   * uploaded quote carries one, it settles which supplier sent it outright and
   * skips the fuzzy name match entirely — which matters most for the case name
   * matching handles worst: a branch quoting under a slightly different
   * trading style.
   */
  gstins: { type: [String], default: [] },
  /**
   * CDC Printers (Ahmedabad) appears as a supplier ledger on lamination film.
   * That is an inter-unit transfer, not a purchase — excluded from all
   * benchmarking.
   */
  isInternal: { type: Boolean, default: false },
  /** Overrides TOLERANCES.defaultValidityDays for this supplier. */
  defaultValidityDays: Number,
  /** Item groups this supplier has historically supplied. Drives Tier 0. */
  historicalItemGroupIds: { type: [Number], default: [] },
  contactEmail: String,
  notes: String,
}, { collection: 'sp_supplierGroups', timestamps: true });

supplierGroupSchema.index({ 'ledgerRefs.site': 1, 'ledgerRefs.ledgerId': 1 });
supplierGroupSchema.index({ aliases: 1 });
supplierGroupSchema.index({ gstins: 1 });

// ── 10.2 quoteDocuments ─────────────────────────────────────────────────────

/** One per uploaded file. Immutable once processed. */
export const quoteDocumentSchema = new Schema({
  /**
   * Null until the supplier is settled.
   *
   * A quote arrives as a file, and everything about it — who sent it, which
   * plant it prices, when it takes effect — is printed on the page. Requiring
   * the uploader to answer first made them the extractor, and a human picking
   * from a list of eighty supplier names picks wrong occasionally, which files
   * one supplier's rates under another's name. So the field starts empty, gets
   * a proposal from `identification`, and is written when someone confirms.
   */
  supplierGroupId: {
    type: Schema.Types.ObjectId, ref: 'SpSupplierGroup', default: null, index: true,
  },
  /** Nullable — a trader's quote may not correspond to a ledger at all. */
  ledgerRef: ledgerRefSchema,

  docType: {
    type: String,
    enum: ['PRICE_LIST', 'EMAIL', 'PROFORMA_INVOICE', 'HANDWRITTEN_NOTE', 'WORKSHEET'],
    default: 'PRICE_LIST',
  },

  /**
   * The unit for rows that print none, set by a reviewer for the whole
   * document.
   *
   * Some price lists never state a unit: a board quote heads its column
   * "RATE FOR 90 DAYS" and leaves the reader to know that board is sold by the
   * tonne. Every row then fails to normalise, and the screen asks the same
   * question once per row — nine identical blocking errors for one missing
   * fact. One answer here settles all of them.
   *
   * Never overrides a unit printed on a row; see `normaliseLine`.
   */
  defaultUom: { type: String, default: null },
  /** What the rate column was headed, when it named no unit. */
  rateBasisNote: { type: String, default: null },
  /** SOFT = "subject to change without notice". Never blocks a PO check. */
  quoteStrength: { type: String, enum: ['FIRM', 'SOFT'], default: 'FIRM' },

  storageKey: String,          // R2 object key
  cloudinaryUrl: String,       // legacy/alternate storage
  pageKeys: { type: [String], default: [] },
  originalFilename: String,
  mimeType: String,
  sha256: { type: String, index: true },
  perceptualHashes: { type: [String], default: [] },

  effectiveFrom: Date,
  effectiveTo: Date,
  validityBasis: { type: String, enum: ['STATED', 'DEFAULTED', 'NONE_GIVEN'], default: 'NONE_GIVEN' },

  /**
   * What the quote is buying, read off the document.
   *
   * Decides which fields on a line carry the identity: a board is mill, grade
   * and a GSM band; an ink is colour and pack size. Without it every line is a
   * product name, and a specification flattened into a name — "NR MAXIMA SS
   * (REEL) - 84B" — cannot be searched or compared.
   */
  materialClass: {
    type: String,
    /*
      TWO KINDS OF VALUE LIVE HERE, and the difference is worth knowing.

      The first eight are what the CLASSIFIER guesses from a quick look at the
      document. INK_COATING is different: no classifier ever produces it. It is
      what the ink reader WRITES BACK once a document has been read properly,
      the same way PAPER_BOARD doubles as both a guess and a verdict.

      It was missing from this list, so the write that marks a successful ink
      reading threw — after the model call, after the questions were answered,
      at the last step. The reading was done and correct and the document was
      left looking as though it had failed.
    */
    enum: [
      'PAPER_BOARD', 'INK', 'FILM', 'ADHESIVE', 'PLATE', 'CHEMICAL', 'CONSUMABLE', 'OTHER',
      'INK_COATING',
    ],
    default: null,
  },

  /**
   * Set when this document was produced by splitting a file that priced both
   * plants. Points at the document the reviewer uploaded, so the two halves
   * can be shown as siblings rather than as an unexplained duplicate.
   */
  splitFrom: { type: Schema.Types.ObjectId, ref: 'SpQuoteDocument', default: null, index: true },

  /**
   * The plant this document owns, when the uploaded file priced several.
   *
   * Set on **both** halves of a split, including the original. Without it a
   * re-run of extraction re-reads the whole file, re-splits it from scratch,
   * and hands whichever half sorts first to whichever document asked — so
   * re-scanning the Ahmedabad half filled it with Kolkata's rates. The plant
   * has to be a property of the document, not a fresh decision each time.
   *
   * Null for the ordinary single-plant document, which never splits.
   */
  splitPlant: { type: String, enum: ['KOLKATA', 'AHMEDABAD', null], default: null },

  /** Which plants the document covers. Drives the "which rows should this have produced?" check. */
  plantScope: { type: [String], enum: ['KOLKATA', 'AHMEDABAD'], default: [] },
  /** Whether the plant scope was printed, asked at review, or assumed. */
  plantScopeBasis: { type: String, enum: ['STATED', 'ASKED', 'ASSUMED'], default: 'ASSUMED' },
  cdcEntityScope: { type: String, enum: ['PAPER', 'PACKAGING', 'ALL'], default: 'ALL' },

  commercialTerms: {
    creditDays: Number,
    freightTerms: String,
    insurance: String,
    gstNote: String,
    paymentTerms: String,
    /** Lead time as printed: "7-10 days from PO", "ready stock". */
    delivery: String,
  },

  /**
   * Rules stated on the document rather than priced per line — "sheet price
   * 1.00 extra from reel", "reel cut ₹1/kg extra". Applied to generate derived
   * rates instead of being stored as rows the supplier never sent.
   */
  derivationRules: [{
    _id: false,
    kind: { type: String, enum: ['FORM_PREMIUM', 'RATE_BASIS'] },
    fromForm: String,
    toForm: String,
    delta: Number,
    basisPerUom: String,
    note: String,
  }],

  /** A re-quote that restates only some lines of a prior document. */
  isPartialUpdate: { type: Boolean, default: false },
  supersedesDocId: { type: Schema.Types.ObjectId, ref: 'SpQuoteDocument', default: null },

  /** Worksheet uploads: which column the human nominated as the live price. */
  nominatedPriceColumn: String,

  /**
   * What the document said about itself, and how sure the reading was.
   *
   * Kept beside the settled fields rather than merged into them, because the
   * two answer different questions. `supplierGroupId` is what the rates will be
   * filed under; `identification.supplier` is why. A reviewer who can see "read
   * 'PRINT SALES PRIVATE LIMITED' from the signature block on page 3" confirms
   * in a glance; one who sees only a pre-filled dropdown has to reopen the PDF,
   * and in practice does not.
   *
   * The proposal is never overwritten by a correction — `basis` records which
   * happened. A month of CORRECTED readings on one supplier is the signal that
   * an alias is missing, and averaging it into the confirmed value hides that.
   */
  identification: {
    status: {
      type: String,
      enum: ['PENDING', 'PROPOSED', 'CONFIRMED'],
      default: 'PENDING',
    },

    supplier: {
      proposedGroupId: { type: Schema.Types.ObjectId, ref: 'SpSupplierGroup', default: null },
      proposedName: String,
      /** The name and GSTIN exactly as printed, whether or not they matched. */
      readName: String,
      readGstin: String,
      /** Where on the document the name was found, e.g. "signature block, page 3". */
      foundIn: String,
      confidence: Number,
      evidence: String,
      candidates: [{
        _id: false,
        supplierGroupId: { type: Schema.Types.ObjectId, ref: 'SpSupplierGroup' },
        name: String,
        score: Number,
        matchedOn: String,
      }],
      /** ERP ledgers that look right but have no group yet — a first-time supplier. */
      ledgerCandidates: [{
        _id: false,
        ledgerId: Number,
        ledgerName: String,
        gstin: String,
        score: Number,
      }],
      basis: {
        type: String,
        enum: ['READ', 'CONFIRMED', 'CORRECTED'],
        default: 'READ',
      },
    },

    plant: {
      proposed: { type: [String], enum: ['KOLKATA', 'AHMEDABAD'], default: [] },
      /** Tangra, Panchla, Ahmedabad. Finer than the plant, and not a database. */
      unit: String,
      readAddress: String,
      confidence: Number,
      evidence: String,
      basis: {
        type: String,
        enum: ['READ', 'CONFIRMED', 'CORRECTED'],
        default: 'READ',
      },
    },

    validity: { confidence: Number, evidence: String },
    strength: { confidence: Number, evidence: String },
    terms: { confidence: Number, evidence: String },

    /** Which fields a person still has to settle: 'supplier', 'plant'. */
    needsAttention: { type: [String], default: [] },
    confirmedBy: String,
    confirmedAt: Date,
  },

  extraction: {
    provider: String,
    model: String,
    startedAt: Date,
    finishedAt: Date,
    error: String,
  },
  checks: { type: [checkSchema], default: [] },

  /**
   * The interpretation conversation, for paper and board.
   *
   * A quote is read, what was understood is shown, what could not be determined
   * is asked about, and the cycle repeats until nothing is open. This holds that
   * state between turns.
   *
   * Only the paper path uses it; every other material still takes the one-shot
   * extraction route, which is what "one category at a time" means in practice.
   */
  interpretation: {
    /**
     * INTERPRETING while a turn is in flight, NEEDS_INPUT when the last turn
     * produced questions, INTERPRETED when the payload passed the gate.
     *
     * Kept apart from `status` because they answer different questions: status
     * is where the document is in the approval flow, this is whether we yet
     * understand it.
     */
    stage: {
      type: String,
      enum: ['INTERPRETING', 'NEEDS_INPUT', 'INTERPRETED', 'FAILED', null],
      default: null,
    },
    /** What the model made of the document, in plain language, for a reviewer. */
    understanding: String,
    /** Observations that are not gaps — a stated rule applied, a suspect row. */
    notes: { type: [String], default: [] },
    /** Open questions, grouped by what would answer them. */
    questions: { type: [Schema.Types.Mixed], default: [] },
    /** The validated payload, once the gate passes. */
    payload: Schema.Types.Mixed,
    /** Every answer given, kept so a re-read starts from what is already settled. */
    answers: { type: [Schema.Types.Mixed], default: [] },
    rounds: { type: Number, default: 0 },
    modelCalls: { type: Number, default: 0 },
    error: String,
    lastRunAt: Date,
  },

  status: {
    type: String,
    enum: ['UPLOADED', 'EXTRACTING', 'EXTRACTED', 'NEEDS_REVIEW', 'APPROVED', 'SUPERSEDED', 'REJECTED'],
    default: 'UPLOADED',
    index: true,
  },
  uploadedBy: String,
  uploadedAt: { type: Date, default: Date.now },
  /** A supplier the uploader typed because it was not in the list; the run checks it against the document. */
  uploaderSupplier: { name: String },
  /** Anything the uploader wanted the reader to know ("rates from 1 Dec", "Ahmedabad only"). */
  uploadNote: String,
  approvedBy: String,
  approvedAt: Date,
}, { collection: 'sp_quoteDocuments', timestamps: true });

quoteDocumentSchema.index({ supplierGroupId: 1, effectiveFrom: -1 });
quoteDocumentSchema.index({ status: 1, uploadedAt: -1 });

// ── 10.8 documentSets (M5) ──────────────────────────────────────────────────

const capturedPageSchema = new Schema({
  storageKey: String,
  url: String,
  pageNo: Number,
  extraction: Schema.Types.Mixed,
}, { _id: false });

export const documentSetSchema = new Schema({
  setType: { type: String, default: 'GRN_PURCHASE' },
  site: { type: String, enum: SITES, required: true },

  slots: {
    supplierInvoice: { type: [capturedPageSchema], default: [] },
    eWayBill: { type: [capturedPageSchema], default: [] },
    packingList: { type: [capturedPageSchema], default: [] },
  },

  extractedHeader: {
    invoiceNo: String,
    supplierName: String,
    invoiceDate: Date,
    supplierGstin: String,
    /** As read, when it failed the check character and a ledger's was taken instead. */
    supplierGstinRead: String,
    buyerGstin: String,
    shipToGstin: String,
    shipToState: String,
    supplierState: String,
    eWayBillNo: String,
    vehicleNo: String,
    taxType: { type: String, enum: ['CGST_SGST', 'IGST'] },
    subTotal: Number,
    /**
     * A discount on the whole bill, "Less: Discount" under the subtotal and
     * before tax: the amount as printed, or its percentage where only that is.
     * Posting spreads it over the lines (lib/invoice-math.js).
     */
    discount: Number,
    discountPct: Number,
    freight: Number,
    taxable: Number,
    cgst: Number,
    sgst: Number,
    igst: Number,
    roundOff: Number,
    grandTotal: Number,
    /**
     * Typed in on review rather than read off the invoice, and written onto
     * the GRN header by erp-receiving.js. They must be declared: Mongoose drops
     * undeclared paths on save without a word, so before this a gate entry
     * typed into the page vanished and every GRN went out with none.
     */
    gateEntryNo: String,
    gateEntryDate: Date,
    eWayBillDate: Date,
    /** Every PO number in the invoice header's "Buyer's Order No." field. */
    poNumbers: { type: [String], default: undefined },
    /**
     * The purchase invoice's own: Bill No. / Bill Date (the supplier's invoice
     * number and date - InvoiceNo / InvoiceDate; they default to the D.N.) and
     * the Remark (Narration).
     */
    billNo: String,
    billDate: Date,
    remark: String,
  },

  extractedLines: [{
    _id: false,
    lineNo: Number,
    description: String,
    hsn: String,
    gsm: Number,
    size: String,
    unitWt: Number,
    bundles: Number,
    totalUnits: Number,
    qty: Number,
    uom: String,
    rate: Number,
    amount: Number,
    /**
     * The line's trade discount as printed - a "Disc %" column, a discount
     * amount, and the line's value after it (Sonafine KOLGST26/5003360: 20%,
     * 1,10,544 less 22,108.80 = 88,435.20). Posted net of it; see lineMoney.
     */
    discountPct: Number,
    discountAmount: Number,
    taxableValue: Number,
    /** CDC's PO number as the supplier wrote it against this line. */
    poRef: String,
    /** Weight CDC computes on rounded metric, vs what the supplier billed. */
    computedKg: Number,
    billedKg: Number,
    /**
     * Everything the matcher works out about this line.
     *
     * Every one of these must be declared. Mongoose drops undeclared paths on
     * save without a word, so a field the matcher computes but the schema does
     * not name is gone by the time the post route reads it back - and the post
     * route is where it is needed. Four of these were missing, which is why PO
     * lines would never have closed: `closesPoLine` returns false when
     * `poTransactionDetailId` is falsy, so closure was a silent no-op, and the
     * GRN batch number would have been built with the string "undefined" in
     * it. Add a field to the matcher and you must add it here too.
     */
    matchedPoTransactionId: Number,
    matchedPoTransactionDetailId: Number,
    matchedItemId: Number,
    matchedPoRate: Number,
    poPendingQty: Number,
    poQty: Number,
    poVoucherNo: String,
    itemGroupId: Number,
    stockUnit: String,
    purchaseUnit: String,
    itemCode: String,
    itemName: String,
    // Shown on the purchase invoice grid, as the ERP's screen shows them.
    poDate: Date,
    poFYear: String,
    itemGroupName: String,
    // Receipt Qty (S.U.) - sheets for paper bought by the kilo; else the qty.
    stockQty: Number,
    /** Typed by a person, so a re-match keeps it rather than working it out again. */
    stockQtyByHand: Boolean,
    productHsnId: Number,
    expectedHsn: String,
    wtPerPacking: Number,
    unitPerPacking: Number,
    widthMm: Number,
    lengthMm: Number,
    /** Why this line went to its PO - or, unmatched, what came closest and why not. */
    matchBasis: String,
    /** Matched to a CLOSED PO line, from the include-closed view. Never postable. */
    matchedPoClosed: Boolean,
    /** Placed on its PO line by a person, through /assign. Survives re-matching. */
    matchManual: Boolean,
    /** Added from a PO line by a person (manual entry), not read off an invoice. */
    addedByHand: Boolean,
    /** Taken off every PO line by a person: "Match again" leaves it unplaced. */
    unplacedByHand: Boolean,
    /** The GRN line's warehouse - where the ERP keeps it; the header carries 0. */
    warehouseId: Number,
    /** Tax rates per line; without these the purchase invoice computes 0 tax. */
    gstPercentage: Number,
    cgstPercentage: Number,
    sgstPercentage: Number,
    igstPercentage: Number,
  }],

  poCandidates: { type: [Number], default: [] },
  /** AI: lines read off an invoice. MANUAL: lines picked from POs by a person. */
  entryMode: { type: String, enum: ['AI', 'MANUAL'], default: 'AI' },
  /** Who the invoice was identified as from, and on what evidence. */
  /**
   * What the reader did and found: pages turned upright, the problems the
   * answer showed on its own face, and whether a second read fixed them.
   */
  extractionReview: Schema.Types.Mixed,

  /**
   * Red flags: fields a person must look at before posting. From the model
   * (could not read it) or from the checks (provably wrong). Cleared by an
   * edit or by being marked checked. See extraction/field-flags.js.
   */
  fieldFlags: {
    type: [{
      _id: false,
      field: String,
      source: { type: String, enum: ['MODEL', 'CHECK'] },
      reason: String,
      resolved: Boolean,
      how: { type: String, enum: ['EDITED', 'CONFIRMED', null] },
      by: String,
      at: Date,
    }],
    default: [],
  },

  supplierIdentification: {
    ledgerId: Number,
    ledgerName: String,
    matchedBy: { type: String, enum: ['GSTIN', 'GSTIN_NEAR', 'NAME', null] },
    /** The ledger's GSTIN, when the one read failed its check character. */
    correctedGstin: String,
    evidence: String,
    at: Date,
  },
  /** Session context captured at post time — three separate ID spaces. */
  context: {
    userId: Number,            // UserMaster
    employeeLedgerId: Number,  // LedgerMaster, LedgerType 'Employees'
    warehouseId: Number,
    supplierLedgerId: Number,
    purchaseLedgerId: Number,
    freightLedgerId: Number,
    /** Additional charges: one row per freight ledger, each with its amount. */
    freightCharges: { type: [{ _id: false, ledgerId: Number, amount: Number }], default: undefined },
  },

  checks: { type: [checkSchema], default: [] },
  /**
   * Blocking checks a person chose to ignore, each with its reason. Kept apart
   * from `checks`, which are replaced on every run: an ignore outlives a run
   * while its check (code + line) still fails, and is dropped once it passes.
   * See services/check-overrides.js.
   */
  ignoredChecks: {
    type: [{
      _id: false,
      code: String,
      lineNo: Number,
      reason: String,
      message: String,
      by: String,
      byName: String,
      at: Date,
    }],
    default: [],
  },

  status: {
    type: String,
    enum: ['CAPTURED', 'EXTRACTED', 'MATCHED', 'NEEDS_REVIEW', 'POSTED', 'REJECTED'],
    default: 'CAPTURED',
    index: true,
  },

  posted: {
    grnTransactionId: Number,
    grnVoucherNo: String,
    piTransactionId: Number,
    piVoucherNo: String,
    postedAt: Date,
    postedBy: String,
    stockRefreshOk: Boolean,
    stockRefreshError: String,
    // Deleted from GRN Creator's register; the ERP keeps the rows, flagged.
    deletedAt: Date,
    deletedBy: String,
  },

  createdBy: String,
}, { collection: 'sp_documentSets', timestamps: true });

documentSetSchema.index({ site: 1, status: 1, createdAt: -1 });
documentSetSchema.index(
  { 'extractedHeader.invoiceNo': 1, 'extractedHeader.supplierGstin': 1 },
  { sparse: true },
);

// ── 10.9 supporting collections ─────────────────────────────────────────────

/**
 * Every ERP write, mapping decision and override, with before/after. This is
 * the only record of why a number in the ERP looks the way it does.
 */
export const auditLogSchema = new Schema({
  action: { type: String, required: true, index: true },
  entity: String,
  entityId: String,
  site: { type: String, enum: SITES },
  actor: String,
  before: Schema.Types.Mixed,
  after: Schema.Types.Mixed,
  reason: String,
  meta: Schema.Types.Mixed,
}, { collection: 'sp_auditLog', timestamps: { createdAt: true, updatedAt: false } });

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ entity: 1, entityId: 1, createdAt: -1 });

/** Internal users. */
export const userSchema = new Schema({
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  passwordHash: { type: String, required: true },
  displayName: String,
  roles: { type: [String], default: ['VIEWER'] },  // VIEWER | BUYER | APPROVER | STORE | ADMIN
  /** Default site and receiving context; a user may switch site if permitted. */
  defaultSite: { type: String, enum: SITES, default: 'KOL' },
  allowedSites: { type: [String], enum: SITES, default: ['KOL'] },
  employeeLedgerId: Number,
  warehouseId: Number,
  erpUserId: Number,
  /**
   * How this account signs in. 'LOCAL' is email + password. 'ERP' is a
   * passwordless sign-in against the ERP's own UserMaster, provisioned on
   * first use and keyed by `<username>@erp.<site>` - a synthetic key, not a
   * mailbox. An ERP account has no usable password and the password login
   * refuses it, so the two paths cannot be crossed.
   */
  authSource: { type: String, enum: ['LOCAL', 'ERP'], default: 'LOCAL' },
  erpUserName: String,
  isActive: { type: Boolean, default: true },
  lastLoginAt: Date,
}, { collection: 'sp_users', timestamps: true });

export const sessionSchema = new Schema({
  token: { type: String, required: true, unique: true },
  principalType: { type: String, enum: ['USER', 'SUPPLIER_USER'], required: true },
  principalId: { type: Schema.Types.ObjectId, required: true },
  /** The receiving context a store user selected at login. */
  context: {
    site: { type: String, enum: SITES },
    erpUserId: Number,
    employeeLedgerId: Number,
    warehouseId: Number,
  },
  expiresAt: { type: Date, required: true },
  userAgent: String,
  ip: String,
}, { collection: 'sp_sessions', timestamps: true });

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

/**
 * Daily snapshot of `ExpectedDeliveryDate` on open PO lines.
 *
 * The ERP edits that date in place when a supplier pre-informs a change, so
 * on-time% measures against a moving target. Commitment stability can only be
 * measured from snapshots, and every day without this job is data that cannot
 * be recovered — which is why it starts on day one, before the scorecard that
 * consumes it exists.
 */
export const deliveryDateSnapshotSchema = new Schema({
  site: { type: String, enum: SITES, required: true },
  snapshotDate: { type: Date, required: true },
  poTransactionId: Number,
  poVoucherNo: String,
  transactionDetailId: { type: Number, required: true },
  itemId: Number,
  ledgerId: Number,
  expectedDeliveryDate: Date,
  pendingQty: Number,
}, { collection: 'sp_deliveryDateSnapshots', timestamps: { createdAt: true, updatedAt: false } });

deliveryDateSnapshotSchema.index({ site: 1, transactionDetailId: 1, snapshotDate: 1 }, { unique: true });
deliveryDateSnapshotSchema.index({ site: 1, snapshotDate: -1 });

export const SCHEMAS = {
  SpSupplierGroup: supplierGroupSchema,
  SpQuoteDocument: quoteDocumentSchema,
  SpDocumentSet: documentSetSchema,
  SpAuditLog: auditLogSchema,
  SpUser: userSchema,
  SpSession: sessionSchema,
  SpDeliveryDateSnapshot: deliveryDateSnapshotSchema,
};
