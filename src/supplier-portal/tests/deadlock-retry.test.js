/**
 * A save chosen as a deadlock victim is tried again (5 Dec 2026: a Create PO
 * save lost to an ERP user saving at the same moment, error 1205). SQL Server
 * has already undone the victim's transaction, so another try is safe.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { retryOnDeadlock, isDeadlock } from '../db/mssql.js';

const deadlock = () => Object.assign(new Error('Transaction (Process ID 128) was deadlocked on lock resources with another process and has been chosen as the deadlock victim. Rerun the transaction.'), { number: 1205 });
const waits = [];
const wait = async (ms) => { waits.push(ms); };

test('the driver\'s deadlock error, either shape', () => {
  assert.equal(isDeadlock(deadlock()), true);
  assert.equal(isDeadlock({ originalError: { info: { number: 1205 } } }), true);
  assert.equal(isDeadlock(Object.assign(new Error('x'), { number: 2627 })), false);
  assert.equal(isDeadlock(null), false);
});

test('a deadlock is tried again and the second try\'s result returned', async () => {
  waits.length = 0;
  let tries = 0;
  const r = await retryOnDeadlock(async () => { tries += 1; if (tries < 3) throw deadlock(); return 'PO04291_26_27'; }, { retries: 3, wait });
  assert.equal(r, 'PO04291_26_27');
  assert.equal(tries, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 200 && waits[0] <= 500 && waits[1] >= 400 && waits[1] <= 1000, String(waits));
});

test('after 3 more tries the deadlock goes back to the buyer', async () => {
  let tries = 0;
  await assert.rejects(retryOnDeadlock(async () => { tries += 1; throw deadlock(); }, { retries: 3, wait }), /deadlock victim/);
  assert.equal(tries, 4);
});

test('any other error is not tried again', async () => {
  let tries = 0;
  await assert.rejects(retryOnDeadlock(async () => { tries += 1; throw new Error('Rate above the last paid'); }, { retries: 3, wait }), /Rate above/);
  assert.equal(tries, 1);
});
