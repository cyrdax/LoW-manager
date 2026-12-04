import assert from 'node:assert/strict';
import test from 'node:test';
import { hasFleetCommand } from './authority.ts';

test('fleet boss retains command authority while occupying a squad slot', () => {
  assert.equal(hasFleetCommand({ fleet_boss_id: 231005176, role: 'squad_member' }, 231005176), true);
});
test('a command position does not override a different known fleet boss', () => {
  assert.equal(hasFleetCommand({ fleet_boss_id: 9, role: 'fleet_commander' }, 8), false);
});
test('legacy responses without the boss marker retain the commander fallback', () => {
  assert.equal(hasFleetCommand({ role: 'fleet_commander' }, 8), true);
  assert.equal(hasFleetCommand({ role: 'squad_member' }, 8), false);
  assert.equal(hasFleetCommand(null, 8), false);
});
