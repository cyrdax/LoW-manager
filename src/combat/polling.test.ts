import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureCharacter, forgetCharacter, snapshotOne, startPolling } from '../polling/scheduler.ts';
import { bus } from '../polling/events.ts';
import type { CharacterRow } from '../types.ts';

const row = (id: number) => ({ character_id: id, character_name: 'Pilot', scopes: '', needs_reauth: 1, is_boss: 0 } as CharacterRow);

test('public stats update snapshots and SSE even when pilot needs ESI reauth', async () => {
  const pilot = row(900001);
  const stats = { kills: 18, deaths: 0, updatedAt: 123456 };
  startPolling({ characters: { listAll: () => [], getById: () => pilot }, combatStats: { getStats: async () => stats } });
  let update: unknown;
  const listener = (event: { characterId: number; kills?: number | null }) => { if (event.kills != null) update = event; };
  bus.on('status', listener);
  try {
    ensureCharacter(pilot);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(snapshotOne(pilot.character_id)?.kills, 18);
    assert.equal(snapshotOne(pilot.character_id)?.deaths, 0);
    assert.equal(snapshotOne(pilot.character_id)?.combatStatsUpdatedAt, 123456);
    assert.ok(update);
  } finally { forgetCharacter(pilot.character_id); bus.off('status', listener); }
});

test('removed pilots discard in-flight stats instead of publishing ghost updates', async () => {
  const pilot = row(900002);
  let finish!: (stats: { kills: number; deaths: number; updatedAt: number }) => void;
  startPolling({ characters: { listAll: () => [], getById: () => pilot }, combatStats: { getStats: () => new Promise(resolve => { finish = resolve; }) } });
  ensureCharacter(pilot);
  forgetCharacter(pilot.character_id);
  let updates = 0;
  const listener = () => { updates++; };
  bus.on('status', listener);
  try {
    finish({ kills: 20, deaths: 2, updatedAt: 456 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(snapshotOne(pilot.character_id), null);
    assert.equal(updates, 0);
  } finally { bus.off('status', listener); }
});
