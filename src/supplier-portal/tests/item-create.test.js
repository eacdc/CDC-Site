/**
 * A new ItemMaster item, against items the ERP's own screen made on
 * 1-3 Dec 2026: P03217 (paper), R01504 (reel), S00645 (carton).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { itemName, itemDescription, itemCode, withCalculated, itemRows } from '../services/item-create.js';

const f = (name, extra = {}) => ({ name, label: name, kind: 'text', numeric: false, required: false, hidden: false,
  calculated: false, unit: '', options: [], free: true, copies: [], initial: '', ...extra });
const num = (name, extra = {}) => f(name, { numeric: true, ...extra });

// Group 14 as ItemGroupFieldMaster has it, in draw order.
const PAPER = {
  groupId: 14, name: 'PAPER', prefix: 'P', subGroupId: 0,
  nameFormula: ['Quality', 'GSM', 'Manufecturer', 'CertificationType', 'ItemSize'],
  descriptionFormula: ['Quality', 'GSM', 'Manufecturer', 'CertificationType', 'SizeW', 'SizeL', 'Caliper'],
  uniqueBy: ['Quality', 'GSM', 'Manufecturer', 'CertificationType', 'Caliper', 'SizeW', 'SizeL', 'StockCategory'],
  fields: [
    f('Quality'), f('PaperGroup'), num('GSM'), f('Manufecturer'), f('Finish'), f('ManufecturerItemCode'),
    num('Caliper'), num('SizeW'), num('SizeL'), f('PurchaseUnit'), num('PurchaseRate'), num('PurchaseOrderQuantity'),
    f('ShelfLife'), f('EstimationUnit'), num('EstimationRate'), f('StockUnit'), num('MinimumStockQty'),
    f('IsStandardItem', { kind: 'checkbox' }), f('IsRegularItem', { kind: 'checkbox' }), f('PackingType'),
    num('UnitPerPacking'), num('WtPerPacking', { calculated: true }), f('ItemSize', { calculated: true }),
    f('ProductHSNID', { kind: 'hsn' }), num('LeadTime'), f('StockRefCode'), num('GSTPercentage'),
    num('ProductHSNName', { calculated: true }), f('CertificationType'),
  ],
};

const REEL = {
  groupId: 2, name: 'REEL', prefix: 'R', subGroupId: -2,
  nameFormula: ['BF', 'Quality', 'GSM', 'Manufecturer', 'CertificationType', 'SizeW'],
  descriptionFormula: ['BF', 'Quality', 'GSM', 'Manufecturer', 'CertificationType', 'SizeW'],
  uniqueBy: ['BF', 'Quality', 'GSM', 'Manufecturer', 'CertificationType', 'SizeW', 'Caliper'],
  fields: [
    num('BF'), f('Quality'), f('PaperGroup'), num('GSM', { unit: 'GSM' }), num('Caliper', { unit: 'mm' }),
    f('Manufecturer'), f('ManufecturerItemCode'), f('Finish'), num('SizeW', { unit: 'mm' }), num('ShelfLife'),
    f('PurchaseUnit'), num('PurchaseRate'), num('PurchaseOrderQuantity'), f('EstimationUnit'), num('EstimationRate'),
    f('StockUnit'), num('MinimumStockQty'), f('StockCategory'),
    f('IsStandardItem', { kind: 'checkbox' }), f('IsRegularItem', { kind: 'checkbox' }),
    f('ProductHSNID', { kind: 'hsn' }), num('ProductHSNName', { calculated: true }), f('LeadTime'),
    num('GSTPercentage'), f('CertificationType'),
  ],
};

const COLUMNS = ['ItemGroupID', 'ItemCode', 'MaxItemNo', 'ItemCodePrefix', 'ItemName', 'ItemDescription', 'ItemType',
  'ItemSubGroupID', 'ISItemActive', 'TallyItemName', 'ConversionFactor', 'CompanyID', 'UserID', 'FYear', 'CreatedBy',
  'CreatedDate', 'Quality', 'GSM', 'Manufecturer', 'Finish', 'ManufecturerItemCode', 'Caliper', 'SizeW', 'SizeL',
  'PurchaseUnit', 'PurchaseRate', 'PurchaseOrderQuantity', 'ShelfLife', 'EstimationUnit', 'EstimationRate', 'StockUnit',
  'MinimumStockQty', 'IsStandardItem', 'IsRegularItem', 'PackingType', 'UnitPerPacking', 'WtPerPacking', 'ItemSize',
  'ProductHSNID', 'LeadTime', 'StockRefCode', 'GSTPercentage', 'CertificationType', 'PaperGroup', 'BF', 'StockCategory']
  .map((name) => ({
    name,
    type: /^(Item(Name|Description|Type|Code|CodePrefix|Size)|Quality|Manufecturer.*|Finish|.*Unit|PackingType|StockRefCode|CertificationType|PaperGroup|StockCategory|FYear|TallyItemName)$/.test(name)
      ? 'nvarchar' : /^(IS|Is)/.test(name) ? 'bit' : name === 'CreatedDate' ? 'datetime' : 'real',
  }));

test('item code: prefix and five digits', () => {
  assert.equal(itemCode('P', 3218), 'P03218');
  assert.equal(itemCode('RM', 422), 'RM00422');
  assert.equal(itemCode('R', 1504), 'R01504');
});

test('paper: name, size, packet weight as P03217', () => {
  const v = withCalculated(PAPER, {
    Quality: 'Cashmera Cream', GSM: '100', Manufecturer: 'Cordenons', CertificationType: 'NONE',
    SizeW: '635', SizeL: '915', Caliper: '0.8', UnitPerPacking: '100', ProductHSNID: '116',
  });
  assert.equal(v.ItemSize, '635 X 915');
  assert.equal(v.WtPerPacking, '5.81025');
  assert.equal(v.ProductHSNName, '116');
  assert.equal(itemName(PAPER, v), 'Cashmera Cream, 100 GSM, Cordenons, NONE, 635 X 915 MM');
  assert.equal(itemDescription(PAPER, v),
    'Quality:Cashmera Cream, GSM:100, Manufecturer:Cordenons, CertificationType:NONE, SizeW:635, SizeL:915, Caliper:0.8');
});

test('reel: BF 0 and the units from the field list, as R01504', () => {
  const v = { BF: '0', Quality: 'CBB', GSM: '300', Manufecturer: 'ITC', CertificationType: 'NONE', SizeW: '800' };
  assert.equal(itemName(REEL, v), '0, CBB, 300 GSM, ITC, NONE, 800 mm');
  assert.equal(itemDescription(REEL, v), 'BF:0, Quality:CBB, GSM:300, Manufecturer:ITC, CertificationType:NONE, SizeW:800');
});

test('carton: the "x" units, as S00645', () => {
  const CARTON = {
    nameFormula: ['Quality', 'SizeL', 'SizeW', 'SizeH', 'NoOfPly', 'ManufecturerItemCode'],
    fields: [f('Quality'), num('SizeL', { unit: 'x' }), num('SizeW', { unit: 'x' }), num('SizeH'), num('NoOfPly', { unit: 'Ply' }), f('ManufecturerItemCode')],
  };
  assert.equal(itemName(CARTON, { Quality: '5 PLY CORRUGATED BOX 460 X 250 X 350 MM', SizeL: '16.93', SizeW: '11.81', SizeH: '8.66', NoOfPly: '5', ManufecturerItemCode: '' }),
    '5 PLY CORRUGATED BOX 460 X 250 X 350 MM, 16.93 x, 11.81 x, 8.66, 5 Ply');
});

test('unit copies fill only blank fields', () => {
  const G = { fields: [f('PurchaseUnit', { copies: [{ to: 'EstimationUnit', from: 'PurchaseUnit' }, { to: 'StockUnit', from: 'PurchaseUnit' }] }), f('EstimationUnit'), f('StockUnit')] };
  assert.deepEqual(withCalculated(G, { PurchaseUnit: 'Kg', EstimationUnit: '', StockUnit: 'Nos' }),
    { PurchaseUnit: 'Kg', EstimationUnit: 'Kg', StockUnit: 'Nos' });
});

test('rows: ItemMaster as P03217, details one per field plus ISItemActive, in draw order', () => {
  const values = withCalculated(PAPER, {
    Quality: 'Cashmera Cream', PaperGroup: 'Paper', GSM: '100', Manufecturer: 'Cordenons', Finish: 'None',
    ManufecturerItemCode: '', Caliper: '0.8', SizeW: '635', SizeL: '915', PurchaseUnit: 'Sheet', PurchaseRate: '25',
    PurchaseOrderQuantity: '0', ShelfLife: '0', EstimationUnit: 'Sheet', EstimationRate: '25', StockUnit: 'Sheet',
    MinimumStockQty: '0', IsStandardItem: 'False', IsRegularItem: 'True', PackingType: 'PKT', UnitPerPacking: '100',
    ProductHSNID: '116', LeadTime: '0', StockRefCode: '', GSTPercentage: '18', CertificationType: 'NONE',
  });
  const prepared = { group: PAPER, values, name: itemName(PAPER, values), description: itemDescription(PAPER, values) };
  const now = new Date('2026-12-03T12:15:14Z');
  const { item, details } = itemRows(prepared, { userId: 2, fYear: '2026-2027', now, columns: COLUMNS });

  assert.equal(item.ItemType, 'PAPER');
  assert.equal(item.ItemSubGroupID, 0);
  assert.equal(item.ItemCodePrefix, 'P');
  assert.equal(item.ItemSize, '635 X 915');
  assert.equal(item.WtPerPacking, 5.81025);
  assert.equal(item.ProductHSNID, 116);
  assert.equal(item.GSTPercentage, 18);
  assert.equal(item.IsRegularItem, 1);
  assert.equal(item.IsStandardItem, 0);
  assert.equal(item.ShelfLife, 0);
  assert.equal(item.ConversionFactor, 0);
  assert.equal('PaperGroup' in item, false, 'the ERP leaves PaperGroup off ItemMaster');
  assert.equal('ProductHSNName' in item, false);

  assert.equal(details.length, 30);
  assert.deepEqual(details[0], { ...details[0], FieldName: 'ISItemActive', FieldValue: 'True', SequenceNo: 0 });
  const byName = Object.fromEntries(details.map((d) => [d.FieldName, d]));
  assert.equal(byName.Quality.SequenceNo, 1);
  assert.equal(byName.CertificationType.SequenceNo, 29);
  assert.equal(byName.PaperGroup.FieldValue, 'Paper');
  assert.equal(byName.WtPerPacking.FieldValue, '5.81025');
  assert.equal(byName.ItemSize.FieldValue, '635 X 915');
  assert.equal(byName.ProductHSNName.FieldValue, '116');
  assert.equal(byName.IsRegularItem.FieldValue, 'True');
  assert.equal(byName.ManufecturerItemCode.FieldValue, '');
  assert.equal(byName.Caliper.FieldValue, '0.8');
  assert.equal(byName.Quality.ParentFieldName, 'Quality');
  assert.equal(byName.Quality.ParentFieldValue, 'Cashmera Cream');
  assert.equal(byName.Quality.IsActive, 0);
});

test('reel rows: ItemType is the group name, sub group as the group latest item', () => {
  const values = { BF: '0', Quality: 'CBB', GSM: '300', Manufecturer: 'ITC', CertificationType: 'NONE', SizeW: '800',
    PurchaseUnit: 'KG', StockUnit: 'Kg', EstimationUnit: 'Kg', ShelfLife: '365', ProductHSNID: '116' };
  const prepared = { group: REEL, values, name: itemName(REEL, values), description: itemDescription(REEL, values) };
  const { item, details } = itemRows(prepared, { userId: 9, fYear: '2026-2027', now: new Date(), columns: COLUMNS });
  assert.equal(item.ItemType, 'REEL');
  assert.equal(item.ItemSubGroupID, -2);
  assert.equal(item.ItemName, '0, CBB, 300 GSM, ITC, NONE, 800 mm');
  assert.equal(item.ShelfLife, 365);
  assert.equal(details.length, 26);
  assert.equal(details.find((d) => d.FieldName === 'BF').FieldValue, '0');
  assert.equal(details.find((d) => d.FieldName === 'GSTPercentage').SequenceNo, 24);
});
