import assert from 'node:assert/strict';
import test from 'node:test';
import { createKillboardClient } from './killboard.ts';

function setup(responses: Response[]) {
  let time = 100_000;
  const requests: { url: string; init?: RequestInit }[] = [];
  const client = createKillboardClient({
    now: () => time,
    wait: async ms => { time += ms; },
    fetcher: async (url, init) => {
      requests.push({ url: String(url), init });
      const response = responses.shift();
      if (!response) throw new Error('network unavailable');
      return response;
    },
  });
  return { client, requests, advance: (ms: number) => { time += ms; } };
}
const json = (value: unknown) => Response.json(value);

test('reads all-time totals, preserves zero and caches concurrent requests', async () => {
  const { client, requests } = setup([json({ shipsDestroyed: 1200, shipsLost: 0 })]);
  const results = await Promise.all([client.getStats(123), client.getStats(123)]);
  assert.deepEqual(results[0], { kills: 1200, deaths: 0, updatedAt: 100_000 });
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(await client.getStats(123), results[0]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://zkillboard.com/api/stats/characterID/123/kills/');
  assert.match(new Headers(requests[0].init?.headers).get('User-Agent')!, /LoW-manager/);
});

test('missing or invalid totals remain unknown instead of fabricating zero', async () => {
  const { client } = setup([json({ shipsDestroyed: 4 }), json({ shipsDestroyed: -1, shipsLost: '8' })]);
  assert.deepEqual(await client.getStats(1), { kills: 4, deaths: null, updatedAt: 100_000 });
  await assert.rejects(client.getStats(2), /statistics unavailable/);
});

test('refreshes expired data and preserves cached totals on network failure', async () => {
  const { client, advance } = setup([json({ shipsDestroyed: 12, shipsLost: 3 }), json({ shipsDestroyed: 14, shipsLost: 4 })]);
  const first = await client.getStats(123);
  advance(600_001);
  const refreshed = await client.getStats(123);
  assert.equal(refreshed.kills, 14);
  assert.ok(refreshed.updatedAt > first.updatedAt);
  advance(600_001);
  assert.deepEqual(await client.getStats(123), refreshed);
});

test('backs off all pilots after a 429 and retries after Retry-After', async () => {
  const { client, requests, advance } = setup([
    new Response('', { status: 429, headers: { 'Retry-After': '1200' } }),
    json({ shipsDestroyed: 8, shipsLost: 2 }),
  ]);
  await assert.rejects(client.getStats(1));
  await assert.rejects(client.getStats(2));
  assert.equal(requests.length, 1);
  advance(1_200_001);
  assert.equal((await client.getStats(2)).kills, 8);
});

test('serializes distinct pilots and spaces requests', async () => {
  const { client } = setup([json({ shipsDestroyed: 1, shipsLost: 0 }), json({ shipsDestroyed: 2, shipsLost: 0 })]);
  const [a, b] = await Promise.all([client.getStats(1), client.getStats(2)]);
  assert.ok(b.updatedAt - a.updatedAt >= 1000);
});
