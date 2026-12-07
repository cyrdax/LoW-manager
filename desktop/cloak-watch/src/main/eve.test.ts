import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import * as eve from './eve.js';

test('EVE token validation binds the signed implant scope and pilot to this app', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key' };
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const makeToken = (app: string, issuer = 'https://login.eveonline.com') => {
    const input = `${encode({ alg: 'RS256', kid: 'test-key' })}.${encode({
      iss: issuer,
      aud: [app, 'EVE Online'],
      exp: 2_000_000_000,
      sub: 'CHARACTER:EVE:123',
      name: 'Test Pilot',
      scp: ['esi-clones.read_implants.v1'],
    })}`;
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
  };
  assert.deepEqual(eve.validatePilotToken(makeToken('cloak-watch'), 'cloak-watch', [key], 1_900_000_000_000), {
    characterId: 123, characterName: 'Test Pilot', expiresAt: 2_000_000_000_000,
  });
  assert.throws(() => eve.validatePilotToken(makeToken('other-app'), 'cloak-watch', [key], 1_900_000_000_000), /audience/i);
  assert.throws(() => eve.validatePilotToken(makeToken('cloak-watch'), 'cloak-watch', [key], 2_000_000_000_000), /expired/i);
  assert.equal(eve.validatePilotToken(makeToken('cloak-watch', 'login.eveonline.com'), 'cloak-watch', [key], 1_900_000_000_000).characterId, 123);
});

test('ESI error-limit backoff applies to other linked pilots', async () => {
  let networkCalls = 0;
  let now = 1_000;
  const api = new eve.ImplantLookup({
    now: () => now,
    fetch: async () => ++networkCalls === 1
      ? new Response(null, { status: 420, headers: { 'x-esi-error-limit-reset': '90' } })
      : Response.json([1]),
  });
  const token = async () => 'test';
  assert.deepEqual(await api.get(1, token), { kind: 'unavailable' });
  assert.deepEqual(await api.get(2, token), { kind: 'unavailable' });
  assert.equal(networkCalls, 1);
  now += 90_000;
  assert.equal((await api.get(2, token)).kind, 'known');
});

test('EVE callbacks require exactly one state and one authorization code', () => {
  assert.equal(eve.readEveCallback('/eve/callback?code=once&state=expected', 'expected'), 'once');
  assert.equal(eve.readEveCallback('/eve/callback?code=once&state=wrong', 'expected'), null);
  assert.equal(eve.readEveCallback('/eve/callback?code=once&state=expected&state=wrong', 'expected'), null);
  assert.equal(eve.readEveCallback('/unexpected?code=once&state=expected', 'expected'), null);
  assert.throws(() => eve.readEveCallback('/eve/callback?error=access_denied&state=expected', 'expected'), /cancelled/);
});

test('implant lookup coalesces requests, observes ESI expiry, and distinguishes an outage from an empty clone', async () => {
  let now = Date.parse('2026-12-06T00:00:00Z');
  let requests = 0;
  const api = new eve.ImplantLookup({
    now: () => now,
    fetch: async (url, init) => {
      assert.match(String(url), /\/characters\/123\/implants\/$/);
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-token');
      requests++;
      if (requests === 1) return Response.json([42], { headers: { expires: new Date(now + 60_000).toUTCString() } });
      if (requests === 2) return new Response(null, { status: 503 });
      return Response.json([]);
    },
  });
  const token = async () => 'test-token';
  assert.deepEqual(await Promise.all([api.get(123, token), api.get(123, token)]), [
    { kind: 'known', count: 1, checkedAt: now },
    { kind: 'known', count: 1, checkedAt: now },
  ]);
  assert.equal(requests, 1);
  now += 60_000;
  assert.deepEqual(await api.get(123, token), { kind: 'unavailable' });
  assert.deepEqual(await api.get(123, token), { kind: 'unavailable' });
  assert.equal(requests, 2);
  now += 120_000;
  assert.deepEqual(await api.get(123, token), { kind: 'known', count: 0, checkedAt: now });
});
