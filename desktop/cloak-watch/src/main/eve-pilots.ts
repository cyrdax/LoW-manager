import { readFile, rename, writeFile } from 'node:fs/promises';
import { authorizePilot, EveAuthorizationError, ImplantLookup, requestPilotToken, type AuthorizedPilot, type ImplantResult } from './eve.js';

type StoredPilot = Pick<AuthorizedPilot, 'characterId' | 'characterName' | 'refreshToken'>;
type PilotStatus = 'ready' | 'reconnect' | 'unavailable';
export interface LinkedPilot {
  id: number;
  name: string;
  status: PilotStatus;
  checkedAt?: number;
}

interface PilotRecord {
  saved: StoredPilot;
  token?: AuthorizedPilot;
  status: PilotStatus;
  checkedAt?: number;
}

export class EvePilots {
  private readonly records = new Map<number, PilotRecord>();
  private readonly implants: ImplantLookup;
  private readonly disconnecting = new Set<number>();
  private queue: Promise<unknown> = Promise.resolve();
  private connecting = false;
  private loading = false;
  private storageError = false;

  constructor(private readonly options: {
    file: string;
    clientId: string;
    openBrowser(url: string): Promise<void>;
    encrypt(value: string): Buffer | Promise<Buffer>;
    decrypt(value: Buffer): string | Promise<string>;
    authorize?: typeof authorizePilot;
    fetch?: typeof fetch;
  }) {
    this.implants = new ImplantLookup({ now: Date.now, fetch: options.fetch ?? fetch });
  }

  async load(): Promise<void> {
    this.loading = true;
    try {
      const records: unknown = JSON.parse(await this.options.decrypt(await readFile(this.options.file)));
      if (!Array.isArray(records) || records.some(value => !validStoredPilot(value))) throw new Error('Invalid pilot storage');
      for (const saved of records as StoredPilot[]) this.records.set(saved.characterId, { saved, status: 'ready' });
      this.storageError = false;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.storageError = true;
    } finally {
      this.loading = false;
    }
  }

  get connectionMessage(): string | null {
    if (this.loading) return 'Loading linked pilots…';
    if (this.storageError) return 'Could not read linked pilots. Unlock protected storage, or reset the links and reconnect.';
    if (!this.options.clientId) return 'EVE sign-in has not been configured for this build.';
    return null;
  }

  get canReset(): boolean {
    return this.storageError && !this.loading;
  }

  async reset(): Promise<void> {
    await this.serialize(async () => {
      if (!this.canReset) return;
      const backup = `${this.options.file}.backup-${Date.now()}`;
      try {
        await rename(this.options.file, backup);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw new Error('Could not back up the old pilot links');
      }
      for (const id of this.records.keys()) this.implants.clear(id);
      this.records.clear();
      this.storageError = false;
    });
  }

  list(): LinkedPilot[] {
    return [...this.records.values()].map(({ saved, status, checkedAt }) => ({
      id: saved.characterId, name: saved.characterName, status,
      ...(checkedAt === undefined ? {} : { checkedAt }),
    }));
  }

  find(listener: string): number | null {
    const key = normalize(listener);
    const matches = this.list().filter(pilot => normalize(pilot.name) === key);
    return matches.length === 1 && !this.disconnecting.has(matches[0].id) ? matches[0].id : null;
  }

  async connect(): Promise<void> {
    if (this.connectionMessage) throw new Error(this.connectionMessage);
    if (this.connecting) throw new Error('EVE sign-in is already in progress');
    this.connecting = true;
    try {
      const token = await (this.options.authorize ?? authorizePilot)(this.options.clientId, this.options.openBrowser);
      await this.serialize(async () => {
        const saved = stored(token);
        await this.save(saved.characterId, saved);
        this.implants.clear(saved.characterId);
        this.records.set(saved.characterId, { saved, token, status: 'ready' });
      });
    } finally {
      this.connecting = false;
    }
  }

  async disconnect(characterId: number): Promise<void> {
    if (this.disconnecting.has(characterId)) return;
    this.disconnecting.add(characterId);
    this.implants.clear(characterId);
    try {
      await this.serialize(async () => {
        if (!this.records.has(characterId)) return;
        await this.save(characterId);
        this.records.delete(characterId);
      });
    } finally {
      this.disconnecting.delete(characterId);
    }
  }

  async lookup(characterId: number): Promise<ImplantResult> {
    const record = this.records.get(characterId);
    if (!record || this.connectionMessage || this.disconnecting.has(characterId) || needsReconnect(record)) {
      return { kind: 'unavailable' };
    }
    const result = await this.implants.get(characterId, retry => this.accessToken(record, retry));
    if (this.records.get(characterId) !== record || this.disconnecting.has(characterId)) return { kind: 'unavailable' };
    if (!needsReconnect(record)) {
      record.status = result.kind === 'known' ? 'ready' : 'unavailable';
    }
    if (result.kind === 'known') record.checkedAt = result.checkedAt;
    return result;
  }

  private async accessToken(record: PilotRecord, retry: boolean): Promise<string> {
    const id = record.saved.characterId;
    if (this.records.get(id) !== record || this.disconnecting.has(id)) throw new Error('Pilot was disconnected');
    if (!retry && record.token && record.token.expiresAt > Date.now() + 15_000) return record.token.accessToken;
    try {
      const token = await requestPilotToken(
        this.options.clientId,
        { refreshToken: record.saved.refreshToken },
        this.options.fetch,
        () => this.records.get(id) === record && !this.disconnecting.has(id),
      );
      if (token.characterId !== record.saved.characterId) throw new EveAuthorizationError('EVE returned a different pilot');
      await this.serialize(async () => {
        if (this.records.get(id) !== record || this.disconnecting.has(id)) throw new Error('Pilot was disconnected');
        const saved = stored(token);
        if (saved.refreshToken !== record.saved.refreshToken || saved.characterName !== record.saved.characterName) {
          try {
            await this.save(token.characterId, saved);
          } catch {
            record.saved = saved;
            throw new EveAuthorizationError('The renewed EVE link could not be saved. Reconnect this pilot.');
          }
        }
        record.saved = saved;
        record.token = token;
      });
      return token.accessToken;
    } catch (error) {
      if (error instanceof EveAuthorizationError) record.status = 'reconnect';
      throw error;
    }
  }

  private async save(characterId: number, replacement?: StoredPilot): Promise<void> {
    const records = [...this.records.values()].map(record => record.saved).filter(pilot => pilot.characterId !== characterId);
    if (replacement) records.push(replacement);
    try {
      const encrypted = await this.options.encrypt(JSON.stringify(records));
      await writeFile(`${this.options.file}.tmp`, encrypted, { mode: 0o600 });
      await rename(`${this.options.file}.tmp`, this.options.file);
    } catch {
      throw new Error('Could not save the pilot in protected storage');
    }
  }

  private serialize(operation: () => Promise<void>): Promise<void> {
    const next = this.queue.then(operation, operation);
    this.queue = next;
    return next;
  }
}

function needsReconnect(record: PilotRecord): boolean {
  return record.status === 'reconnect';
}

function stored({ characterId, characterName, refreshToken }: AuthorizedPilot): StoredPilot {
  return { characterId, characterName, refreshToken };
}

function validStoredPilot(value: unknown): value is StoredPilot {
  if (!value || typeof value !== 'object') return false;
  const pilot = value as Record<string, unknown>;
  return typeof pilot.characterId === 'number' && Number.isSafeInteger(pilot.characterId) && pilot.characterId > 0
    && typeof pilot.characterName === 'string' && pilot.characterName.trim().length > 0
    && typeof pilot.refreshToken === 'string' && pilot.refreshToken.length > 0;
}

function normalize(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}
