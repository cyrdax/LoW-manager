import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
