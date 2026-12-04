import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CharacterCard } from '../../web/src/components/CharacterCard.tsx';
import { comparePilotCombatStats } from '../../web/src/pilot-combat.ts';
import type { CharacterStatus } from '../../web/src/api.ts';

const pilot = (kills: number | null, deaths = 0) => ({
  characterId: 123, name: 'Test Pilot', implantNames: [],
  kills, deaths, combatStatsUpdatedAt: 100_000,
} as unknown as CharacterStatus);

test('combat sorting is numeric and keeps unavailable pilots last in either direction', () => {
  const pilots = [pilot(null), pilot(100), pilot(9), pilot(0)];
  assert.deepEqual([...pilots].sort((a,b) => comparePilotCombatStats(a,b,'kills',true)).map(p => p.kills), [0,9,100,null]);
  assert.deepEqual([...pilots].sort((a,b) => comparePilotCombatStats(a,b,'kills',false)).map(p => p.kills), [100,9,0,null]);
  assert.ok(comparePilotCombatStats(pilot(0, 30), pilot(0, 8), 'deaths', true) > 0);
});

test('pilot rows render combat totals, explicit zero, unknown values and source freshness', () => {
  const render = (c: CharacterStatus) => renderToStaticMarkup(createElement(CharacterCard, {
    c, gridStyle: {}, bossFleetId: null, selected: false, onToggle() {}, onRemove() {}, onSetBoss() {},
  }));
  const known = render(pilot(1200));
  assert.match(known, /Kills<\/div><div class="value">1,200/);
  assert.match(known, /Deaths<\/div><div class="value">0/);
  assert.match(known, /zKillboard all-time/);
  assert.match(known, /Updated/);
  assert.match(render(pilot(null)), /Kills<\/div><div class="value">—/);
});
