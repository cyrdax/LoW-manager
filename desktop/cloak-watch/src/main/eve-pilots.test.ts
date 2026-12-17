import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EvePilots } from './eve-pilots.js';

test('linked pilots are encrypted at rest and disconnect invalidates an in-flight implant check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cloak-eve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'pilots.enc');
  const pilot = { characterId: 12, characterName: 'Test Pilot', refreshToken: 'private-refresh',
    accessToken: 'private-access', expiresAt: Date.now() + 60_000 };
  let resolveResponse!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { resolveResponse = resolve; });
  const options = {
    file, clientId: 'test', openBrowser: async () => {}, authorize: async () => pilot,
    encrypt: (value: string) => Buffer.from(value, 'utf8').reverse(),
    decrypt: (value: Buffer) => Buffer.from(value).reverse().toString('utf8'),
    fetch: async () => pending,
  };
  const app = new EvePilots(options);
  await app.connect();
  assert.deepEqual(app.list(), [{ id: 12, name: 'Test Pilot', status: 'ready' }]);
  assert.equal(app.find(' test PILOT '), 12);
  assert.equal(app.find('Test'), null);
  assert.doesNotMatch(await readFile(file, 'utf8'), /private-refresh|private-access/);
  const restored = new EvePilots(options);
  await restored.load();
  assert.equal(restored.find('Test Pilot'), 12);
  const check = app.lookup(12);
  await app.disconnect(12);
  resolveResponse(Response.json([42]));
  assert.deepEqual(await check, { kind: 'unavailable' });
  assert.deepEqual(app.list(), []);
});

test('an ESI response arriving after disconnect starts cannot refresh the pilot token', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cloak-eve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'pilots.enc');
  let resolveEsi!: (value: Response) => void;
  let allowSave!: () => void;
  const esiResponse = new Promise<Response>(resolve => { resolveEsi = resolve; });
  const allowDisconnectSave = new Promise<void>(resolve => { allowSave = resolve; });
  let refreshRequests = 0;
  const pilots = new EvePilots({
    file, clientId: 'test', openBrowser: async () => {},
    authorize: async () => ({
      characterId: 1, characterName: 'Pilot', refreshToken: 'refresh', accessToken: 'access',
      expiresAt: Date.now() + 60_000,
    }),
    encrypt: async value => { if (value === '[]') await allowDisconnectSave; return Buffer.from(value); },
    decrypt: value => value.toString(),
    fetch: async url => {
      if (String(url).includes('/implants/')) return esiResponse;
      refreshRequests++;
      return new Response(null, { status: 401 });
    },
  });
  await pilots.connect();
  const lookup = pilots.lookup(1);
  await new Promise(resolve => setImmediate(resolve));
  const disconnect = pilots.disconnect(1);
  resolveEsi(new Response(null, { status: 401 }));
  assert.deepEqual(await lookup, { kind: 'unavailable' });
  allowSave();
  await disconnect;
  assert.equal(refreshRequests, 0);
});

test('unreadable pilot links can be moved aside without dropping their stored bytes', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cloak-eve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'pilots.enc');
  await writeFile(file, 'old-protected-data');
  const pilots = new EvePilots({
    file, clientId: 'test', openBrowser: async () => {},
    encrypt: value => Buffer.from(value),
    decrypt: () => { throw new Error('unreadable'); },
  });
  await pilots.load();
  assert.equal(pilots.canReset, true);
  await pilots.reset();
  assert.equal(pilots.canReset, false);
  assert.equal(pilots.connectionMessage, null);
  const [backup] = await readdir(dir);
  assert.match(backup, /^pilots\.enc\.backup-/);
  assert.equal(await readFile(join(dir, backup), 'utf8'), 'old-protected-data');
});
