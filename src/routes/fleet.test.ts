import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { registerFleetRoutes } from './fleet.ts';
import { setPilotAccessCharacterStore } from '../auth/pilot-access.ts';
import type { CharacterRow } from '../types.ts';

const boss = { character_id: 231005176, character_name: 'Wayne Kerr', user_id: 'user-a', is_boss: 1, needs_reauth: 0 } as CharacterRow;
const alt = { ...boss, character_id: 123, character_name: 'Alt', is_boss: 0 as const };
const fleet = { fleet_id: 1070312326618, fleet_boss_id: boss.character_id, role: 'squad_member' as const, wing_id: 2090812326618, squad_id: 3170612326618 };
const wings = [{ id: fleet.wing_id, name: 'Bench', squads: [{ id: fleet.squad_id, name: 'Waiting' }] }];
const user = { id: 'user-a', email: null, role: 'user' as const, status: 'active' as const };

function setup(options: { otherBoss?: boolean; failWings?: boolean } = {}) {
  const restore = setPilotAccessCharacterStore({
    listByUser: id => id === user.id ? [boss, alt] : [],
    listUsableByUser: () => [boss, alt], listIdsByUser: () => [boss.character_id],
    getOwned: (id, charId) => id === user.id ? [boss, alt].find(c => c.character_id === charId) : undefined,
    owns: (id, charId) => id === user.id && charId === boss.character_id,
  });
  const app = Fastify();
  let reads = 0;
  const writes: string[] = [];
  registerFleetRoutes(app, {
    currentUser: async () => user,
    fleetApi: {
      getCharacterFleet: async () => ({ ...fleet, fleet_boss_id: options.otherBoss ? 9 : boss.character_id }),
      getFleetWings: async () => { reads++; if (options.failWings) throw { status: 403, body: 'ESI denied access' }; return wings; },
      getFleetMembers: async () => [],
      inviteMember: async (_fleet, actor, payload) => { assert.equal(actor, boss.character_id); assert.equal(payload.character_id, alt.character_id); writes.push('invite'); },
      moveMember: async (_fleet, actor, member) => { assert.equal(actor, boss.character_id); assert.equal(member, alt.character_id); writes.push('move'); },
      kickMember: async () => { writes.push('kick'); },
    },
  });
  return { app, writes, reads: () => reads, close: async () => { await app.close(); restore(); } };
}

test('squad-member fleet boss receives named wings and squads', async () => {
  const fixture = setup();
  try {
    const res = await fixture.app.inject('/api/fleet/structure');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { fleet, wings });
    assert.equal(fixture.reads(), 1);
  } finally { await fixture.close(); }
});

test('squad-member fleet boss can load roster without moving to the FC position', async () => {
  const fixture = setup();
  try {
    const res = await fixture.app.inject('/api/fleet/roster');
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json().wings, wings);
    assert.deepEqual(res.json().members, []);
  } finally { await fixture.close(); }
});

test('different fleet owner is rejected and real ESI errors remain visible', async () => {
  let fixture = setup({ otherBoss: true });
  try {
    const res = await fixture.app.inject('/api/fleet/structure');
    assert.deepEqual(res.json().wings, []);
    assert.ok(res.json().error);
    assert.equal(fixture.reads(), 0);
  } finally { await fixture.close(); }
  fixture = setup({ failWings: true });
  try {
    const res = await fixture.app.inject('/api/fleet/structure');
    assert.match(res.json().error, /ESI denied access/);
  } finally { await fixture.close(); }
});


test('fleet boss in a squad can invite and move owned pilots using the boss token', async () => {
  const fixture = setup();
  try {
    const invite = await fixture.app.inject({ method: 'POST', url: '/api/fleet/invite-all', payload: { character_ids: [alt.character_id], wing_id: fleet.wing_id, squad_id: fleet.squad_id } });
    assert.equal(invite.statusCode, 200);
    assert.equal(invite.json().results[0].ok, true);
    const move = await fixture.app.inject({ method: 'POST', url: '/api/fleet/move', payload: { character_ids: [alt.character_id], wing_id: fleet.wing_id, squad_id: fleet.squad_id } });
    assert.equal(move.statusCode, 200);
    assert.equal(move.json().results[0].ok, true);
    assert.deepEqual(fixture.writes, ['invite', 'move']);
    const unowned = await fixture.app.inject({ method: 'POST', url: '/api/fleet/move', payload: { character_ids: [999], wing_id: fleet.wing_id, squad_id: fleet.squad_id } });
    assert.equal(unowned.json().results[0].error, 'character_not_owned');
    assert.deepEqual(fixture.writes, ['invite', 'move']);
  } finally { await fixture.close(); }
});
