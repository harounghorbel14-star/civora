import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { IamStaffDirectory } from './staff-directory';

const staff = { personId: 'p', tenantId: 't', tenantAdmin: false };
const units = [
  { id: 'north', parentId: null, kind: 'branch' as const, name: 'North', createdAt: new Date() },
  { id: 'north-a', parentId: 'north', kind: 'team' as const, name: 'North A', createdAt: new Date() },
  { id: 'north-b', parentId: 'north', kind: 'team' as const, name: 'North B', createdAt: new Date() },
  { id: 'south', parentId: null, kind: 'branch' as const, name: 'South', createdAt: new Date() },
];

describe('staff directory (public API for the case engine, P6-SEC2)', () => {
  it('a role in a branch holds in its teams; supervisor outranks member; nothing outside', async () => {
    const d = new IamStaffDirectory({
      myMemberships: async () => [{ unitId: 'north', kind: 'branch', name: 'North', role: 'member' }, { unitId: 'north-b', kind: 'team', name: 'North B', role: 'supervisor' }],
      listUnits: async () => units,
      unitRoleOf: async () => null,
    });
    assert.deepEqual(await d.memberships(staff), [
      { unitId: 'north', role: 'member' }, { unitId: 'north-a', role: 'member' }, { unitId: 'north-b', role: 'supervisor' },
    ]);
  });

  it('no membership: no unit; roles of others and units come from iam', async () => {
    const d = new IamStaffDirectory({
      myMemberships: async () => [],
      listUnits: async () => units,
      unitRoleOf: async (_s, person, unit) => (person === 'x' && unit === 'north-a' ? 'member' : person === 'y' ? 'owner' : null),
    });
    assert.deepEqual(await d.memberships(staff), []);
    assert.equal(await d.roleIn(staff, 'x', 'north-a'), 'member');
    assert.equal(await d.roleIn(staff, 'x', 'south'), null);
    assert.equal(await d.roleIn(staff, 'y', 'south'), null, 'an unknown role is no role');
    assert.equal(await d.unitExists(staff, 'south'), true);
    assert.equal(await d.unitExists(staff, 'elsewhere'), false);
  });
});
