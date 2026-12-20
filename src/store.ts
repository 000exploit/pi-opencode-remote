import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord, randomBase64Url, safeEqualHex, sha256Hex } from "./util.ts";

export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface TokenRecord {
  /** SHA-256 hex digest of the plaintext server token. Plaintext is never stored. */
  hash: string;
  createdAt: number;
  expiresAt: number;
  /** Project scope the token was paired for. */
  scope: string;
}

interface AuthFile {
  version: 1;
  secret: string;
  tokens: TokenRecord[];
}

/**
 * Persistent server-auth state for this Pi extension.
 *
 * - Pairing tokens live 30 days and survive a normal stop/start cycle.
 * - Only SHA-256 hashes are persisted; plaintext tokens exist only in memory and in
 *   the response to `/auth/connect/{code}`.
 * - Tokens are scoped to a project directory so a server started in another project
 *   does not accept them.
 */
export class AuthStore {
  readonly dir: string;
  readonly file: string;
  private data: AuthFile;

  constructor(dir: string) {
    this.dir = dir;
    this.file = join(dir, "auth.json");
    this.data = this.load();
  }

  private parse(data: unknown): AuthFile | undefined {
    if (!data || typeof data !== "object") return undefined;
    const parsed = data as Partial<AuthFile>;
    if (typeof parsed.secret !== "string" || !Array.isArray(parsed.tokens)) return undefined;
    const tokens: TokenRecord[] = [];
    for (const item of parsed.tokens) {
      if (
        item &&
        typeof item.hash === "string" &&
        typeof item.createdAt === "number" &&
        typeof item.expiresAt === "number" &&
        typeof item.scope === "string"
      ) {
        tokens.push({
          hash: item.hash,
          createdAt: item.createdAt,
          expiresAt: item.expiresAt,
          scope: item.scope,
        });
      }
    }
    return { version: 1, secret: parsed.secret, tokens };
  }

  private load(): AuthFile {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      if (existsSync(this.file)) {
        const parsed = this.parse(JSON.parse(readFileSync(this.file, "utf8")));
        if (parsed) return parsed;
      }
    } catch {
      // Corrupt or unreadable state: fall through and start a fresh auth state.
    }
    const fresh: AuthFile = { version: 1, secret: randomBase64Url(32), tokens: [] };
    this.data = fresh;
    this.persist();
    return fresh;
  }

  /** Pick up tokens written by another Pi process sharing this agent directory. */
  private refresh(): void {
    try {
      if (!existsSync(this.file)) return;
      const parsed = this.parse(JSON.parse(readFileSync(this.file, "utf8")));
      if (parsed) this.data = parsed;
    } catch {
      // Keep the in-memory state if the file is temporarily unreadable.
    }
  }

  private persist(): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // Best effort on filesystems without POSIX modes.
    }
  }

  private prune(now = Date.now()): void {
    const before = this.data.tokens.length;
    this.data.tokens = this.data.tokens.filter((token) => token.expiresAt > now);
    if (this.data.tokens.length !== before) this.persist();
  }

  addToken(token: string, scope: string, ttlMs = TOKEN_TTL_MS, now = Date.now()): TokenRecord {
    this.refresh();
    this.prune(now);
    const record: TokenRecord = {
      hash: sha256Hex(token),
      createdAt: now,
      expiresAt: now + ttlMs,
      scope,
    };
    this.data.tokens.push(record);
    this.persist();
    return record;
  }

  verifyToken(token: string, scope: string, now = Date.now()): boolean {
    if (!token) return false;
    this.refresh();
    const candidate = sha256Hex(token);
    let ok = false;
    for (const record of this.data.tokens) {
      if (record.scope !== scope) continue;
      if (record.expiresAt <= now) continue;
      if (safeEqualHex(record.hash, candidate)) ok = true;
    }
    return ok;
  }

  countValid(scope: string, now = Date.now()): number {
    this.refresh();
    return this.data.tokens.filter((token) => token.scope === scope && token.expiresAt > now).length;
  }

  /** Invalidate every paired client (all scopes) and rotate the signing secret. */
  rotate(): void {
    this.data.secret = randomBase64Url(32);
    this.data.tokens = [];
    this.persist();
  }

  get secret(): string {
    return this.data.secret;
  }
}

/**
 * Persistent overrides that map a Pi message (role + timestamp) to the OpenCode message ID
 * chosen when the message was submitted through the HTTP API. This keeps the inbox item ID
 * returned by `POST /prompt` identical to the transcript message ID across restarts.
 */
export class MessageIdStore {
  readonly file: string;
  private data: Record<string, Record<string, string>>;

  constructor(dir: string) {
    this.file = join(dir, "message-ids.json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.data = this.load();
  }

  private load(): Record<string, Record<string, string>> {
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const result: Record<string, Record<string, string>> = {};
          for (const [sessionId, entries] of Object.entries(parsed as Record<string, unknown>)) {
            if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
            const clean: Record<string, string> = {};
            for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
              if (typeof value === "string") clean[key] = value;
            }
            result[sessionId] = clean;
          }
          return result;
        }
      }
    } catch {
      // Ignore unreadable override state; IDs fall back to deterministic derivation.
    }
    return {};
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // Best effort.
    }
  }

  get(sessionId: string, key: string): string | undefined {
    return this.data[sessionId]?.[key];
  }

  set(sessionId: string, key: string, id: string): void {
    const entries = (this.data[sessionId] ??= {});
    if (entries[key] === id) return;
    // Merge entries other Pi processes may have written for other sessions.
    const disk = this.load();
    for (const [otherSession, otherEntries] of Object.entries(disk)) {
      if (otherSession === sessionId) continue;
      this.data[otherSession] = { ...(otherEntries ?? {}), ...(this.data[otherSession] ?? {}) };
    }
    entries[key] = id;
    this.persist();
  }

  forSession(sessionId: string): Record<string, string> {
    return { ...(this.data[sessionId] ?? {}) };
  }
}

export interface StoredPromptDisplay {
  text: string;
  files?: Record<string, unknown>[];
  metadata?: Record<string, unknown>;
}

/**
 * Client-facing display override for prompts sent through the HTTP API: the original user text
 * and attachments, while the Pi message text carries appended attachment references at the end.
 */
export class MessageDisplayStore {
  readonly file: string;
  private data: Record<string, Record<string, StoredPromptDisplay>>;

  constructor(dir: string) {
    this.file = join(dir, "message-display.json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.data = this.load();
  }

  private load(): Record<string, Record<string, StoredPromptDisplay>> {
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const result: Record<string, Record<string, StoredPromptDisplay>> = {};
          for (const [sessionId, entries] of Object.entries(parsed as Record<string, unknown>)) {
            if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
            const clean: Record<string, StoredPromptDisplay> = {};
            for (const [messageId, display] of Object.entries(entries as Record<string, unknown>)) {
              if (isRecord(display) && typeof display.text === "string") {
                clean[messageId] = display as unknown as StoredPromptDisplay;
              }
            }
            result[sessionId] = clean;
          }
          return result;
        }
      }
    } catch {
      // Ignore unreadable display state.
    }
    return {};
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // Best effort.
    }
  }

  set(sessionId: string, messageId: string, display: StoredPromptDisplay): void {
    const entries = (this.data[sessionId] ??= {});
    entries[messageId] = display;
    this.persist();
  }

  delete(sessionId: string, messageId: string): void {
    const entries = this.data[sessionId];
    if (!entries || !(messageId in entries)) return;
    delete entries[messageId];
    this.persist();
  }

  forSession(sessionId: string): Record<string, StoredPromptDisplay> {
    return { ...(this.data[sessionId] ?? {}) };
  }
}

/**
 * Persistent prompt metadata keyed by OpenCode message ID, so uploaded-file chips survive a
 * transcript reload (Pi user messages do not carry the client's metadata themselves).
 */
export class MessageMetadataStore {
  readonly file: string;
  private data: Record<string, Record<string, Record<string, unknown>>>;

  constructor(dir: string) {
    this.file = join(dir, "message-metadata.json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.data = this.load();
  }

  private load(): Record<string, Record<string, Record<string, unknown>>> {
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const result: Record<string, Record<string, Record<string, unknown>>> = {};
          for (const [sessionId, entries] of Object.entries(parsed as Record<string, unknown>)) {
            if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
            const clean: Record<string, Record<string, unknown>> = {};
            for (const [messageId, metadata] of Object.entries(entries as Record<string, unknown>)) {
              if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
                clean[messageId] = metadata as Record<string, unknown>;
              }
            }
            result[sessionId] = clean;
          }
          return result;
        }
      }
    } catch {
      // Ignore unreadable metadata state.
    }
    return {};
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // Best effort.
    }
  }

  set(sessionId: string, messageId: string, metadata: Record<string, unknown>): void {
    const entries = (this.data[sessionId] ??= {});
    entries[messageId] = metadata;
    this.persist();
  }

  forSession(sessionId: string): Record<string, Record<string, unknown>> {
    return { ...(this.data[sessionId] ?? {}) };
  }
}

/** Durable API-managed instruction entries attached to sessions (key -> JSON value). */
export class InstructionStore {
  readonly file: string;
  private data: Record<string, Record<string, unknown>>;

  constructor(dir: string) {
    this.file = join(dir, "instructions.json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.data = this.load();
  }

  private load(): Record<string, Record<string, unknown>> {
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
        if (isRecord(parsed)) {
          const result: Record<string, Record<string, unknown>> = {};
          for (const [sessionId, entries] of Object.entries(parsed)) {
            if (isRecord(entries)) result[sessionId] = { ...entries };
          }
          return result;
        }
      }
    } catch {
      // Ignore unreadable instruction state.
    }
    return {};
  }

  private persist(): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, this.file);
    try {
      chmodSync(this.file, 0o600);
    } catch {
      // Best effort.
    }
  }

  forSession(sessionId: string): Record<string, unknown> {
    return { ...(this.data[sessionId] ?? {}) };
  }

  put(sessionId: string, key: string, value: unknown): void {
    const entries = (this.data[sessionId] ??= {});
    entries[key] = value;
    this.persist();
  }

  delete(sessionId: string, key: string): boolean {
    const entries = this.data[sessionId];
    if (!entries || !(key in entries)) return false;
    delete entries[key];
    if (Object.keys(entries).length === 0) delete this.data[sessionId];
    this.persist();
    return true;
  }
}
