/**
 * A new item in the ERP's ItemMaster, made the way the ERP's own item screen
 * makes it, for the PO tool's "Add item" when the search finds nothing
 * (Manu, 3 Dec 2026: every item group).
 *
 * The ERP's item screen is built from metadata, and so is this:
 *   - ItemGroupMaster: per group the code prefix (P, R, I, RM...), the name
 *     formula (fields joined with ", "), the description formula
 *     ("Field:value, ...") and SaveAsString, the fields that make an item
 *     unique.
 *   - ItemGroupFieldMaster: per group the fields in draw order, with label,
 *     type (selectbox / text / checkbox / number), required flag, unit shown
 *     after the value in the name (GSM, mm, MICRON...) and the select lists.
 * Studied on the items made on 1-3 Dec 2026 (P03214-P03217, R01501-R01504,
 * L00133, S00645, I00805, RM00422); the metadata is the same in Kolkata and
 * Ahmedabad.
 *
 * What a save writes, in one transaction:
 *   - ItemMaster: one row. ItemCode = prefix + MaxItemNo to 5 digits, MaxItemNo
 *     = the group's highest + 1 (UPDLOCK); ItemType = the ItemType field, else
 *     the group name; ItemSubGroupID = the field, else as the group's latest
 *     item; every field that is an ItemMaster column (PaperGroup is not
 *     written there, as the ERP does not).
 *   - ItemMasterDetails: one row per field of the group plus ISItemActive,
 *     values as text ('True'/'False', numbers as typed, blank numbers '0'),
 *     SequenceNo = position in draw order, ISItemActive 0.
 * ItemMaster has an AFTER INSERT trigger (CreateAutoIndent, disabled on
 * 3 Dec 2026), so the new ItemID is read with SCOPE_IDENTITY(), not OUTPUT.
 */
import { query, assertSite, sql, withTransaction, txQuery } from '../db/mssql.js';
import { ensureSupplierPortalReady, AuditLog } from '../db/mongo.js';
import { COMPANY_ID } from '../config/constants.js';
import { financialYearFor } from './erp-voucher.js';
import { erpNow, erpToday } from '../lib/erp-time.js';
import { erpWritesEnabled } from './erp-receiving.js';

export class ItemRejected extends Error {
  constructor(problems) {
    super(problems.join(' '));
    this.status = 422;
    this.problems = problems;
  }
}

const NUMERIC_TYPES = /^(int|bigint|real|float|decimal|numeric|money|smallint|tinyint)/i;
// Filled by the tool, never typed.
const CALCULATED = new Set(['ItemSize', 'WtPerPacking', 'TotalGSM', 'ProductHSNName']);
// Fields in ItemGroupFieldMaster the ERP does not copy onto ItemMaster.
const NOT_ON_ITEM_MASTER = new Set(['PaperGroup', 'ProductHSNName']);
// Shown after the value in the name when the field has no unit of its own:
// the ERP's paper names read "100 GSM" and "635 X 915 MM".
const NAME_UNIT_FALLBACK = { GSM: 'GSM', ItemSize: 'MM' };
// Copy rules in the ERP's field formulas, "EstimationUnit=PurchaseUnit and StockUnit=PurchaseUnit".
const COPY_RULE = /^\s*(\w+)\s*=\s*(\w+)\s*$/;

const FORM_TTL_MS = 10 * 60 * 1000;
const formCache = new Map();

// ── the form ────────────────────────────────────────────────────────────────

/**
 * Every item group with its fields and choices, as the "New item" form needs
 * them. Cached for ten minutes per site.
 */
export async function itemForm(site, { fresh = false } = {}) {
  assertSite(site);
  const hit = formCache.get(site);
  if (!fresh && hit && Date.now() - hit.at < FORM_TTL_MS) return hit.form;

  const [groups, fields, values, units, hsn, subGroups, latest, columns] = await Promise.all([
    query(site, `
      SELECT ItemGroupID, ItemGroupName, ItemGroupPrefix, ItemNameFormula, ItemDescriptionFormula, SaveAsString
      FROM ItemGroupMaster
      WHERE CompanyID = @companyId AND ISNULL(IsDeletedTransaction,0) = 0 AND ISNULL(IsDeleted,0) = 0
        AND ISNULL(ItemGroupPrefix,'') <> ''
      ORDER BY ItemGroupName
    `, { companyId: COMPANY_ID }),
    query(site, `
      SELECT ItemGroupID, FieldName, FieldDisplayName, FieldDataType, FieldType, IsDisplay,
             IsRequiredFieldValidator, FieldFormula, SelectBoxQueryDB, SelectBoxDefault,
             ControllValidation, UnitMeasurement, FieldDrawSequence, ItemGroupFieldID
      FROM ItemGroupFieldMaster
      WHERE CompanyID = @companyId AND ISNULL(IsDeletedTransaction,0) = 0 AND ISNULL(IsDeleted,0) = 0
      ORDER BY ItemGroupID, FieldDrawSequence, ItemGroupFieldID
    `, { companyId: COMPANY_ID }),
    // What GetItemFieldsName lists: values already used in the group.
    query(site, `
      SELECT D.ItemGroupID, D.FieldName, D.FieldValue, COUNT(*) AS Uses
      FROM ItemMasterDetails D
      JOIN ItemGroupFieldMaster F ON F.ItemGroupID = D.ItemGroupID AND F.FieldName = D.FieldName
        AND F.CompanyID = D.CompanyID AND ISNULL(F.IsDeletedTransaction,0) = 0
        AND F.SelectBoxQueryDB LIKE '%GetItemFieldsName%'
      WHERE D.CompanyID = @companyId AND ISNULL(D.IsDeletedTransaction,0) = 0
        AND ISNULL(D.FieldValue,'') <> ''
      GROUP BY D.ItemGroupID, D.FieldName, D.FieldValue
    `, { companyId: COMPANY_ID }, { long: true }),
    query(site, `
      SELECT DISTINCT LTRIM(RTRIM(UnitSymbol)) AS UnitSymbol FROM UnitMaster
      WHERE CompanyID = @companyId AND ISNULL(UnitSymbol,'') <> ''
    `, { companyId: COMPANY_ID }),
    query(site, `
      SELECT ProductHSNID, HSNCode, DisplayName, GSTTaxPercentage, ItemGroupID, ProductCategory
      FROM ProductHSNMaster
      WHERE CompanyID = @companyId AND ISNULL(IsDeletedTransaction,0) = 0
      ORDER BY DisplayName
    `, { companyId: COMPANY_ID }),
    query(site, `
      SELECT ItemSubGroupID, ItemSubGroupName, UnderSubGroupID
      FROM ItemSubGroupMaster
      WHERE CompanyID = @companyId AND ISNULL(IsDeletedTransaction,0) = 0
    `, { companyId: COMPANY_ID }),
    // The newest item of each group: its ItemSubGroupID when the group has no
    // such field, and the usual settings (units, HSN...) to start from.
    query(site, `
      WITH L AS (
        SELECT ItemID, ItemGroupID, ItemSubGroupID,
               ROW_NUMBER() OVER (PARTITION BY ItemGroupID ORDER BY ItemID DESC) AS rn
        FROM ItemMaster WHERE CompanyID = @companyId AND ISNULL(IsDeleted,0) = 0
      )
      SELECT L.ItemGroupID, L.ItemSubGroupID, D.FieldName, D.FieldValue
      FROM L LEFT JOIN ItemMasterDetails D ON D.ItemID = L.ItemID AND ISNULL(D.IsDeletedTransaction,0) = 0
      WHERE L.rn = 1
    `, { companyId: COMPANY_ID }),
    query(site, `
      SELECT c.name, t.name AS type FROM sys.columns c
      JOIN sys.types t ON t.user_type_id = c.user_type_id
      WHERE c.object_id = OBJECT_ID('ItemMaster')
    `),
  ]);

  const valueMap = new Map();
  for (const v of values) {
    const key = `${v.ItemGroupID}:${v.FieldName}`;
    if (!valueMap.has(key)) valueMap.set(key, []);
    valueMap.get(key).push({ value: String(v.FieldValue).trim(), uses: Number(v.Uses) || 0 });
  }
  const latestByGroup = new Map();
  for (const r of latest) {
    const g = Number(r.ItemGroupID);
    if (!latestByGroup.has(g)) latestByGroup.set(g, { subGroupId: Number(r.ItemSubGroupID) || 0, values: {} });
    if (r.FieldName) latestByGroup.get(g).values[r.FieldName] = r.FieldValue == null ? '' : String(r.FieldValue);
  }
  const unitList = [...new Set(units.map((u) => u.UnitSymbol))].sort((a, b) => a.localeCompare(b));
  const hsnList = hsn.map((h) => ({
    id: Number(h.ProductHSNID),
    code: String(h.HSNCode || '').trim(),
    name: String(h.DisplayName || '').trim(),
    gstPct: Number(h.GSTTaxPercentage) || 0,
    groupId: Number(h.ItemGroupID) || 0,
    category: String(h.ProductCategory || '').trim(),
  }));

  const form = {
    groups: groups.map((g) => {
      const groupId = Number(g.ItemGroupID);
      const nameFormula = splitList(g.ItemNameFormula);
      const uniqueBy = splitList(g.SaveAsString);
      const last = latestByGroup.get(groupId) || { subGroupId: 0, values: {} };
      const groupFields = fields.filter((f) => Number(f.ItemGroupID) === groupId)
        .map((f) => toField(f, { groupId, valueMap, unitList, subGroups, identity: new Set([...nameFormula, ...uniqueBy]), last }));
      return {
        groupId,
        name: String(g.ItemGroupName || '').trim(),
        prefix: String(g.ItemGroupPrefix || '').trim(),
        nameFormula,
        descriptionFormula: splitList(g.ItemDescriptionFormula),
        uniqueBy,
        subGroupId: last.subGroupId,
        fields: groupFields,
      };
    }).filter((g) => g.fields.length),
    hsn: hsnList,
    itemMasterColumns: columns.map((c) => ({ name: c.name, type: String(c.type).toLowerCase() })),
  };
  formCache.set(site, { at: Date.now(), form });
  return form;
}

function splitList(text) {
  return String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** One field of the form. */
function toField(f, { groupId, valueMap, unitList, subGroups, identity, last }) {
  const name = String(f.FieldName).trim();
  const dataType = String(f.FieldDataType || '').trim();
  const queryText = String(f.SelectBoxQueryDB || '');
  const fixed = splitList(f.SelectBoxDefault);
  let kind = String(f.FieldType || 'text').toLowerCase();
  let options = [];
  let free = false; // a value not in the list may be typed

  if (name === 'ProductHSNID') kind = 'hsn';
  else if (name === 'ItemSubGroupID') {
    kind = 'subgroup';
    const root = Number((queryText.match(/SP_GetItemSubGroupTree\s+(-?\d+)/i) || [])[1]);
    options = subGroupTree(subGroups, Number.isFinite(root) ? root : -groupId);
  } else if (kind === 'checkbox') {
    kind = 'checkbox';
  } else if (kind === 'selectbox') {
    kind = 'select';
    if (fixed.length) options = fixed;
    else if (/UnitMaster/i.test(queryText)) options = unitList;
    else if (/GetItemFieldsName/i.test(queryText)) {
      free = true;
      const list = (valueMap.get(`${groupId}:${name}`) || []);
      const numeric = NUMERIC_TYPES.test(dataType);
      options = list
        .filter((v) => v.value && v.value !== 'null')
        .sort((a, b) => (numeric ? Number(a.value) - Number(b.value) : a.value.localeCompare(b.value)))
        .map((v) => v.value);
      options = [...new Set(options)].slice(0, 500);
    } else {
      free = true;
    }
  } else {
    kind = 'text';
  }

  const numeric = (NUMERIC_TYPES.test(dataType) || /Numeric/i.test(String(f.ControllValidation || '')))
    && kind !== 'checkbox' && kind !== 'hsn' && kind !== 'subgroup';
  // The newest item's setting is the starting value, except for the fields
  // that say what the item is (its name and uniqueness fields), rates and
  // quantities, and a choice from a fixed list only when it is in the list.
  let initial = '';
  const lastValue = last.values[name];
  const settings = kind === 'checkbox' || kind === 'hsn' || kind === 'subgroup' || /Unit$/.test(name)
    || ['StockType', 'StockCategory', 'PackingType', 'Finish', 'PaperGroup', 'CertificationType', 'ShelfLife', 'GSTPercentage'].includes(name);
  if (lastValue != null && settings && (!identity.has(name) || (kind === 'select' && !free))) {
    initial = lastValue;
  }
  if (kind === 'checkbox') initial = /^true$/i.test(initial) ? 'True' : 'False';

  return {
    name,
    label: String(f.FieldDisplayName || f.FieldDescription || name).trim(),
    kind,
    numeric,
    required: Boolean(f.IsRequiredFieldValidator) && !CALCULATED.has(name),
    hidden: !f.IsDisplay,
    calculated: CALCULATED.has(name),
    unit: String(f.UnitMeasurement || '').trim(),
    options,
    free,
    copies: copyRules(f.FieldFormula),
    initial,
  };
}

/** "EstimationUnit=PurchaseUnit and StockUnit=PurchaseUnit" -> [{to, from}]. */
function copyRules(formula) {
  return String(formula || '').split(/\s+and\s+/i)
    .map((part) => part.match(COPY_RULE))
    .filter(Boolean)
    .map((m) => ({ to: m[1], from: m[2] }));
}

/** SP_GetItemSubGroupTree: the root and everything under it. */
function subGroupTree(all, rootId) {
  const out = [];
  const seen = new Set();
  const walk = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const row = all.find((r) => Number(r.ItemSubGroupID) === id);
    if (row) out.push({ id, name: String(row.ItemSubGroupName || '').trim() });
    all.filter((r) => Number(r.UnderSubGroupID) === id && Number(r.ItemSubGroupID) !== id)
      .forEach((r) => walk(Number(r.ItemSubGroupID)));
  };
  walk(rootId);
  return out;
}

// ── checking and building the rows ──────────────────────────────────────────

/** A number as the ERP stores it typed: "0.80" -> "0.8", "" -> "0". */
function numberText(v) {
  const t = String(v ?? '').trim();
  if (t === '') return '0';
  const n = Number(t);
  return Number.isFinite(n) ? String(n) : t;
}

/**
 * The values the tool fills itself, from the typed ones: paper size and
 * packet weight, roll total GSM, and the unit copies.
 */
export function withCalculated(group, input) {
  const v = { ...input };
  const has = (n) => group.fields.some((f) => f.name === n);
  const num = (n) => Number(v[n]) || 0;
  for (const f of group.fields) {
    for (const rule of f.copies) {
      if (has(rule.to) && String(v[rule.to] ?? '').trim() === '' && String(v[rule.from] ?? '').trim() !== '') {
        v[rule.to] = v[rule.from];
      }
    }
  }
  if (has('ItemSize')) v.ItemSize = `${numberText(v.SizeW)} X ${numberText(v.SizeL)}`;
  if (has('WtPerPacking')) {
    v.WtPerPacking = String(Number(((num('GSM') * ((num('SizeW') * num('SizeL')) / 1000000) / 1000) * num('UnitPerPacking')).toFixed(6)));
  }
  if (has('TotalGSM')) v.TotalGSM = String(num('GSM') + num('ReleaseGSM') + num('AdhesiveGSM'));
  if (has('ProductHSNName')) v.ProductHSNName = String(v.ProductHSNID ?? '');
  return v;
}

/** The value of a field as ItemMasterDetails stores it. */
function detailValue(field, raw) {
  if (field.kind === 'checkbox') return /^(true|1|on|yes)$/i.test(String(raw ?? '')) ? 'True' : 'False';
  if (field.numeric || field.kind === 'hsn' || field.kind === 'subgroup') return numberText(raw);
  return String(raw ?? '').trim();
}

/** The name the ERP gives the item: the formula's fields, each with its unit, joined with ", ". */
export function itemName(group, values) {
  return group.nameFormula.map((n) => {
    const field = group.fields.find((f) => f.name === n);
    const value = String(values[n] ?? '').trim();
    if (!value || value === 'null') return null;
    const unit = (field && field.unit) || NAME_UNIT_FALLBACK[n] || '';
    return unit ? `${value} ${unit}` : value;
  }).filter(Boolean).join(', ');
}

/** "Quality:FBB, GSM:230, ..." as the ERP writes ItemDescription. */
export function itemDescription(group, values) {
  return group.descriptionFormula.map((n) => {
    const value = values[n];
    return `${n}:${value === undefined || value === null || value === '' ? (n === 'Manufecturer' ? 'null' : '') : value}`;
  }).join(', ');
}

/** P + 3218 -> P03218. */
export function itemCode(prefix, maxItemNo) {
  return `${prefix}${String(maxItemNo).padStart(5, '0')}`;
}

/**
 * Check a new item against its group's fields and the items already there.
 * body: { groupId, values: { FieldName: value } }.
 */
export async function prepareItem(site, body) {
  const form = await itemForm(site);
  const group = form.groups.find((g) => g.groupId === Number(body?.groupId));
  if (!group) throw new ItemRejected(['Choose the item group.']);
  const typed = body?.values && typeof body.values === 'object' ? body.values : {};
  const problems = [];

  const raw = {};
  for (const f of group.fields) {
    if (f.calculated) continue;
    let v = typed[f.name];
    if (f.kind === 'checkbox') v = v === true || /^(true|1|on|yes)$/i.test(String(v ?? '')) ? 'True' : 'False';
    raw[f.name] = typeof v === 'string' ? v.trim() : (v == null ? '' : String(v));
  }
  const values = withCalculated(group, raw);

  for (const f of group.fields) {
    if (f.calculated || f.kind === 'checkbox') continue;
    const v = String(values[f.name] ?? '').trim();
    if (f.required && (v === '' || ((f.numeric || f.kind === 'hsn') && !(Number(v) > 0)))) {
      problems.push(`${f.label}: required.`);
      continue;
    }
    if (v !== '' && f.numeric && !Number.isFinite(Number(v))) problems.push(`${f.label}: enter a number.`);
    if (v !== '' && f.numeric && Number(v) < 0) problems.push(`${f.label}: cannot be below 0.`);
    if (v !== '' && f.kind === 'select' && !f.free && f.options.length && !f.options.some((o) => o.toLowerCase() === v.toLowerCase())) {
      problems.push(`${f.label}: choose one of ${f.options.join(', ')}.`);
    }
    if (f.kind === 'subgroup' && v !== '' && !f.options.some((o) => o.id === Number(v))) problems.push(`${f.label}: choose from the list.`);
    if (v.length > 250) problems.push(`${f.label}: too long.`);
  }
  for (const f of group.fields) {
    if (f.calculated) continue;
    if (f.numeric) values[f.name] = numberText(values[f.name]);
    if (f.kind === 'select' && f.options.length) {
      const hit = f.options.find((o) => o.toLowerCase() === String(values[f.name] ?? '').trim().toLowerCase());
      if (hit) values[f.name] = hit;
    }
  }
  Object.assign(values, withCalculated(group, values));
  let hsn = null;
  if (String(values.ProductHSNID ?? '') !== '' && Number(values.ProductHSNID) > 0) {
    hsn = form.hsn.find((h) => h.id === Number(values.ProductHSNID));
    if (!hsn) problems.push('HSN Code: choose from the list.');
  }
  // The GST % follows the HSN unless typed.
  if (group.fields.some((f) => f.name === 'GSTPercentage') && String(values.GSTPercentage ?? '').trim() === '' && hsn) {
    values.GSTPercentage = String(hsn.gstPct);
  }
  if (problems.length) throw new ItemRejected(problems);

  const name = itemName(group, values);
  if (!name) throw new ItemRejected(['Fill in the fields that make up the item name.']);
  if (name.length > 250) throw new ItemRejected(['The item name would be longer than the ERP allows.']);

  const duplicates = await sameItems(site, group, values, name, form.itemMasterColumns);
  if (duplicates.length) {
    throw new ItemRejected([`Already in the ERP: ${duplicates.map((d) => `${d.ItemCode} ${d.ItemName}`).join('; ')}. Pick it from the list instead.`]);
  }
  return { group, values, name, description: itemDescription(group, values), hsn };
}

/** Active items of the group with the same name, or the same SaveAsString fields. */
async function sameItems(site, group, values, name, columns) {
  const colSet = new Set(columns.map((c) => c.name));
  const checks = [];
  const params = { companyId: COMPANY_ID, groupId: group.groupId, name };
  group.uniqueBy.filter((n) => colSet.has(n) && !NOT_ON_ITEM_MASTER.has(n)).forEach((n, i) => {
    const field = group.fields.find((f) => f.name === n);
    const v = values[n];
    if (field?.numeric || field?.kind === 'subgroup') {
      checks.push(`ISNULL(IM.${n},0) = @u${i}`);
      params[`u${i}`] = { type: sql.Float, value: Number(v) || 0 };
    } else {
      checks.push(`LTRIM(RTRIM(ISNULL(IM.${n},''))) = @u${i}`);
      params[`u${i}`] = { type: sql.NVarChar, value: String(v ?? '').trim() };
    }
  });
  return query(site, `
    SELECT TOP 3 IM.ItemCode, IM.ItemName
    FROM ItemMaster IM
    WHERE IM.CompanyID = @companyId AND IM.ItemGroupID = @groupId
      AND ISNULL(IM.IsDeleted,0) = 0 AND ISNULL(IM.IsDeletedTransaction,0) = 0
      AND (LTRIM(RTRIM(IM.ItemName)) = @name ${checks.length ? `OR (${checks.join(' AND ')})` : ''})
  `, params);
}

/**
 * The two inserts, without the code and ID (pure, for the tests and dryRun):
 * { item: ItemMaster row, details: [ItemMasterDetails rows] }.
 */
export function itemRows(prepared, { userId, fYear, now, columns }) {
  const { group, values } = prepared;
  const colType = new Map(columns.map((c) => [c.name, c.type]));
  const has = (n) => group.fields.some((f) => f.name === n);
  const common = { CompanyID: COMPANY_ID, UserID: userId, FYear: fYear, CreatedBy: userId, CreatedDate: now };

  const item = {
    ItemGroupID: group.groupId,
    ItemCodePrefix: group.prefix,
    ItemName: prepared.name,
    ItemDescription: prepared.description,
    ItemType: has('ItemType') ? String(values.ItemType ?? '').trim() : group.name,
    ItemSubGroupID: has('ItemSubGroupID') ? Number(values.ItemSubGroupID) || 0 : group.subGroupId,
    ISItemActive: 1,
    TallyItemName: '',
    ...common,
  };
  if (!has('ConversionFactor')) item.ConversionFactor = 0;
  for (const f of group.fields) {
    const type = colType.get(f.name);
    if (!type || NOT_ON_ITEM_MASTER.has(f.name) || f.name in item) continue;
    // As the column holds it: '' into a real column would fail the insert.
    const v = values[f.name];
    if (type === 'bit') item[f.name] = /^(true|1)$/i.test(String(v)) ? 1 : 0;
    else if (NUMERIC_TYPES.test(type)) item[f.name] = Number(numberText(v)) || 0;
    else item[f.name] = String(v ?? '').trim();
  }

  const details = [
    detailRow('ISItemActive', 'True', 0),
    ...group.fields.map((f, i) => detailRow(f.name, detailValue(f, values[f.name]), i + 1)),
  ];
  function detailRow(fieldName, value, sequenceNo) {
    return {
      ParentItemID: 0, ParentFieldName: fieldName, ParentFieldValue: value,
      FieldID: 0, FieldName: fieldName, FieldValue: value, SequenceNo: sequenceNo,
      ItemGroupID: group.groupId,
      IsDeleted: 0, IsBlocked: 0, IsLocked: 0, ModifiedBy: userId, DeletedBy: 0,
      IsActive: 0, IsDeletedTransaction: 0, ExItemID: 0,
      ...common,
    };
  }
  return { item, details };
}

// ── writing ─────────────────────────────────────────────────────────────────

function sqlParam(value) {
  if (value === null || value === undefined) return { type: sql.NVarChar, value: null };
  if (value instanceof Date) return { type: sql.DateTime, value };
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 2 ** 31
    ? { type: sql.Int, value } : { type: sql.Float, value };
  return { type: sql.NVarChar, value: String(value) };
}

async function insertRow(tx, table, row, { identity = false } = {}) {
  const cols = Object.keys(row);
  const params = Object.fromEntries(cols.map((c, i) => [`p${i}`, sqlParam(row[c])]));
  const out = await txQuery(tx, `
    INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `@p${i}`).join(', ')});
    ${identity ? 'SELECT CAST(SCOPE_IDENTITY() AS BIGINT) AS id;' : ''}
  `, params);
  if (!identity) return null;
  const id = Number(out[0]?.id);
  if (!id) throw new Error(`${table} insert returned no id.`);
  return id;
}

/** Write a checked item. Returns { itemId, itemCode, itemName }. */
export async function writeItemToErp(site, prepared, { userId }) {
  assertSite(site);
  if (!erpWritesEnabled()) {
    throw Object.assign(new Error('Saving to the ERP is switched off on this server (SP_ENABLE_ERP_WRITES).'), { status: 403 });
  }
  if (!(Number(userId) > 0)) {
    throw Object.assign(new Error('No ERP user on this session. Sign out and sign in again with your ERP user name.'), { status: 400 });
  }
  const form = await itemForm(site);
  const { fYear } = financialYearFor(erpToday());
  const rows = itemRows(prepared, { userId: Number(userId), fYear, now: erpNow(), columns: form.itemMasterColumns });

  return withTransaction(site, async (tx) => {
    const [top] = await txQuery(tx, `
      SELECT ISNULL(MAX(CAST(MaxItemNo AS BIGINT)),0) AS n
      FROM ItemMaster WITH (UPDLOCK, HOLDLOCK)
      WHERE CompanyID = @companyId AND ItemGroupID = @groupId
    `, { companyId: COMPANY_ID, groupId: prepared.group.groupId });
    const maxItemNo = Number(top?.n || 0) + 1;
    const code = itemCode(prepared.group.prefix, maxItemNo);
    const itemId = await insertRow(tx, 'ItemMaster', { ...rows.item, ItemCode: code, MaxItemNo: maxItemNo }, { identity: true });
    for (const d of rows.details) await insertRow(tx, 'ItemMasterDetails', { ...d, ItemID: itemId });
    return { itemId, itemCode: code, itemName: prepared.name };
  }, { deadlockRetries: 3 });
}

/** Check, write, and record who did it. With dryRun, the rows it would write. */
export async function createItem(site, body, actor) {
  const prepared = await prepareItem(site, body);
  if (body?.dryRun) {
    const form = await itemForm(site);
    return {
      dryRun: true,
      itemName: prepared.name,
      rows: itemRows(prepared, { userId: actor?.erpUserId || 0, fYear: financialYearFor(erpToday()).fYear, now: erpNow(), columns: form.itemMasterColumns }),
    };
  }
  const written = await writeItemToErp(site, prepared, { userId: actor?.erpUserId });
  formCache.delete(site); // its values join the lists
  try {
    await ensureSupplierPortalReady();
    await AuditLog.create({
      action: 'ITEM_CREATED', entity: 'ITEM', entityId: `${site}:${written.itemId}`, site,
      actor: actor?.email || actor?.name || null,
      after: { itemCode: written.itemCode, itemName: written.itemName, groupId: prepared.group.groupId, values: prepared.values },
      meta: { erpUserId: actor?.erpUserId ?? null },
    });
  } catch (err) {
    console.warn('[SP][item-create] audit log not written:', err.message);
  }
  return { ...written, groupId: prepared.group.groupId, groupName: prepared.group.name };
}
