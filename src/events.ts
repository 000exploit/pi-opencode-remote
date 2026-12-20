import type { ServerResponse } from "node:http";
import { randomBase64Url } from "./util.ts";

export interface EventEnvelope {
  id: string;
  created: number;
  type: string;
  location?: { directory: string };
  data: Record<string, unknown>;
}

interface Subscriber {
  id: string;
  res: ServerResponse;
  types: Set<string> | null;
  blockedSince: number | null;
  closed: boolean;
}

export interface EventHubOptions {
  /** Current project directory used for the event envelope `location`. */
  directory?: () => string | undefined;
  heartbeatMs?: number;
  now?: () => number;
  maxBufferBytes?: number;
  maxBlockedMs?: number;
}

/**
 * Server-Sent Events fan-out for `GET /api/event`.
 *
 * Delivery is volatile by contract: no replay buffer. Slow or backed-up consumers are
 * dropped; clients are expected to resynchronize through the REST endpoints.
 */
export class EventHub {
  private readonly subscribers = new Set<Subscriber>();
  private readonly directory: () => string | undefined;
  private readonly heartbeatMs: number;
  private readonly now: () => number;
  private readonly maxBufferBytes: number;
  private readonly maxBlockedMs: number;
  private heartbeat: NodeJS.Timeout | undefined;
  private counter = 0;
  private readonly prefix = randomBase64Url(3).replace(/[^A-Za-z0-9]/g, "x");

  constructor(options: EventHubOptions = {}) {
    this.directory = options.directory ?? (() => undefined);
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.now = options.now ?? Date.now;
    this.maxBufferBytes = options.maxBufferBytes ?? 4 * 1024 * 1024;
    this.maxBlockedMs = options.maxBlockedMs ?? 10_000;
  }

  nextEventId(): string {
    this.counter += 1;
    return `evt_${this.now().toString(36)}${this.prefix}${this.counter.toString(36).padStart(3, "0")}`;
  }

  /** Attach an SSE response. Writes `server.connected` immediately as the first event. */
  subscribe(res: ServerResponse, options: { types?: string[]; directory?: string } = {}): void {
    const types = normalizeTypes(options.types);
    const sub: Subscriber = {
      id: randomBase64Url(6),
      res,
      types,
      blockedSince: null,
      closed: false,
    };

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();
    res.socket?.setNoDelay?.(true);

    this.subscribers.add(sub);
    this.ensureHeartbeat();

    const onClose = () => this.remove(sub);
    res.on("close", onClose);
    res.on("error", onClose);

    const connected = this.envelope(
      "server.connected",
      { stream: randomBase64Url(12) },
      options.directory ?? this.directory(),
    );
    this.write(sub, connected);
  }

  /** Publish an event to all matching subscribers. */
  publish(type: string, data: Record<string, unknown>, options: { directory?: string } = {}): EventEnvelope {
    const envelope = this.envelope(type, data, options.directory ?? this.directory());
    for (const sub of this.subscribers) {
      if (sub.closed) continue;
      if (sub.types && !sub.types.has(type)) continue;
      this.write(sub, envelope);
    }
    return envelope;
  }

  private envelope(type: string, data: Record<string, unknown>, directory: string | undefined): EventEnvelope {
    const envelope: EventEnvelope = {
      id: this.nextEventId(),
      created: this.now(),
      type,
      data,
    };
    if (directory) envelope.location = { directory };
    return envelope;
  }

  private write(sub: Subscriber, envelope: EventEnvelope): void {
    if (sub.closed) return;
    const res = sub.res;
    if (res.writableEnded || res.destroyed) {
      this.remove(sub);
      return;
    }
    try {
      const ok = res.write(`id: ${envelope.id}\ndata: ${JSON.stringify(envelope)}\n\n`);
      if (ok) {
        sub.blockedSince = null;
      } else if (sub.blockedSince === null) {
        sub.blockedSince = this.now();
      }
    } catch {
      this.remove(sub);
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeat) return;
    this.heartbeat = setInterval(() => this.tick(), this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  private tick(): void {
    if (this.subscribers.size === 0) {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      return;
    }
    const now = this.now();
    for (const sub of [...this.subscribers]) {
      if (sub.closed) continue;
      const res = sub.res;
      if (res.writableEnded || res.destroyed) {
        this.remove(sub);
        continue;
      }
      // Volatile stream: drop consumers that cannot keep up instead of buffering forever.
      const backedUp =
        res.writableLength > this.maxBufferBytes ||
        (sub.blockedSince !== null && now - sub.blockedSince > this.maxBlockedMs);
      if (backedUp) {
        this.remove(sub);
        try {
          res.destroy();
        } catch {
          // Already gone.
        }
        continue;
      }
      try {
        const ok = res.write(": keep-alive\n\n");
        if (ok) sub.blockedSince = null;
      } catch {
        this.remove(sub);
      }
    }
  }

  private remove(sub: Subscriber): void {
    if (sub.closed) return;
    sub.closed = true;
    this.subscribers.delete(sub);
  }

  subscriberCount(): number {
    let count = 0;
    for (const sub of this.subscribers) if (!sub.closed) count += 1;
    return count;
  }

  closeAll(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const sub of [...this.subscribers]) {
      this.remove(sub);
      try {
        if (!sub.res.writableEnded) sub.res.end();
      } catch {
        // Already closed.
      }
    }
  }
}

function normalizeTypes(types: string[] | undefined): Set<string> | null {
  if (!types || types.length === 0) return null;
  const set = new Set<string>();
  for (const raw of types) {
    for (const part of raw.split(",")) {
      const type = part.trim();
      if (type) set.add(type);
    }
  }
  return set.size === 0 ? null : set;
}
