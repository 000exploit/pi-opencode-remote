import { AuthStore, TOKEN_TTL_MS } from "./store.ts";
import { isBase64Url, randomPairingCode, randomToken, sha256Hex } from "./util.ts";

export const PAIRING_CODE_TTL_SECONDS = 300;
export const PAIRING_CODE_LENGTH = 22;

export interface PairingCodeResult {
  code: string;
  expires_in: number;
}

interface PendingCode {
  expiresAt: number;
  scope: string;
}

export function scopeForDirectory(directory: string): string {
  return sha256Hex(directory).slice(0, 32);
}

/**
 * One-time pairing codes for the OpenCode v2 pairing flow.
 *
 * Codes are 22-character base64url strings, live for five minutes, and are redeemable
 * exactly once. Only their SHA-256 hash is held in memory, and all codes are discarded
 * when the service stops.
 */
export class PairingService {
  private codes = new Map<string, PendingCode>();
  private readonly auth: AuthStore;
  private readonly now: () => number;
  private readonly maxOutstanding: number;

  constructor(auth: AuthStore, options: { now?: () => number; maxOutstanding?: number } = {}) {
    this.auth = auth;
    this.now = options.now ?? Date.now;
    this.maxOutstanding = options.maxOutstanding ?? 32;
  }

  create(scope: string): PairingCodeResult {
    this.prune();
    // Bound memory if something keeps generating codes without redeeming them.
    if (this.codes.size >= this.maxOutstanding) {
      const oldest = this.codes.keys().next().value;
      if (oldest !== undefined) this.codes.delete(oldest);
    }
    const code = randomPairingCode();
    this.codes.set(sha256Hex(code), {
      expiresAt: this.now() + PAIRING_CODE_TTL_SECONDS * 1000,
      scope,
    });
    return { code, expires_in: PAIRING_CODE_TTL_SECONDS };
  }

  /** Redeem a code for a long-lived (30-day) server token. Returns null if invalid/expired/used. */
  redeem(code: string, scope: string): string | null {
    if (!isPairingCode(code)) return null;
    this.prune();
    const hash = sha256Hex(code);
    const entry = this.codes.get(hash);
    if (!entry) return null;
    // Consume before any other work so a code can never be redeemed twice.
    this.codes.delete(hash);
    if (entry.expiresAt <= this.now()) return null;
    if (entry.scope !== scope) return null;
    const token = randomToken();
    this.auth.addToken(token, scope, TOKEN_TTL_MS, this.now());
    return token;
  }

  /** Invalidate all outstanding pairing codes (called on stop). */
  clear(): void {
    this.codes.clear();
  }

  pendingCount(): number {
    this.prune();
    return this.codes.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [hash, entry] of this.codes) {
      if (entry.expiresAt <= now) this.codes.delete(hash);
    }
  }
}

export function isPairingCode(code: string): boolean {
  return code.length === PAIRING_CODE_LENGTH && isBase64Url(code);
}

/** Small sliding-window rate limiter keyed by client address or operation. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  consume(key: string, limit: number, windowMs: number): { allowed: boolean; retryAfterSec: number } {
    const now = this.now();
    const cutoff = now - windowMs;
    const recent = (this.hits.get(key) ?? []).filter((time) => time > cutoff);
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      const retryMs = recent[0]! + windowMs - now;
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)) };
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 2048) {
      for (const [entryKey, times] of this.hits) {
        if (times.every((time) => time <= cutoff)) this.hits.delete(entryKey);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  clear(): void {
    this.hits.clear();
  }
}
