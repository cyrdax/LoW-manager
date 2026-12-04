export interface CombatStats {
  kills: number | null;
  deaths: number | null;
  updatedAt: number;
}

interface ClientDeps {
  fetcher?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const CACHE_MS = 10 * 60_000;
const RETRY_MS = 5 * 60_000;
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

// Public requests deliberately use no ESI access tokens. One queue prevents a
// multibox roster from bursting requests at zKillboard on startup.
export function createKillboardClient({ fetcher = fetch, now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }: ClientDeps = {}) {
  const cache = new Map<number, { stats: CombatStats; expires: number }>();
  const pending = new Map<number, Promise<CombatStats>>();
  const retries = new Map<number, number>();
  let queue: Promise<unknown> = Promise.resolve();
  let nextRequestAt = 0;
  let limitedUntil = 0;

  function getStats(characterId: number): Promise<CombatStats> {
    if (!Number.isSafeInteger(characterId) || characterId <= 0) return Promise.reject(new Error('Invalid character ID'));
    const cached = cache.get(characterId);
    if (cached && cached.expires > now()) return Promise.resolve(cached.stats);
    const existing = pending.get(characterId);
    if (existing) return existing;

    const request = queue.then(async () => {
      try {
        if (now() < Math.max(limitedUntil, retries.get(characterId) ?? 0)) throw new Error('zKillboard refresh deferred');
        if (nextRequestAt > now()) await wait(nextRequestAt - now());
        nextRequestAt = now() + 1000;
        const response = await fetcher(`https://zkillboard.com/api/stats/characterID/${characterId}/kills/`, {
          headers: {
            'User-Agent': 'LoW-manager/0.1 (https://github.com/cyrdax/LoW-manager)',
            'Accept': 'application/json',
            'Accept-Encoding': 'gzip',
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status === 429 || response.status === 420 || response.status === 503) {
          const retry = response.headers.get('Retry-After');
          const seconds = retry == null ? NaN : Number(retry);
          const until = Number.isFinite(seconds) ? now() + seconds * 1000 : Date.parse(retry ?? '');
          limitedUntil = Math.max(now() + RETRY_MS, Number.isFinite(until) ? until : 0);
        }
        if (!response.ok) throw new Error(`zKillboard HTTP ${response.status}`);
        const body: unknown = await response.json();
        const data = body && typeof body === 'object' ? body as Record<string, unknown> : {};
        const kills = count(data.shipsDestroyed);
        const deaths = count(data.shipsLost);
        if (kills == null && deaths == null) throw new Error('zKillboard statistics unavailable');
        const stats = { kills, deaths, updatedAt: now() };
        cache.set(characterId, { stats, expires: now() + CACHE_MS });
        retries.delete(characterId);
        return stats;
      } catch (error) {
        retries.set(characterId, now() + RETRY_MS);
        // Keep the timestamp as well as totals so stale results remain identifiable.
        if (cached) return cached.stats;
        throw error;
      } finally {
        pending.delete(characterId);
      }
    });
    pending.set(characterId, request);
    queue = request.catch(() => {});
    return request;
  }

  return { getStats };
}
