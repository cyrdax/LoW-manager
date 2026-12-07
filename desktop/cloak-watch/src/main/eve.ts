import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from 'node:crypto';
import { createServer } from 'node:http';

export const IMPLANT_SCOPE = 'esi-clones.read_implants.v1';
export const EVE_CALLBACK = 'http://127.0.0.1:42831/eve/callback';
const issuer = 'https://login.eveonline.com';
const esi = 'https://esi.evetech.net/latest';
type Fetch = typeof globalThis.fetch;
type PublicKey = JsonWebKey & { kid?: string };

export interface PilotIdentity {
  characterId: number;
  characterName: string;
  expiresAt: number;
}

export interface AuthorizedPilot extends PilotIdentity {
  accessToken: string;
  refreshToken: string;
}

export class EveAuthorizationError extends Error {}

export function validatePilotToken(token: string, clientId: string, keys: PublicKey[], now = Date.now()): PilotIdentity {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid EVE token');
  const [header, payload, signature] = parts;
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  const key = keys.find(candidate => candidate.kid === kid && candidate.kty === 'RSA');
  if (alg !== 'RS256' || typeof kid !== 'string' || !key
    || !verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(signature, 'base64url'))) {
    throw new Error('Invalid EVE token signature');
  }
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (claims.iss !== issuer && claims.iss !== `${issuer}/`) throw new Error('Invalid EVE token issuer');
  if (!Array.isArray(claims.aud) || !claims.aud.includes(clientId) || !claims.aud.includes('EVE Online')) {
    throw new Error('Invalid EVE token audience');
  }
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now) {
    throw new Error('EVE token expired');
  }
  const characterId = typeof claims.sub === 'string' ? Number(/^CHARACTER:EVE:(\d+)$/.exec(claims.sub)?.[1]) : NaN;
  if (!Number.isSafeInteger(characterId) || characterId <= 0 || typeof claims.name !== 'string' || !claims.name.trim()) {
    throw new Error('Invalid EVE pilot identity');
  }
  if (!Array.isArray(claims.scp) || !claims.scp.includes(IMPLANT_SCOPE)) throw new Error('Implant access was not granted');
  return { characterId, characterName: claims.name.trim(), expiresAt: claims.exp * 1000 };
}

export async function requestPilotToken(
  clientId: string,
  grant: { code: string; verifier: string } | { refreshToken: string },
  fetcher: Fetch = fetch,
): Promise<AuthorizedPilot> {
  const parameters: Record<string, string> = 'code' in grant
    ? { grant_type: 'authorization_code', code: grant.code, code_verifier: grant.verifier, redirect_uri: EVE_CALLBACK }
    : { grant_type: 'refresh_token', refresh_token: grant.refreshToken };
  const body = new URLSearchParams({ ...parameters, client_id: clientId });
  const response = await fetcher(`${issuer}/v2/oauth/token`, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(8_000) });
  if (response.status === 400 || response.status === 401) throw new EveAuthorizationError('EVE authorization expired or was denied');
  if (!response.ok) throw new Error('EVE sign-in is temporarily unavailable');
  const tokens = await response.json().catch(() => { throw new Error('Invalid EVE token response'); });
  const refreshToken = tokens.refresh_token ?? ('refreshToken' in grant ? grant.refreshToken : undefined);
  if (typeof tokens.access_token !== 'string' || typeof refreshToken !== 'string' || !refreshToken) {
    throw new Error('Invalid EVE token response');
  }
  const keysResponse = await fetcher(`${issuer}/oauth/jwks`, { redirect: 'error', signal: AbortSignal.timeout(8_000) });
  if (!keysResponse.ok) throw new Error('EVE token verification is temporarily unavailable');
  const { keys } = await keysResponse.json();
  if (!Array.isArray(keys)) throw new Error('Invalid EVE signing keys');
  return { ...validatePilotToken(tokens.access_token, clientId, keys), accessToken: tokens.access_token, refreshToken };
}

export function readEveCallback(path: string, expectedState: string): string | null {
  const target = new URL(path, EVE_CALLBACK);
  if (target.pathname !== '/eve/callback' || target.searchParams.getAll('state').length !== 1
    || target.searchParams.get('state') !== expectedState) return null;
  if (target.searchParams.has('error')) throw new EveAuthorizationError('EVE sign-in was cancelled or denied');
  const codes = target.searchParams.getAll('code');
  return codes.length === 1 && codes[0] ? codes[0] : null;
}

export async function authorizePilot(clientId: string, openBrowser: (url: string) => Promise<void>): Promise<AuthorizedPilot> {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL(`${issuer}/v2/oauth/authorize/`);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: EVE_CALLBACK,
    scope: IMPLANT_SCOPE, state, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  }).toString();
  const code = await new Promise<string>((resolve, reject) => {
    let completed = false;
    const finish = (error: Error | null, code?: string) => {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      server.close();
      if (error) reject(error);
      else resolve(code!);
    };
    const server = createServer((request, response) => {
      try {
        const callback = request.method === 'GET' ? readEveCallback(request.url ?? '/', state) : null;
        if (!callback) {
          response.writeHead(400, { 'Content-Type': 'text/plain', Connection: 'close' }).end('This is not a valid EVE sign-in callback.');
          return;
        }
        response.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' }).end('EVE responded. Return to Cloak Watch to see your connection status.');
        finish(null, callback);
      } catch (error) {
        response.writeHead(400, { 'Content-Type': 'text/plain', Connection: 'close' }).end('EVE sign-in did not complete. Return to Cloak Watch.');
        if (error instanceof EveAuthorizationError) finish(error);
      }
    });
    const timeout = setTimeout(() => finish(new Error('EVE sign-in timed out')), 120_000);
    server.once('error', () => finish(new Error('Could not open the local EVE callback port')));
    server.listen(42831, '127.0.0.1', () => {
      void openBrowser(url.href).catch(() => finish(new Error('Could not open the EVE sign-in page')));
    });
  });
  return requestPilotToken(clientId, { code, verifier });
}

export type ImplantResult = { kind: 'known'; count: number; checkedAt: number } | { kind: 'unavailable' };
type CachedImplants = { result: ImplantResult; validUntil: number };

export class ImplantLookup {
  private readonly cache = new Map<number, CachedImplants>();
  private readonly pending = new Map<number, Promise<ImplantResult>>();

  constructor(private readonly options: { now: () => number; fetch: Fetch }) {}

  clear(characterId: number): void {
    this.cache.delete(characterId);
    this.pending.delete(characterId);
  }

  get(characterId: number, token: (retry: boolean) => Promise<string>): Promise<ImplantResult> {
    const cached = this.cache.get(characterId);
    if (cached && cached.validUntil > this.options.now()) return Promise.resolve(cached.result);
    const current = this.pending.get(characterId);
    if (current) return current;
    const request = this.load(characterId, token).then(value => {
      if (this.pending.get(characterId) !== request) return { kind: 'unavailable' } as const;
      this.pending.delete(characterId);
      this.cache.set(characterId, value);
      return value.result;
    });
    this.pending.set(characterId, request);
    return request;
  }

  private async load(characterId: number, token: (retry: boolean) => Promise<string>): Promise<CachedImplants> {
    const unavailable = (backoffMs = 30_000): CachedImplants => ({
      result: { kind: 'unavailable' }, validUntil: this.options.now() + backoffMs,
    });
    try {
      const request = (accessToken: string) => this.options.fetch(`${esi}/characters/${characterId}/implants/`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'User-Agent': 'Outfit420 Cloak Watch (https://outfit420-2.com/tools)',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(6_000),
      });
      let response = await request(await token(false));
      if (response.status === 401) response = await request(await token(true));
      if (!response.ok) {
        const retry = response.headers.get('retry-after');
        const reset = response.headers.get('x-esi-error-limit-reset');
        const retryAt = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry ?? '') - this.options.now();
        return unavailable(Math.max(30_000, retryAt || 0, Number(reset) * 1000 || 0));
      }
      const implants: unknown = await response.json();
      if (!Array.isArray(implants) || implants.some(id => !Number.isSafeInteger(id) || id <= 0)) return unavailable();
      const checkedAt = this.options.now();
      const expires = Date.parse(response.headers.get('expires') ?? '');
      if (Number.isFinite(expires) && expires <= checkedAt) return unavailable();
      return {
        result: { kind: 'known', count: implants.length, checkedAt },
        validUntil: Number.isFinite(expires) ? expires : checkedAt + 120_000,
      };
    } catch {
      return unavailable();
    }
  }
}
