import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { createSqliteAssetSnapshotStore, migrateAssetSnapshotsDb } from '../assets/store.ts';
import { migrateCharactersDb } from '../characters/store.ts';
import { ASSET_STALE_MS, type AssetSnapshot } from '../assets/types.ts';
import { buildTopologyFromSystems } from '../contracts/map.ts';
import { registerAssetsRoutes } from './assets.ts';

function testStore() {
  const db = new Database(':memory:');
  migrateCharactersDb(db);
  migrateAssetSnapshotsDb(db);
  const insertCharacter = db.prepare(`
    INSERT INTO characters (
      character_id, user_id, character_name, owner_hash, scopes, refresh_token,
      access_token, access_token_expires_at, added_at, needs_reauth, is_boss
    ) VALUES (?, ?, ?, 'owner', '', 'refresh', NULL, NULL, 1, 0, 0)
  `);
  insertCharacter.run(123, 'user-a', 'Asset Pilot');
  insertCharacter.run(124, 'user-a', 'Missing Scope');
  insertCharacter.run(125, 'user-a', 'Needs Re-auth');
  insertCharacter.run(456, 'user-b', 'Other Pilot');
  return createSqliteAssetSnapshotStore(db);
}

const userA = { id: 'user-a', email: null, role: 'user' as const, status: 'active' as const };
const pilot = {
  character_id: 123,
  user_id: 'user-a',
  character_name: 'Asset Pilot',
  owner_hash: 'owner',
  scopes: 'esi-assets.read_assets.v1',
  refresh_token: 'refresh',
  access_token: null,
  access_token_expires_at: null,
  added_at: 1,
  needs_reauth: 0 as const,
  is_boss: 0 as const,
};

const missingScopePilot = { ...pilot, character_id: 124, character_name: 'Missing Scope', scopes: '' };
const needsReauthPilot = { ...pilot, character_id: 125, character_name: 'Needs Re-auth', needs_reauth: 1 as const };

test('assets routes reject unauthenticated requests without executing dependencies', async () => {
  for (const request of [
    { method: 'GET' as const, url: '/api/assets' },
    { method: 'GET' as const, url: '/api/assets/jumps?origin=30000142' },
    { method: 'POST' as const, url: '/api/assets/refresh' },
    { method: 'POST' as const, url: '/api/assets/characters/123/refresh' },
  ]) {
    const app = Fastify();
    let dependencyCalls = 0;
    const unexpected = async () => {
      dependencyCalls++;
      throw new Error('unauthenticated request must not execute dependencies');
    };
    registerAssetsRoutes(app, {
      currentUser: async () => null,
      store: {
        listSnapshots: unexpected,
        replaceSnapshot: unexpected,
        recordPilotStatus: unexpected,
        deleteForUser: unexpected,
      },
      characters: { listByUser: unexpected, listUsableByUser: unexpected, getOwned: unexpected },
      refreshPilot: unexpected,
      refreshAll: unexpected,
    });

    const res = await app.inject(request);
    assert.equal(res.statusCode, 401, `${request.method} ${request.url}`);
    assert.equal(dependencyCalls, 0, `${request.method} ${request.url}`);
  }
});

test('asset jump counts use shortest stargate routes for owned snapshot locations', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const store = testStore();
  const snapshot = snapshotFor(123, 'Asset Pilot');
  const location = { ...structureLocation(9000), status: 'resolved' as const };
  snapshot.locations = [
    { ...location, locationId: 60003760, rawLocationId: 60003760, type: 'station' },
    { ...location, locationId: 9001, rawLocationId: 9001, name: 'Citadel', systemId: 30000143 },
    { ...location, locationId: 9002, rawLocationId: 9002, name: 'Freeport', systemName: 'Old Man Star' },
    { ...location, locationId: 9003, rawLocationId: 9003, name: 'Disconnected', systemId: 30000144 },
    { ...location, locationId: 9004, rawLocationId: 9004, name: 'Unknown', systemName: null, status: 'unresolved' },
  ];
  store.replaceSnapshot('user-a', snapshot);
  const other = snapshotFor(456, 'Other Pilot');
  other.locations = [{ ...location, locationId: 9005, rawLocationId: 9005, systemName: 'Jita' }];
  store.replaceSnapshot('user-b', other);
  const system = (systemId: number, name: string, neighbors: number[]) => ({
    systemId, name, neighbors, regionId: 1, regionName: 'Region',
  });
  const topology = buildTopologyFromSystems([
    system(30000142, 'Jita', [30000143]),
    system(30000143, 'Perimeter', [30000142, 30000145]),
    system(30000144, 'Disconnected', []),
    system(30000145, 'OldManStar', [30000143]),
  ], [{ stationId: 60003760, stationName: 'Jita IV Station', solarSystemId: 30000142 }]);
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters: { listByUser: async () => [pilot], listUsableByUser: async () => [], getOwned: async () => undefined },
    structureNames: { getName: async () => null, setName: async () => undefined },
    loadTopology: () => topology,
  });

  const result = await app.inject('/api/assets/jumps?origin=30000142');
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json(), { jumps: { 60003760: 0, 9001: 1, 9002: 2 } });
  assert.equal((await app.inject('/api/assets/jumps?origin=wrong')).statusCode, 400);
  assert.equal((await app.inject('/api/assets/jumps?origin=30000146')).statusCode, 404);
});

test('GET /api/assets merges authenticated pilots with cached snapshots and read-only placeholders', async () => {
  const store = testStore();
  store.recordPilotStatus('user-a', 123, 'Asset Pilot', 'Needs refresh', null, 1);
  store.recordPilotStatus('user-b', 456, 'Other Pilot', 'Needs refresh', null, 1);
  const listByUserCalls: string[] = [];
  const app = Fastify();
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters: {
      listByUser: async userId => {
        listByUserCalls.push(userId);
        return [pilot, missingScopePilot, needsReauthPilot];
      },
      listUsableByUser: async () => [],
      getOwned: async () => undefined,
    },
    now: () => 1,
    refreshPilot: async () => {
      throw new Error('GET must not refresh assets');
    },
    refreshAll: async () => {
      throw new Error('GET must not refresh assets');
    },
  });

  const res = await app.inject({ method: 'GET', url: '/api/assets' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(listByUserCalls, ['user-a']);
  assert.deepEqual(body.pilots.map((snapshot: ReturnType<typeof snapshotFor>) => [
    snapshot.pilot.characterId,
    snapshot.pilot.status,
  ]), [
    [123, 'Needs refresh'],
    [124, 'Missing asset scope'],
    [125, 'Needs re-auth'],
  ]);
  assert.equal(body.dashboard.pilots.length, 3);
});

test('GET /api/assets overlays current authorization status on cached snapshots', async () => {
  const store = testStore();
  const missingScopeSnapshot = snapshotFor(124, 'Cached Missing Scope');
  missingScopeSnapshot.pilot.error = 'obsolete ESI failure';
  const needsReauthSnapshot = snapshotFor(125, 'Cached Needs Re-auth');
  needsReauthSnapshot.pilot.error = 'obsolete ESI failure';
  missingScopeSnapshot.pilot.lastRefreshedAt = 42;
  missingScopeSnapshot.pilot.totalValue = 123;
  missingScopeSnapshot.locations = [{
    locationId: 9001,
    name: 'Cached location',
    type: 'station',
    status: 'resolved',
    rawLocationId: 9001,
    assets: [],
    itemCount: 0,
    stackCount: 0,
    pricedValue: 0,
    totalValue: 0,
    unpricedStacks: 0,
  }];
  missingScopeSnapshot.categories = [{
    key: 'other',
    label: 'Other',
    itemCount: 1,
    stackCount: 1,
    pricedValue: 123,
    totalValue: 123,
    unpricedStacks: 0,
  }];
  needsReauthSnapshot.pilot.lastRefreshedAt = 43;
  store.replaceSnapshot('user-a', missingScopeSnapshot);
  store.replaceSnapshot('user-a', needsReauthSnapshot);

  const app = Fastify();
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters: {
      listByUser: async () => [missingScopePilot, needsReauthPilot],
      listUsableByUser: async () => [],
      getOwned: async () => undefined,
    },
    now: () => 1,
  });

  const res = await app.inject({ method: 'GET', url: '/api/assets' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(body.pilots.map((snapshot: ReturnType<typeof snapshotFor>) => [
    snapshot.pilot.characterId,
    snapshot.pilot.status,
  ]), [
    [124, 'Missing asset scope'],
    [125, 'Needs re-auth'],
  ]);
  assert.equal(body.pilots[0].pilot.lastRefreshedAt, 42);
  assert.equal(body.pilots[0].pilot.totalValue, 123);
  assert.deepEqual(body.pilots[0].locations, missingScopeSnapshot.locations);
  assert.deepEqual(body.pilots[0].categories, missingScopeSnapshot.categories);
  assert.equal(body.pilots[0].pilot.error, null);
  assert.equal(body.pilots[1].pilot.error, null);
});

test('GET /api/assets restores cached missing-scope snapshots after asset scope is granted', async () => {
  const store = testStore();
  const snapshot = snapshotFor(124, 'Cached Missing Scope');
  snapshot.pilot.status = 'Missing asset scope';
  snapshot.pilot.error = 'asset scope missing';
  snapshot.pilot.lastRefreshedAt = null;
  snapshot.pilot.totalValue = 456;
  snapshot.locations = [{
    locationId: 9002,
    name: 'Restored location',
    type: 'station',
    status: 'resolved',
    rawLocationId: 9002,
    assets: [],
    itemCount: 1,
    stackCount: 1,
    pricedValue: 456,
    totalValue: 456,
    unpricedStacks: 0,
  }];
  store.replaceSnapshot('user-a', snapshot);

  const app = Fastify();
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters: {
      listByUser: async () => [{ ...missingScopePilot, scopes: 'esi-assets.read_assets.v1' }],
      listUsableByUser: async () => [],
      getOwned: async () => undefined,
    },
  });

  const res = await app.inject({ method: 'GET', url: '/api/assets' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.pilots[0].pilot.status, 'Needs refresh');
  assert.equal(body.pilots[0].pilot.error, null);
  assert.equal(body.pilots[0].pilot.lastRefreshedAt, null);
  assert.equal(body.pilots[0].pilot.totalValue, 456);
  assert.deepEqual(body.pilots[0].locations, snapshot.locations);
});

test('GET /api/assets restores cached reauth snapshots after reauthentication', async () => {
  const store = testStore();
  const now = 100_000;
  const snapshot = snapshotFor(125, 'Cached Needs Re-auth');
  snapshot.pilot.status = 'Needs re-auth';
  snapshot.pilot.error = 'token expired';
  snapshot.pilot.lastRefreshedAt = now - 1_000;
  snapshot.pilot.totalValue = 789;
  store.replaceSnapshot('user-a', snapshot);

  const app = Fastify();
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    now: () => now,
    characters: {
      listByUser: async () => [{ ...needsReauthPilot, needs_reauth: 0, scopes: 'esi-assets.read_assets.v1' }],
      listUsableByUser: async () => [],
      getOwned: async () => undefined,
    },
  });

  const res = await app.inject({ method: 'GET', url: '/api/assets' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.pilots[0].pilot.status, 'Ready');
  assert.equal(body.pilots[0].pilot.error, null);
  assert.equal(body.pilots[0].pilot.lastRefreshedAt, now - 1_000);
  assert.equal(body.pilots[0].pilot.totalValue, 789);
});

test('GET /api/assets restores stale cached authorization snapshots as stale after reauthorization', async () => {
  const store = testStore();
  const now = 100_000;
  const snapshot = snapshotFor(124, 'Cached Missing Scope');
  snapshot.pilot.status = 'Missing asset scope';
  snapshot.pilot.error = 'asset scope missing';
  snapshot.pilot.lastRefreshedAt = now - ASSET_STALE_MS - 1;
  snapshot.pilot.totalValue = 456;
  store.replaceSnapshot('user-a', snapshot);

  const app = Fastify();
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    now: () => now,
    characters: {
      listByUser: async () => [{ ...missingScopePilot, scopes: 'esi-assets.read_assets.v1' }],
      listUsableByUser: async () => [],
      getOwned: async () => undefined,
    },
  });

  const res = await app.inject({ method: 'GET', url: '/api/assets' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.pilots[0].pilot.status, 'Stale');
  assert.equal(body.pilots[0].pilot.error, null);
  assert.equal(body.pilots[0].pilot.lastRefreshedAt, now - ASSET_STALE_MS - 1);
  assert.equal(body.pilots[0].pilot.totalValue, 456);
});

test('GET /api/assets explains unresolved structures when the structure scope is missing', async () => {
  const store = testStore();
  const snapshot = snapshotFor(123, 'Asset Pilot');
  snapshot.locations = [{
    locationId: 1_046_326_100_288,
    name: 'Unknown structure 1046326100288',
    type: 'structure',
    status: 'unresolved',
    rawLocationId: 1_046_326_100_288,
    assets: [],
    itemCount: 1,
    stackCount: 1,
    pricedValue: 10,
    totalValue: 10,
    unpricedStacks: 0,
  }];
  store.replaceSnapshot('user-a', snapshot);

  const app = Fastify();
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters: {
      listByUser: async () => [pilot],
      listUsableByUser: async () => [],
      getOwned: async () => undefined,
    },
  });

  const res = await app.inject({ method: 'GET', url: '/api/assets' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.match(body.pilots[0].pilot.error, /structure scope/i);
  assert.match(body.pilots[0].locations[0].hint, /Re-auth/i);
});

test('GET /api/assets applies globally cached structure labels to unresolved locations', async () => {
  const store = testStore();
  const snapshot = snapshotFor(123, 'Asset Pilot');
  snapshot.locations = [structureLocation(1_046_326_100_288)];
  store.replaceSnapshot('user-a', snapshot);

  const app = Fastify();
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters: {
      listByUser: async () => [pilot],
      listUsableByUser: async () => [],
      getOwned: async () => undefined,
    },
    structureNames: {
      getName: async (category, id) => category === 'structure' && id === 1_046_326_100_288 ? 'Taff Hub - Freeport' : null,
      setName: async () => undefined,
    },
  });

  const res = await app.inject({ method: 'GET', url: '/api/assets' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.pilots[0].locations[0].name, 'Taff Hub - Freeport');
  assert.equal(body.pilots[0].locations[0].status, 'resolved');
  assert.equal(body.pilots[0].locations[0].hint, null);
});

test('POST /api/assets/structures/:id/label stores a manual global structure label', async () => {
  const labels = new Map<string, string>();
  const app = Fastify();
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store: testStore(),
    characters: {
      listByUser: async () => [pilot],
      listUsableByUser: async () => [],
      getOwned: async () => undefined,
    },
    structureNames: {
      getName: async (category, id) => labels.get(`${category}:${id}`) ?? null,
      setName: async (category, id, name) => { labels.set(`${category}:${id}`, name); },
    },
  });

  const res = await app.inject({
    method: 'POST',
    url: '/api/assets/structures/1046326100288/label',
    payload: { name: 'Taff Hub - Freeport' },
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, structureId: 1_046_326_100_288, name: 'Taff Hub - Freeport' });
  assert.equal(labels.get('structure:1046326100288'), 'Taff Hub - Freeport');
});

test('POST /api/assets/structures/:id/label validates structure ids and labels', async () => {
  for (const request of [
    { url: '/api/assets/structures/123/label', payload: { name: 'Too small' }, error: 'invalid_structure_id' },
    { url: '/api/assets/structures/1046326100288/label', payload: { name: '' }, error: 'invalid_structure_label' },
    { url: '/api/assets/structures/1046326100288/label', payload: { name: 'x'.repeat(121) }, error: 'invalid_structure_label' },
  ]) {
    const app = Fastify();
    registerAssetsRoutes(app, {
      currentUser: async () => userA,
      store: testStore(),
      characters: {
        listByUser: async () => [pilot],
        listUsableByUser: async () => [],
        getOwned: async () => undefined,
      },
      structureNames: {
        getName: async () => null,
        setName: async () => { throw new Error('invalid input must not write labels'); },
      },
    });

    const res = await app.inject({ method: 'POST', url: request.url, payload: request.payload });
    assert.equal(res.statusCode, 400, request.url);
    assert.deepEqual(JSON.parse(res.body), { error: request.error }, request.url);
  }
});

test('POST /api/assets/characters/:id/refresh scopes refresh to owned pilot', async () => {
  const app = Fastify();
  let refreshed = 0;
  const getOwnedCalls: Array<[string, number]> = [];
  const listUsableByUserCalls: string[] = [];
  const characters = {
    listByUser: async () => [pilot],
    listUsableByUser: async (userId: string) => {
      listUsableByUserCalls.push(userId);
      return [pilot, { ...pilot, character_id: 222, character_name: 'Structure Resolver' }];
    },
    getOwned: async (userId: string, id: number) => {
      getOwnedCalls.push([userId, id]);
      return id === 123 ? pilot : undefined;
    },
  };
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store: testStore(),
    characters,
    refreshPilot: async input => {
      refreshed++;
      assert.equal(input.characterStore, characters);
      assert.deepEqual(input.structureCharacterIds, [123, 222]);
      return snapshotFor(input.character.character_id, input.character.character_name);
    },
  });

  const ok = await app.inject({ method: 'POST', url: '/api/assets/characters/123/refresh' });
  assert.equal(ok.statusCode, 200);
  assert.equal(refreshed, 1);
  assert.deepEqual(getOwnedCalls, [['user-a', 123]]);
  assert.deepEqual(listUsableByUserCalls, ['user-a']);

  const missing = await app.inject({ method: 'POST', url: '/api/assets/characters/456/refresh' });
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(getOwnedCalls, [['user-a', 123], ['user-a', 456]]);
});

test('POST /api/assets/characters/:id/refresh summarizes the complete authorization-aware roster', async () => {
  const store = testStore();
  store.replaceSnapshot('user-a', snapshotFor(124, 'Cached Missing Scope'));
  store.replaceSnapshot('user-b', snapshotFor(456, 'Other Pilot'));
  const refreshedSnapshot = snapshotFor(123, 'Asset Pilot');
  const listByUserCalls: string[] = [];
  const refreshUserIds: string[] = [];
  const app = Fastify();
  const characters = {
    listByUser: async (userId: string) => {
      listByUserCalls.push(userId);
      return [pilot, missingScopePilot, needsReauthPilot];
    },
    listUsableByUser: async () => [],
    getOwned: async () => pilot,
  };
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters,
    now: () => 1,
    refreshPilot: async input => {
      refreshUserIds.push(input.userId);
      assert.equal(input.userId, 'user-a');
      store.replaceSnapshot('user-a', refreshedSnapshot);
      return input.character.character_id === 123 ? refreshedSnapshot : snapshotFor(0, 'Unexpected');
    },
  });

  const res = await app.inject({ method: 'POST', url: '/api/assets/characters/123/refresh' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(listByUserCalls, ['user-a']);
  assert.deepEqual(refreshUserIds, ['user-a']);
  assert.deepEqual(body.snapshot, refreshedSnapshot);
  assert.equal(body.snapshot.pilot.characterId, 123);
  assert.deepEqual(body.dashboard.pilots.map((summary: { characterId: number; status: string }) => [
    summary.characterId,
    summary.status,
  ]), [
    [123, 'Ready'],
    [124, 'Missing asset scope'],
    [125, 'Needs re-auth'],
  ]);
  assert.deepEqual(body.pilots.map((rosterSnapshot: AssetSnapshot) => [
    rosterSnapshot.pilot.characterId,
    rosterSnapshot.pilot.status,
  ]), [
    [123, 'Ready'],
    [124, 'Missing asset scope'],
    [125, 'Needs re-auth'],
  ]);
});

test('POST /api/assets/characters/:id/refresh rejects non-canonical IDs before ownership lookup', async () => {
  for (const characterId of ['0', '-1', '1.5', '00123', '123abc', '9007199254740992']) {
    const app = Fastify();
    let getOwnedCalls = 0;
    registerAssetsRoutes(app, {
      currentUser: async () => userA,
      store: testStore(),
      characters: {
        listByUser: async () => [],
        listUsableByUser: async () => [],
        getOwned: async () => {
          getOwnedCalls++;
          return undefined;
        },
      },
    });

    const res = await app.inject({ method: 'POST', url: `/api/assets/characters/${characterId}/refresh` });
    assert.equal(res.statusCode, 400, characterId);
    assert.deepEqual(JSON.parse(res.body), { error: 'invalid_character_id' }, characterId);
    assert.equal(getOwnedCalls, 0, characterId);
  }
});

test('POST /api/assets/refresh returns a full cached and placeholder roster', async () => {
  const store = testStore();
  store.recordPilotStatus('user-a', 123, 'Asset Pilot', 'Ready', null, 1);
  store.recordPilotStatus('user-b', 456, 'Other Pilot', 'Ready', null, 1);
  const listUsableByUserCalls: string[] = [];
  const listByUserCalls: string[] = [];
  const refreshUserIds: string[] = [];
  const app = Fastify();
  const characters = {
    listByUser: async (userId: string) => {
      listByUserCalls.push(userId);
      return [pilot, missingScopePilot, needsReauthPilot];
    },
    listUsableByUser: async (userId: string) => {
      listUsableByUserCalls.push(userId);
      return [pilot, missingScopePilot];
    },
    getOwned: async () => pilot,
  };
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters,
    refreshAll: async input => {
      refreshUserIds.push(input.userId);
      assert.equal(input.userId, 'user-a');
      assert.equal(input.characterStore, characters);
      return input.characters.map(character => snapshotFor(character.character_id, character.character_name));
    },
  });

  const res = await app.inject({ method: 'POST', url: '/api/assets/refresh' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.deepEqual(listUsableByUserCalls, ['user-a']);
  assert.deepEqual(listByUserCalls, ['user-a']);
  assert.deepEqual(refreshUserIds, ['user-a']);
  assert.deepEqual(body.pilots.map((snapshot: ReturnType<typeof snapshotFor>) => snapshot.pilot.characterId), [123, 124, 125]);
  assert.deepEqual(body.dashboard.pilots.map((summary: { characterId: number }) => summary.characterId), [123, 124, 125]);
});

test('POST /api/assets/refresh overlays current authorization status in roster and dashboard', async () => {
  const store = testStore();
  store.replaceSnapshot('user-a', snapshotFor(124, 'Cached Missing Scope'));
  store.replaceSnapshot('user-a', snapshotFor(125, 'Cached Needs Re-auth'));
  const app = Fastify();
  const characters = {
    listByUser: async () => [missingScopePilot, needsReauthPilot],
    listUsableByUser: async () => [],
    getOwned: async () => undefined,
  };
  registerAssetsRoutes(app, {
    currentUser: async () => userA,
    store,
    characters,
    refreshAll: async () => [],
  });

  const res = await app.inject({ method: 'POST', url: '/api/assets/refresh' });
  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  const rosterStatuses = body.pilots.map((snapshot: ReturnType<typeof snapshotFor>) => snapshot.pilot.status);
  const dashboardStatuses = body.dashboard.pilots.map((summary: { status: string }) => summary.status);
  assert.deepEqual(rosterStatuses, ['Missing asset scope', 'Needs re-auth']);
  assert.deepEqual(dashboardStatuses, rosterStatuses);
});

function snapshotFor(characterId: number, characterName: string): AssetSnapshot {
  return {
    pilot: {
      characterId,
      characterName,
      status: 'Ready' as const,
      error: null,
      lastRefreshedAt: 1,
      locationCount: 0,
      itemCount: 0,
      stackCount: 0,
      pricedValue: 0,
      totalValue: 0,
      unpricedStacks: 0,
    },
    locations: [],
    categories: [],
  };
}

function structureLocation(locationId: number): AssetSnapshot['locations'][number] {
  return {
    locationId,
    name: `Unknown structure ${locationId}`,
    type: 'structure',
    status: 'unresolved',
    rawLocationId: locationId,
    assets: [],
    itemCount: 1,
    stackCount: 1,
    pricedValue: 10,
    totalValue: 10,
    unpricedStacks: 0,
  };
}
