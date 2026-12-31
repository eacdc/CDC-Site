import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveRoles } from '../middleware/auth.js';

/** Runs `fn` with SP_ERP_LOGIN_ROLES set (or deleted, for undefined), then restores it. */
function withRoles(value, fn) {
  const before = process.env.SP_ERP_LOGIN_ROLES;
  if (value === undefined) delete process.env.SP_ERP_LOGIN_ROLES;
  else process.env.SP_ERP_LOGIN_ROLES = value;
  try { return fn(); } finally {
    if (before === undefined) delete process.env.SP_ERP_LOGIN_ROLES;
    else process.env.SP_ERP_LOGIN_ROLES = before;
  }
}

test('Manu and Admin have full access, however the name is typed in the ERP', () => {
  withRoles(undefined, () => {
    for (const erpUserName of ['Manu', 'Admin', ' ADMIN ']) {
      const roles = effectiveRoles({ authSource: 'ERP', erpUserName, roles: ['STORE'] });
      assert.deepEqual(roles.sort(), ['APPROVER', 'BUYER', 'STORE'], erpUserName);
    }
  });
});

test('every other ERP user gets receiving only, including names that look close', () => {
  withRoles(undefined, () => {
    for (const erpUserName of ['Bikram', 'Manu Choudhury', 'Administrator', '', undefined]) {
      const roles = effectiveRoles({ authSource: 'ERP', erpUserName, roles: ['VIEWER'] });
      assert.deepEqual(roles.sort(), ['STORE', 'VIEWER'], String(erpUserName));
    }
  });
});

test('the env var cannot hand approving to everyone, nor take it from Manu and Admin', () => {
  withRoles('STORE,APPROVER,ADMIN', () => {
    assert.deepEqual(effectiveRoles({ authSource: 'ERP', erpUserName: 'Bikram', roles: [] }), ['STORE']);
  });
  withRoles('STORE', () => {
    assert.ok(effectiveRoles({ authSource: 'ERP', erpUserName: 'Manu', roles: [] }).includes('APPROVER'));
  });
});

test('a password account named like a full-access ERP user gets nothing from the name', () => {
  assert.deepEqual(effectiveRoles({ authSource: 'LOCAL', erpUserName: 'Admin', roles: ['VIEWER'] }), ['VIEWER']);
});

test('password accounts keep exactly the roles granted on them', () => {
  withRoles(undefined, () => {
    assert.deepEqual(effectiveRoles({ roles: ['BUYER'] }), ['BUYER']);
    assert.deepEqual(effectiveRoles({ authSource: 'PASSWORD', roles: [] }), []);
  });
});
