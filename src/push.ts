import { createCipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError, asBoolean, asNumber, asString, isRecord, randomBase64Url } from "./util.ts";

export const PUSH_CONTEXT = "OpenCode mobile notifications v2";
const MAX_MESSAGE_BYTES = 2600;
const MAX_BODY_CHARS = 200;
const SEND_ATTEMPTS = 3;
const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type PushLevel = "all" | "attention" | "none";
export type PushPlatform = "android" | "ios";

export interface PushBell {
  level: PushLevel;
  until?: number;
}

export interface PushSettings {
  paused: boolean;
  until?: number;
}

export interface PushDeviceSettings {
  default: PushLevel;
}

export interface PushDeviceInfo {
  id: string;
  name: string;
  platform: PushPlatform;
  expiresAt: number;
  settings: PushDeviceSettings;
  paused: boolean;
  sessions: Record<string, PushBell>;
  time: { created: number; updated: number };
}

export interface PushInfo {
  settings: PushSettings;
  devices: PushDeviceInfo[];
  sessions: Record<string, PushBell>;
}

interface StoredDevice {
  id: string;
  name: string;
  platform: PushPlatform;
  callbackURL: string;
  expiresAt: number;
  phoneKey: string;
  serverKey: string;
  secret: string;
  settings: PushDeviceSettings;
  sessions: Record<string, PushBell>;
  paused: boolean;
  createdAt: number;
  updatedAt: number;
}

interface PushState {
  version: 1;
  settings: PushSettings;
  sessions: Record<string, PushBell>;
  devices: Record<string, StoredDevice>;
}

export interface PushNotification {
  id: string;
  type: "turn" | "form" | "permission" | "plugin";
  sessionID: string;
  directory: string;
  time: number;
  title: string;
  body: string;
  data: Record<string, unknown>;
  attention: boolean;
}

export interface PushServiceOptions {
  stateDir: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}

function isLevel(value: unknown): value is PushLevel {
  return value === "all" || value === "attention" || value === "none";
}

function isPlatform(value: unknown): value is PushPlatform {
  return value === "android" || value === "ios";
}

function validCallbackURL(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function agree(phoneKey: string, id: string): { serverKey: string; secret: string } | undefined {
  const phone = Buffer.from(phoneKey, "base64");
  if (phone.toString("base64") !== phoneKey) return undefined;
  if (phone.length !== 65 || phone[0] !== 4) return undefined;
  try {
    const server = createECDH("prime256v1");
    server.generateKeys();
    const shared = server.computeSecret(phone);
    const secret = Buffer.from(hkdfSync("sha256", shared, Buffer.from(id, "utf8"), PUSH_CONTEXT, 32)).toString("base64");
    return { serverKey: server.getPublicKey("base64"), secret };
  } catch {
    return undefined;
  }
}

function seal(secret: string, id: string, plaintext: string, nonce = randomBytes(12)): string {
  const cipher = createCipheriv("aes-256-gcm", Buffer.from(secret, "base64"), nonce);
  cipher.setAAD(Buffer.from(`${PUSH_CONTEXT}:${id}`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString("base64");
}

function shorten(text: string, bytes: number): string | undefined {
  const chars = Array.from(text);
  let dropped = 0;
  while (chars.length > 0 && dropped < bytes + 3) {
    const popped = chars.pop();
    dropped += Buffer.byteLength(JSON.stringify(popped ?? ""), "utf8") - 2;
  }
  if (chars.length === 0) return undefined;
  return chars.join("") + "…";
}

type Over = (data: Record<string, unknown>) => number;
type CutStep = (data: Record<string, unknown>, over: Over) => Record<string, unknown>;

const cutResources: CutStep = (data, over) => {
  const all = Array.isArray(data.resources) ? (data.resources as string[]) : undefined;
  if (!all) return data;
  const cut = (kept: string[]): Record<string, unknown> => ({
    ...data,
    resources: kept,
    ...(kept.length < all.length ? { resourceCount: all.length } : {}),
    truncated: true,
  });
  const kept: string[] = [];
  for (const item of all) {
    const bytes = over(cut([...kept, item]));
    if (bytes > 0) {
      const short = shorten(item, bytes);
      return cut(short === undefined ? kept : [...kept, short]);
    }
    kept.push(item);
  }
  return cut(kept);
};

const cutField =
  (change: (field: Record<string, unknown>, over: (field: Record<string, unknown>) => number) => Record<string, unknown> | undefined): CutStep =>
  (data, over) => {
    const fields = Array.isArray(data.fields) ? (data.fields as Record<string, unknown>[]) : [];
    const field = fields[0];
    if (!isRecord(field)) return data;
    const cut = (next: Record<string, unknown>): Record<string, unknown> => ({
      ...data,
      fields: [next],
      truncated: true,
    });
    const changed = change(field, (next) => over(cut(next)));
    return changed ? cut(changed) : data;
  };

const CUT_STEPS: CutStep[] = [
  (data) => (data.inlineReply ? { ...data, inlineReply: undefined, truncated: true } : data),
  (data) => (data.text === undefined ? data : { ...data, text: undefined, truncated: true }),
  (data, over) => {
    const error = isRecord(data.error) ? data.error : undefined;
    if (!error || error.message === undefined) return data;
    const marked = { ...data, truncated: true };
    const message = shorten(String(error.message), over(marked));
    return {
      ...marked,
      error: { ...error, ...(message !== undefined ? { message } : {}) },
    };
  },
  cutResources,
  cutField((field) => {
    const options = Array.isArray(field.options) ? (field.options as Record<string, unknown>[]) : undefined;
    if (!options?.some((option) => option.description !== undefined)) return undefined;
    return {
      ...field,
      options: options.map((option) => ({ label: option.label, ...(option.value !== undefined ? { value: option.value } : {}) })),
    };
  }),
  cutField((field, over) => {
    if (field.description === undefined) return undefined;
    const description = shorten(String(field.description), over(field));
    return { ...field, ...(description !== undefined ? { description } : {}) };
  }),
];

export function pushMessage(notification: PushNotification): string {
  const chars = Array.from(notification.body);
  const body = chars.length > MAX_BODY_CHARS ? chars.slice(0, MAX_BODY_CHARS - 1).join("") + "…" : notification.body;
  const make = (data: Record<string, unknown>, directory?: string) =>
    JSON.stringify({
      v: 1,
      type: notification.type,
      id: notification.id,
      time: notification.time,
      sessionID: notification.sessionID,
      directory,
      ...(notification.attention ? { attention: true } : {}),
      title: notification.title,
      body,
      data,
    });
  const initial = make(notification.data, notification.directory);
  if (Buffer.byteLength(initial, "utf8") <= MAX_MESSAGE_BYTES) return initial;
  const over: Over = (data) => Buffer.byteLength(make(data, notification.directory), "utf8") - MAX_MESSAGE_BYTES;
  let data = notification.data;
  for (const step of CUT_STEPS) {
    const next = step(data, over);
    if (next === data) continue;
    data = next;
    const serialized = make(data, notification.directory);
    if (Buffer.byteLength(serialized, "utf8") <= MAX_MESSAGE_BYTES) return serialized;
  }
  const ids: Record<string, unknown> = { truncated: true };
  for (const key of [
    "requestID",
    "formID",
    "replySessionID",
    "kind",
    "fieldCount",
    "decisions",
    "outcome",
    "messageID",
    "idleMessageID",
    "background",
  ]) {
    if (data[key] !== undefined) ids[key] = data[key];
  }
  return make(ids);
}

export class PushService {
  private readonly file: string;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private readonly retryDelayMs: number;
  private state: PushState = { version: 1, settings: { paused: false }, sessions: {}, devices: {} };
  /** Which devices received each notification id, so a clear reaches only them. */
  private readonly sent = new Map<string, { sessionID: string; devices: string[] }>();

  constructor(options: PushServiceOptions) {
    this.file = join(options.stateDir, "push.json");
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      if (!isRecord(raw)) return;
      const settings = isRecord(raw.settings) ? raw.settings : {};
      const state: PushState = {
        version: 1,
        settings: {
          paused: settings.paused === true,
          ...(asNumber(settings.until) !== undefined ? { until: asNumber(settings.until) } : {}),
        },
        sessions: isRecord(raw.sessions) ? (raw.sessions as Record<string, PushBell>) : {},
        devices: isRecord(raw.devices) ? (raw.devices as Record<string, StoredDevice>) : {},
      };
      this.state = state;
    } catch {
      this.state = { version: 1, settings: { paused: false }, sessions: {}, devices: {} };
    }
  }

  private save(): void {
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      const temp = `${this.file}.${randomBase64Url(6)}.tmp`;
      writeFileSync(temp, JSON.stringify(this.state, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(temp, this.file);
      try {
        chmodSync(this.file, 0o600);
      } catch {
        // Best effort on platforms without POSIX modes.
      }
    } catch {
      // Persistence is best effort; push still works for this process lifetime.
    }
  }

  private liveSettings(): PushSettings {
    const settings = this.state.settings;
    if (settings.until !== undefined && settings.until <= this.now()) return { paused: false };
    return { paused: settings.paused, ...(settings.until !== undefined ? { until: settings.until } : {}) };
  }

  private liveBells(bells: Record<string, PushBell>): Record<string, PushBell> {
    const now = this.now();
    const live: Record<string, PushBell> = {};
    for (const [sessionID, bell] of Object.entries(bells ?? {})) {
      if (!isRecord(bell) || !isLevel(bell.level)) continue;
      if (bell.until !== undefined && bell.until <= now) continue;
      live[sessionID] = { level: bell.level, ...(bell.until !== undefined ? { until: bell.until } : {}) };
    }
    return live;
  }

  private prune(): void {
    const now = this.now();
    let changed = false;
    for (const [id, device] of Object.entries(this.state.devices)) {
      if (!device || device.expiresAt <= now) {
        delete this.state.devices[id];
        changed = true;
      }
    }
    const liveSessions = this.liveBells(this.state.sessions);
    if (Object.keys(liveSessions).length !== Object.keys(this.state.sessions ?? {}).length) {
      this.state.sessions = liveSessions;
      changed = true;
    }
    if (this.state.settings.until !== undefined && this.state.settings.until <= now) {
      this.state.settings = { paused: false };
      changed = true;
    }
    if (changed) this.save();
  }

  private toDevice(device: StoredDevice): PushDeviceInfo {
    return {
      id: device.id,
      name: device.name,
      platform: device.platform,
      expiresAt: device.expiresAt,
      settings: device.settings,
      paused: device.paused,
      sessions: this.liveBells(device.sessions ?? {}),
      time: { created: device.createdAt, updated: device.updatedAt },
    };
  }

  hasDevices(): boolean {
    this.prune();
    return Object.keys(this.state.devices).length > 0;
  }

  info(): PushInfo {
    this.prune();
    const devices = Object.values(this.state.devices).map((device) => this.toDevice(device));
    return {
      settings: this.liveSettings(),
      devices,
      sessions: this.liveBells(this.state.sessions),
    };
  }

  register(id: string, payload: unknown): { publicKey: string } {
    this.prune();
    if (!DEVICE_ID_RE.test(id)) throw new HttpError(400, "InvalidRequestError", "deviceID must be a lowercase UUID");
    if (!isRecord(payload)) throw new HttpError(400, "InvalidRequestError", "Push device body must be a JSON object");
    const callbackURL = asString(payload.callbackURL);
    const expiresAt = asNumber(payload.expiresAt);
    const publicKey = asString(payload.publicKey);
    const platform = payload.platform;
    const name = asString(payload.name);
    if (!callbackURL || !validCallbackURL(callbackURL)) {
      throw new HttpError(400, "InvalidRequestError", "callbackURL must be an https URL with no username or password");
    }
    if (expiresAt === undefined || expiresAt <= this.now()) {
      throw new HttpError(400, "InvalidRequestError", "expiresAt must be in the future");
    }
    if (!name) throw new HttpError(400, "InvalidRequestError", "name is required");
    if (!isPlatform(platform)) throw new HttpError(400, "InvalidRequestError", "platform must be ios or android");
    if (!publicKey) throw new HttpError(400, "InvalidRequestError", "publicKey is required");
    let settings: PushDeviceSettings | undefined;
    if (payload.settings !== undefined) {
      if (!isRecord(payload.settings) || !isLevel(payload.settings.default)) {
        throw new HttpError(400, "InvalidRequestError", "settings.default must be all, attention or none");
      }
      settings = { default: payload.settings.default };
    }
    const now = this.now();
    const existing = this.state.devices[id];
    const nextSettings = settings ?? existing?.settings ?? { default: "all" as const };
    if (existing && existing.phoneKey === publicKey) {
      this.state.devices[id] = {
        ...existing,
        name,
        platform,
        callbackURL,
        expiresAt,
        settings: nextSettings,
        updatedAt: now,
      };
      this.save();
      return { publicKey: existing.serverKey };
    }
    const agreement = agree(publicKey, id);
    if (!agreement) {
      throw new HttpError(400, "InvalidRequestError", "publicKey must be a base64 uncompressed P-256 public key");
    }
    this.state.devices[id] = {
      id,
      name,
      platform,
      callbackURL,
      expiresAt,
      phoneKey: publicKey,
      serverKey: agreement.serverKey,
      secret: agreement.secret,
      settings: nextSettings,
      sessions: existing?.sessions ?? {},
      paused: existing?.paused ?? false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.save();
    return { publicKey: agreement.serverKey };
  }

  remove(id: string): void {
    if (!this.state.devices[id]) return;
    delete this.state.devices[id];
    this.save();
  }

  private removeGone(id: string, callbackURL: string): void {
    const device = this.state.devices[id];
    if (!device || device.callbackURL !== callbackURL) return;
    delete this.state.devices[id];
    this.save();
  }

  private requireDevice(id: string): StoredDevice {
    this.prune();
    const device = this.state.devices[id];
    if (!device) throw new HttpError(404, "PushDeviceNotFoundError", `No phone registered with ID ${id}.`);
    return device;
  }

  update(id: string, payload: unknown): PushDeviceInfo {
    if (!isRecord(payload)) throw new HttpError(400, "InvalidRequestError", "Push device patch must be a JSON object");
    const device = this.requireDevice(id);
    if (payload.paused !== undefined) {
      const paused = asBoolean(payload.paused);
      if (paused === undefined) throw new HttpError(400, "InvalidRequestError", "paused must be a boolean");
      device.paused = paused;
    }
    if (payload.settings !== undefined) {
      if (!isRecord(payload.settings) || !isLevel(payload.settings.default)) {
        throw new HttpError(400, "InvalidRequestError", "settings.default must be all, attention or none");
      }
      device.settings = { default: payload.settings.default };
    }
    device.updatedAt = this.now();
    this.state.devices[id] = device;
    this.save();
    return this.toDevice(device);
  }

  private checkBell(payload: unknown): PushBell {
    if (!isRecord(payload) || !isLevel(payload.level)) {
      throw new HttpError(400, "InvalidRequestError", "level must be all, attention or none");
    }
    const until = payload.until;
    if (until !== undefined && (typeof until !== "number" || !Number.isFinite(until) || until < 0)) {
      throw new HttpError(400, "InvalidRequestError", "until must be a non-negative epoch millisecond timestamp");
    }
    if (typeof until === "number" && until <= this.now()) {
      throw new HttpError(400, "InvalidRequestError", "until must be in the future");
    }
    return { level: payload.level, ...(typeof until === "number" ? { until } : {}) };
  }

  setDeviceBell(deviceID: string, sessionID: string, payload: unknown): PushBell {
    const device = this.requireDevice(deviceID);
    const bell = this.checkBell(payload);
    device.sessions = { ...(device.sessions ?? {}), [sessionID]: bell };
    device.updatedAt = this.now();
    this.state.devices[deviceID] = device;
    this.save();
    return bell;
  }

  removeDeviceBell(deviceID: string, sessionID: string): void {
    const device = this.requireDevice(deviceID);
    if (device.sessions && sessionID in device.sessions) {
      delete device.sessions[sessionID];
      device.updatedAt = this.now();
      this.state.devices[deviceID] = device;
      this.save();
    }
  }

  setSessionBell(sessionID: string, payload: unknown): PushBell {
    if (!sessionID) throw new HttpError(400, "InvalidRequestError", "sessionID is required");
    const bell = this.checkBell(payload);
    this.state.sessions = { ...(this.state.sessions ?? {}), [sessionID]: bell };
    this.save();
    return bell;
  }

  removeSessionBell(sessionID: string): void {
    if (this.state.sessions && sessionID in this.state.sessions) {
      delete this.state.sessions[sessionID];
      this.save();
    }
  }

  setSettings(payload: unknown): PushSettings {
    if (!isRecord(payload)) throw new HttpError(400, "InvalidRequestError", "Push settings body must be a JSON object");
    const paused = asBoolean(payload.paused);
    if (paused === undefined) throw new HttpError(400, "InvalidRequestError", "paused must be a boolean");
    const until = payload.until;
    if (until !== undefined && (typeof until !== "number" || !Number.isFinite(until) || until < 0)) {
      throw new HttpError(400, "InvalidRequestError", "until must be a non-negative epoch millisecond timestamp");
    }
    const settings: PushSettings = { paused, ...(typeof until === "number" ? { until } : {}) };
    this.state.settings = settings;
    this.save();
    return settings;
  }

  private levelFor(device: StoredDevice, shared: Record<string, PushBell>, sessionID: string): PushLevel {
    return (
      this.liveBells(device.sessions ?? {})[sessionID]?.level ??
      shared[sessionID]?.level ??
      device.settings.default
    );
  }

  private async deliver(notification: PushNotification): Promise<void> {
    this.prune();
    const settings = this.liveSettings();
    if (settings.paused) return;
    const shared = this.liveBells(this.state.sessions);
    const devices = Object.values(this.state.devices).filter((device) => {
      if (device.paused) return false;
      const wanted = this.levelFor(device, shared, notification.sessionID);
      if (wanted === "none") return false;
      if (wanted === "attention" && !notification.attention) return false;
      return true;
    });
    if (devices.length === 0) return;
    const sent = this.sent.get(notification.id);
    this.sent.set(notification.id, {
      sessionID: notification.sessionID,
      devices: [...new Set([...(sent?.devices ?? []), ...devices.map((device) => device.id)])],
    });
    const text = pushMessage(notification);
    await Promise.all(devices.map((device) => this.pushDevice(device, text, false)));
  }

  send(notification: PushNotification): void {
    void this.deliver(notification).catch(() => undefined);
  }

  private async clearIds(ids: string[], time: number): Promise<void> {
    if (ids.length === 0) return;
    this.prune();
    const cleared: { id: string; sessionID: string; devices: string[] }[] = [];
    for (const id of ids) {
      const sent = this.sent.get(id);
      this.sent.delete(id);
      if (sent) cleared.push({ id, ...sent });
    }
    if (cleared.length === 0) return;
    const targets = Object.values(this.state.devices);
    await Promise.all(
      cleared.flatMap((item) =>
        targets
          .filter((device) => item.devices.includes(device.id))
          .map((device) =>
            this.pushDevice(device, JSON.stringify({ v: 1, type: "clear", ids: [item.id], time }), true),
          ),
      ),
    );
  }

  clear(ids: string[], time: number): void {
    void this.clearIds(ids, time).catch(() => undefined);
  }

  clearSession(sessionID: string, time: number): void {
    const ids = [...this.sent.entries()]
      .filter(([, value]) => value.sessionID === sessionID)
      .map(([id]) => id);
    if (ids.length > 0) this.clear(ids, time);
  }

  private async pushDevice(device: StoredDevice, text: string, silent: boolean): Promise<void> {
    const box = seal(device.secret, device.id, text);
    for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
      let status: number | undefined;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        timer.unref?.();
        const response = await this.fetchImpl(device.callbackURL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(silent ? { box, silent: true } : { box }),
          redirect: "manual",
          signal: controller.signal,
        });
        clearTimeout(timer);
        status = response.status;
        try {
          await response.text();
        } catch {
          // Body is irrelevant.
        }
      } catch {
        status = undefined;
      }
      if (status === 404 || status === 410) {
        this.removeGone(device.id, device.callbackURL);
        return;
      }
      if (status !== undefined && status < 300) return;
      if (status !== undefined && status < 500) return;
      if (attempt < SEND_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      }
    }
  }
}
