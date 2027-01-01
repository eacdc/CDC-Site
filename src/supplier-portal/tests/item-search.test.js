/**
 * Add item searches the whole item master by words and by the filters under
 * the headings (1 Jan 2027: R00802, a 850 mm Maplitho 58 GSM reel last bought
 * in March, did not show for quality "map", GSM 58, length 850).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { itemWhere, searchWords, numberFilter, likeText } from '../services/item-search.js';

const values = (r) => Object.values(r.params).map((p) => p.value);

test('the search box is words, and a size in any spelling is one word', () => {
  assert.deepEqual(searchWords(' FBB  230 '), ['FBB', '230']);
  assert.deepEqual(searchWords('Gloss Art, 128 GSM, 585 X 915 MM'), ['Gloss', 'Art', '128', 'GSM', '585x915', 'MM']);
  assert.deepEqual(searchWords('584.2 x914.4'), ['584.2x914.4']);
  assert.deepEqual(searchWords(''), []);
});

test('number filters as the screen reads them', () => {
  assert.deepEqual(numberFilter('58'), { op: '=', value: 58 });
  assert.deepEqual(numberFilter(' >= 1,000 '), { op: '>=', value: 1000 });
  assert.deepEqual(numberFilter('100-200'), { op: 'between', value: 100, to: 200 });
  for (const t of ['', 'abc', '>', '1; DROP', '--']) assert.equal(numberFilter(t), null, t);
});

test('nothing typed is no condition', () => {
  assert.deepEqual(itemWhere('', {}), { where: [], params: {} });
  assert.deepEqual(itemWhere('  ', { gsm: '', quality: ' ', rate: '< 80', unknown: 'x' }).where, []);
});

test('quality map, GSM 58, length 850: sheets by length, and reels by width', () => {
  const r = itemWhere('', { quality: 'map', gsm: '58', sizeL: '850' });
  assert.equal(r.where.length, 3);
  assert.match(r.where[2], /ItemGroupID <> 2 AND ABS\(TRY_CONVERT\(FLOAT, IM\.SizeL\) - @f2\).* OR \(IM\.ItemGroupID = 2 AND ABS\(TRY_CONVERT\(FLOAT, IM\.SizeW\) - @f2\)/);
  assert.deepEqual(values(r), ['%map%', 58, 850]);
});

test('with a width typed too, a length is a sheet length only', () => {
  const r = itemWhere('', { sizeW: '578', sizeL: '850' });
  assert.doesNotMatch(r.where[1], /ItemGroupID = 2/);
  assert.deepEqual(values(r), [578, 850]);
});

test('every word must match; a size also matches the sizes either way round; a lone number the ItemID', () => {
  const r = itemWhere('gloss 585x915');
  assert.equal(r.where.length, 2);
  assert.match(r.where[1], /SizeW.*SizeL.*SizeW.*SizeL/);
  assert.deepEqual(values(r), ['%gloss%', '%585x915%', 585, 915]);
  assert.match(itemWhere('8631').where[0], /IM\.ItemID = @f1/);
  assert.doesNotMatch(itemWhere('gloss 8631').where.join(), /IM\.ItemID =/);
});

test('what is typed only ever reaches SQL as a parameter', () => {
  const nasty = "x' OR 1=1 --";
  const r = itemWhere(nasty, { quality: nasty, mill: nasty, itemCode: nasty, gsm: nasty, sizeL: nasty });
  assert.doesNotMatch(r.where.join(' '), /1=1|'/);
  assert.equal(likeText('50%_[a]'), '%50[%][_][[]a]%');
});
