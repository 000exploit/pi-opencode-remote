import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { spawn as spawnPty, type IPty } from "@lydell/node-pty";
import { HttpError, errorMessage, randomBase64Url } from "./util.ts";

export type PtyStatus = "running" | "exited";

export interface PtyInfo {
  id: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  status: PtyStatus;
  pid: number;
  exitCode?: number;
}

export interface PtyCreateInput {
  command?: string;
  args?: string[];
  cwd?: string;
  title?: string;
  env?: Record<string, string>;
}

export interface PtyUpdateInput {
  title?: string;
  size?: { rows: number; cols: number };
}

export interface PtyAttachment {
  replay: string;
  cursor: number;
  write: (data: string) => void;
  activate: () => void;
  detach: () => void;
}

export class PtyExitedError extends Error {}

interface PtySubscriber {
  active: boolean;
  detached: boolean;
  pending: string[];
  end?: { exitCode?: number };
  onData: (chunk: string) => void;
  onEnd: (event: { exitCode?: number }) => void;
}

interface PtyRecord {
  info: PtyInfo;
  directory: string;
  pty: IPty;
  buffer: string;
  cursor: number;
  subscribers: Map<symbol, PtySubscriber>;
  removed: boolean;
}

const BUFFER_LIMIT = 2 * 1024 * 1024;
const EXITED_LIMIT = 25;
const TICKET_TTL_MS = 60_000;
const TICKET_LIMIT = 10_000;


type PtyEventSink = (
  type: "pty.created" | "pty.updated" | "pty.exited" | "pty.deleted",
  data: Record<string, unknown>,
  directory: string,
) => void;

interface PtyTicket {
  ptyID: string;
  directory?: string;
  expiresAt: number;
}

function copyInfo(info: PtyInfo): PtyInfo {
  return {
    id: info.id,
    title: info.title,
    command: info.command,
    args: [...info.args],
    cwd: info.cwd,
    status: info.status,
    pid: info.pid,
    ...(info.exitCode !== undefined ? { exitCode: info.exitCode } : {}),
  };
}

function samePath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  return resolve(a) === resolve(b);
}

export function selectDefaultShell(): string {
  const candidates = [process.env.SHELL, "/bin/zsh", "/bin/bash", "/bin/sh"];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return "/bin/sh";
}

function isLoginShell(command: string): boolean {
  const name = basename(command).toLowerCase().replace(/\.exe$/, "");
  return name === "bash" || name === "dash" || name === "fish" || name === "ksh" || name === "sh" || name === "zsh";
}

function validateCwd(requested: string | undefined, directory: string): string {
  const cwd = requested ? resolve(directory, requested) : resolve(directory);
  try {
    if (!statSync(cwd).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new HttpError(400, "InvalidRequestError", `PTY cwd is not an existing directory: ${cwd}`);
  }
  return cwd;
}

export class PtyManager {
  private readonly sessions = new Map<string, PtyRecord>();
  private readonly exitOrder: string[] = [];
  private readonly tickets = new Map<string, PtyTicket>();
  private readonly now: () => number;

  constructor(events: PtyEventSink, now: () => number = Date.now) {
    this.events = events;
    this.now = now;
  }

  private readonly events: PtyEventSink;

  list(directory?: string): PtyInfo[] {
    const wanted = directory ? resolve(directory) : undefined;
    const out: PtyInfo[] = [];
    for (const record of this.sessions.values()) {
      if (wanted && resolve(record.directory) !== wanted) continue;
      out.push(copyInfo(record.info));
    }
    return out;
  }

  get(id: string): PtyInfo | undefined {
    const record = this.sessions.get(id);
    return record ? copyInfo(record.info) : undefined;
  }

  private require(id: string): PtyRecord {
    const record = this.sessions.get(id);
    if (!record) throw new HttpError(404, "PtyNotFoundError", `PTY session not found: ${id}`, { ptyID: id });
    return record;
  }

  private notifyEnd(record: PtyRecord, event: { exitCode?: number }): void {
    const subscribers = [...record.subscribers.values()];
    record.subscribers.clear();
    for (const subscriber of subscribers) {
      if (!subscriber.active) {
        subscriber.end = event;
        continue;
      }
      try {
        subscriber.onEnd(event);
      } catch {
        // The transport is already gone.
      }
    }
  }

  private teardown(record: PtyRecord): void {
    record.removed = true;
    for (const subscriber of record.subscribers.values()) subscriber.detached = true;
    record.subscribers.clear();
    try {
      record.pty.kill("SIGTERM");
    } catch {
      // Ignore; the process may have exited already.
    }
    const killTimer = setTimeout(() => {
      try {
        if (record.info.status === "running") record.pty.kill("SIGKILL");
      } catch {
        // Ignore.
      }
    }, 500);
    killTimer.unref?.();
  }

  private removeSession(record: PtyRecord, publishDeleted: boolean): void {
    const id = record.info.id;
    if (this.sessions.get(id) !== record) return;
    this.sessions.delete(id);
    const index = this.exitOrder.indexOf(id);
    if (index !== -1) this.exitOrder.splice(index, 1);
    const subscribers = [...record.subscribers.values()];
    const wasRunning = record.info.status === "running";
    this.teardown(record);
    if (wasRunning || subscribers.length > 0) {
      // OpenCode's teardown ends attachments when a session is removed.
      for (const subscriber of subscribers) {
        if (!subscriber.active) continue;
        try {
          subscriber.onEnd({});
        } catch {
          // Ignore.
        }
      }
    }
    if (publishDeleted) this.events("pty.deleted", { id }, record.directory);
  }

  private handleOutputText(record: PtyRecord, text: string): void {
    if (!text) return;
    record.cursor += text.length;
    record.buffer += text;
    if (record.buffer.length > BUFFER_LIMIT) {
      record.buffer = record.buffer.slice(record.buffer.length - BUFFER_LIMIT);
    }
    for (const [token, subscriber] of [...record.subscribers.entries()]) {
      if (subscriber.detached) continue;
      if (!subscriber.active) {
        subscriber.pending.push(text);
        continue;
      }
      try {
        subscriber.onData(text);
      } catch {
        record.subscribers.delete(token);
      }
    }
  }

  private handleExit(record: PtyRecord, exitCode: number): void {
    if (record.removed || record.info.status === "exited") return;
    record.info.status = "exited";
    record.info.exitCode = exitCode;
    this.notifyEnd(record, { exitCode });
    this.exitOrder.push(record.info.id);
    this.events("pty.exited", { id: record.info.id, exitCode }, record.directory);
    while (this.exitOrder.length > EXITED_LIMIT) {
      const oldestId = this.exitOrder[0];
      if (!oldestId) break;
      const oldest = this.sessions.get(oldestId);
      if (!oldest) {
        this.exitOrder.shift();
        continue;
      }
      this.removeSession(oldest, true);
    }
  }

  async create(input: PtyCreateInput, directory: string): Promise<PtyInfo> {
    const location = resolve(directory);
    const command = input.command?.trim() || selectDefaultShell();
    const args = [...(input.args ?? [])];
    if (isLoginShell(command)) args.push("-l");
    const cwd = validateCwd(input.cwd, location);
    const title = input.title?.trim() || undefined;
    const id = `pty_${Date.now().toString(36)}${randomBase64Url(5).replace(/[^A-Za-z0-9]/g, "")}`;
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...(input.env ?? {}),
      TERM: "xterm-256color",
      OPENCODE_TERMINAL: "1",
    };
    let pty: IPty;
    try {
      pty = spawnPty(command, args, {
        name: "xterm-256color",
        cols: 80,
        rows: 24,
        cwd,
        env,
      });
    } catch (error) {
      throw new HttpError(503, "ServiceUnavailableError", `PTY sessions are unavailable: ${errorMessage(error)}`, {
        service: "pty",
      });
    }
    const info: PtyInfo = {
      id,
      title: title ?? `Terminal ${id.slice(-4)}`,
      command,
      args,
      cwd,
      status: "running",
      pid: Math.max(0, Math.trunc(pty.pid)),
    };
    const record: PtyRecord = {
      info,
      directory: location,
      pty,
      buffer: "",
      cursor: 0,
      subscribers: new Map(),
      removed: false,
    };
    pty.onData((chunk) => {
      if (record.removed || record.info.status !== "running") return;
      this.handleOutputText(record, chunk);
    });
    pty.onExit(({ exitCode }) => {
      this.handleExit(record, Math.max(0, Math.trunc(exitCode)));
    });
    this.sessions.set(id, record);
    this.events("pty.created", { info: copyInfo(info) }, location);
    return copyInfo(info);
  }

  update(id: string, input: PtyUpdateInput): PtyInfo {
    const record = this.require(id);
    if (input.title !== undefined) {
      if (!input.title) record.info.title = record.info.title;
      else record.info.title = input.title;
    }
    if (input.size && record.info.status === "running") {
      try {
        record.pty.resize(input.size.cols, input.size.rows);
      } catch {
        // The process may have exited between the status check and resize.
      }
    }
    this.events("pty.updated", { info: copyInfo(record.info) }, record.directory);
    return copyInfo(record.info);
  }

  remove(id: string): void {
    const record = this.require(id);
    this.removeSession(record, true);
  }

  write(id: string, data: string): void {
    const record = this.sessions.get(id);
    if (!record || record.info.status !== "running" || record.removed) return;
    try {
      record.pty.write(data);
    } catch {
      // The process may have exited between the status check and write.
    }
  }

  attach(
    id: string,
    cursor: number | undefined,
    handlers: { onData: (chunk: string) => void; onEnd: (event: { exitCode?: number }) => void },
  ): PtyAttachment {
    const record = this.require(id);
    if (record.info.status !== "running" || record.removed) throw new PtyExitedError("session exited");
    const token = Symbol("pty-subscriber");
    const subscriber: PtySubscriber = {
      active: false,
      detached: false,
      pending: [],
      onData: handlers.onData,
      onEnd: handlers.onEnd,
    };
    record.subscribers.set(token, subscriber);
    const end = record.cursor;
    const from = cursor === -1 ? end : cursor !== undefined && Number.isSafeInteger(cursor) ? Math.max(0, cursor) : 0;
    const replay = record.buffer.slice(Math.max(0, from - (end - record.buffer.length)));
    return {
      replay,
      cursor: end,
      write: (data: string) => {
        this.write(id, data);
      },
      activate: () => {
        if (subscriber.active || subscriber.detached) return;
        subscriber.active = true;
        try {
          for (const chunk of subscriber.pending.splice(0)) subscriber.onData(chunk);
          if (subscriber.end) subscriber.onEnd(subscriber.end);
        } catch {
          record.subscribers.delete(token);
        }
      },
      detach: () => {
        subscriber.detached = true;
        subscriber.pending.length = 0;
        subscriber.end = undefined;
        record.subscribers.delete(token);
      },
    };
  }

  issueTicket(id: string, directory?: string): { ticket: string; expires_in: number } {
    this.require(id);
    const now = this.now();
    for (const [key, value] of this.tickets) {
      if (value.expiresAt <= now) this.tickets.delete(key);
    }
    if (this.tickets.size >= TICKET_LIMIT) {
      const oldest = this.tickets.keys().next().value;
      if (oldest) this.tickets.delete(oldest);
    }
    const ticket = randomUUID();
    this.tickets.set(ticket, {
      ptyID: id,
      ...(directory ? { directory: resolve(directory) } : {}),
      expiresAt: now + TICKET_TTL_MS,
    });
    return { ticket, expires_in: Math.round(TICKET_TTL_MS / 1000) };
  }

  consumeTicket(ticket: string, id: string, directory?: string): boolean {
    const stored = this.tickets.get(ticket);
    if (!stored) return false;
    this.tickets.delete(ticket);
    if (stored.expiresAt <= this.now()) return false;
    if (stored.ptyID !== id) return false;
    if (stored.directory && directory && !samePath(stored.directory, directory)) return false;
    if (stored.directory && !directory) return false;
    return true;
  }

  async closeAll(): Promise<void> {
    const records = [...this.sessions.values()];
    this.sessions.clear();
    this.exitOrder.length = 0;
    this.tickets.clear();
    for (const record of records) {
      record.removed = true;
      for (const subscriber of record.subscribers.values()) {
        subscriber.detached = true;
        try {
          subscriber.onEnd({});
        } catch {
          // Ignore.
        }
      }
      record.subscribers.clear();
      try {
        record.pty.kill("SIGTERM");
      } catch {
        // Ignore.
      }
    }
  }
}
