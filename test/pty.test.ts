import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";

const harnesses: FakePiHarness[] = [];

function makeHarness(): FakePiHarness {
  const harness = new FakePiHarness({ auth: ["opencode-go"] });
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
});

async function setup() {
  const harness = makeHarness();
  await harness.startRemote("local", 0);
  const paired = await pairHarness(harness);
  return { harness, ...paired };
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}` };
}

function wsPath(baseUrl: string, path: string, directory: string, extra: Record<string, string> = {}): string {
  const url = new URL(baseUrl);
  url.protocol = "ws:";
  url.pathname = path;
  url.searchParams.set("location[directory]", directory);
  for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value);
  return url.toString();
}

interface WsItem {
  binary: boolean;
  text: string;
  buffer?: Buffer;
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

class Inbox {
  readonly items: WsItem[] = [];
  private waiters: {
    predicate: () => boolean;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];
  closeCode?: number;
  readonly closed: Promise<number>;

  constructor(ws: WebSocket) {
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const buffer = toBuffer(data);
        this.items.push({ binary: true, text: "", buffer });
      } else {
        this.items.push({ binary: false, text: toBuffer(data).toString("utf8") });
      }
      this.flush();
    });
    ws.on("close", (code) => {
      this.closeCode = code;
      this.flush();
    });
    this.closed = new Promise((resolve) => ws.once("close", (code) => resolve(code)));
  }

  private flush() {
    const remaining = [];
    for (const waiter of this.waiters) {
      if (waiter.predicate()) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      } else {
        remaining.push(waiter);
      }
    }
    this.waiters = remaining;
  }

  text(): string {
    return this.items.filter((item) => !item.binary).map((item) => item.text).join("");
  }

  metaCursor(): number | undefined {
    const frame = this.items.find((item) => item.binary && item.buffer && item.buffer[0] === 0);
    if (!frame?.buffer) return undefined;
    const parsed = JSON.parse(frame.buffer.subarray(1).toString("utf8")) as { cursor?: unknown };
    return typeof parsed.cursor === "number" ? parsed.cursor : undefined;
  }

  async waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
    if (predicate()) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
          reject(new Error(`Timed out waiting for WebSocket data; have text=${JSON.stringify(this.text())}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
      // Check once more in case the condition became true before the waiter was registered.
      if (predicate()) {
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
        resolve();
      }
    });
  }
}

async function openWithInbox(
  url: string,
  options?: { headers?: Record<string, string> },
): Promise<{ ws: WebSocket; inbox: Inbox }> {
  const ws = new WebSocket(url, options);
  // Listen before awaiting `open`: the server writes replay + cursor immediately and frames can
  // arrive in the same tick as the open event, before a promise continuation attaches listeners.
  const inbox = new Inbox(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (error) => reject(error));
  });
  return { ws, inbox };
}

function openWsStatus(
  url: string,
  options?: { headers?: Record<string, string> },
): Promise<{ ws?: WebSocket; status?: number; error?: Error }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, options);
    let settled = false;
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      resolve({ ws });
    });
    ws.once("unexpected-response", (_req, res) => {
      if (settled) return;
      settled = true;
      res.resume();
      resolve({ status: res.statusCode });
      ws.terminate();
    });
    ws.once("error", (error) => {
      if (settled) return;
      settled = true;
      resolve({ error });
    });
  });
}

describe("PTY terminal", () => {
  it("creates, lists, updates and removes PTY sessions", async () => {
    const { harness, token, baseUrl } = await setup();
    const cwd = harness.cwd;
    const query = `?location[directory]=${encodeURIComponent(cwd)}`;
    const doc = await httpRequest(baseUrl, "GET", "/openapi.json", { token });
    expect(doc.json.paths["/api/pty"].get).toBeDefined();
    expect(doc.json.paths["/api/pty"].post).toBeDefined();
    expect(doc.json.paths["/api/pty/{ptyID}"].put).toBeDefined();
    expect(doc.json.paths["/api/pty/{ptyID}/connect-token"].post).toBeDefined();
    expect(doc.json.paths["/api/pty/{ptyID}/connect"].get["x-websocket"]).toBe(true);
    expect(doc.json.components.schemas.PtyInfo).toBeDefined();

    const created = await httpRequest(baseUrl, "POST", `/api/pty${query}`, {
      token,
      body: { cwd, command: "/bin/sleep", args: ["5"], title: "Sleeper" },
    });
    expect(created.status).toBe(200);
    expect(created.json.location).toEqual({ directory: cwd });
    const id = created.json.data.id as string;
    expect(id).toMatch(/^pty_/);
    expect(created.json.data).toMatchObject({
      title: "Sleeper",
      command: "/bin/sleep",
      args: ["5"],
      cwd,
      status: "running",
    });
    expect(created.json.data.pid).toBeGreaterThan(0);

    const listed = await httpRequest(baseUrl, "GET", `/api/pty${query}`, { token });
    expect(listed.status).toBe(200);
    expect(listed.json.data.map((item: any) => item.id)).toContain(id);
    const withoutQuery = await httpRequest(baseUrl, "GET", "/api/pty", { token });
    expect(withoutQuery.json.data.map((item: any) => item.id)).toContain(id);

    const fetched = await httpRequest(baseUrl, "GET", `/api/pty/${id}${query}`, { token });
    expect(fetched.status).toBe(200);
    expect(fetched.json.data.title).toBe("Sleeper");

    const updated = await httpRequest(baseUrl, "PUT", `/api/pty/${id}${query}`, {
      token,
      body: { title: "Renamed", size: { rows: 30, cols: 100 } },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.data.title).toBe("Renamed");
    expect(
      (await httpRequest(baseUrl, "PUT", `/api/pty/${id}${query}`, { token, body: { size: { rows: 0, cols: 10 } } })).status,
    ).toBe(400);

    const removed = await httpRequest(baseUrl, "DELETE", `/api/pty/${id}${query}`, { token });
    expect(removed.status).toBe(204);
    const gone = await httpRequest(baseUrl, "GET", `/api/pty/${id}${query}`, { token });
    expect(gone.status).toBe(404);
    expect(gone.json.name).toBe("PtyNotFoundError");

    // The mobile client creates terminals with only {cwd}: the adapter picks the login shell.
    const defaultShell = await httpRequest(baseUrl, "POST", `/api/pty${query}`, { token, body: { cwd } });
    expect(defaultShell.status).toBe(200);
    expect(defaultShell.json.data.status).toBe("running");
    expect(typeof defaultShell.json.data.command).toBe("string");
    expect(defaultShell.json.data.command.length).toBeGreaterThan(0);
    expect(
      (await httpRequest(baseUrl, "DELETE", `/api/pty/${defaultShell.json.data.id}${query}`, { token })).status,
    ).toBe(204);
  });

  it("streams PTY output and input over WebSocket, supports replay cursors and connect tickets", async () => {
    const { harness, token, baseUrl } = await setup();
    const cwd = harness.cwd;
    const query = `?location[directory]=${encodeURIComponent(cwd)}`;
    const script = "printf 'READY\\n'; while IFS= read -r line; do printf 'ECHO:%s\\n' \"$line\"; done";
    const created = await httpRequest(baseUrl, "POST", `/api/pty${query}`, {
      token,
      body: { cwd, command: "/bin/sh", args: ["-c", script], title: "Echo" },
    });
    expect(created.status).toBe(200);
    const id = created.json.data.id as string;

    const { ws, inbox } = await openWithInbox(wsPath(baseUrl, `/api/pty/${id}/connect`, cwd, { cursor: "0" }), {
      headers: authHeaders(token),
    });
    try {
      await inbox.waitFor(() => inbox.metaCursor() !== undefined && inbox.text().includes("READY"));
      expect(inbox.text()).toContain("READY");
      expect(inbox.metaCursor()).toBeGreaterThanOrEqual(0);

      ws.send("ping\n");
      await inbox.waitFor(() => inbox.text().includes("ECHO:ping"));

      // Reconnecting from cursor 0 replays retained output and reports the absolute cursor after replay.
      const { ws: replayWs, inbox: replayInbox } = await openWithInbox(
        wsPath(baseUrl, `/api/pty/${id}/connect`, cwd, { cursor: "0" }),
        { headers: authHeaders(token) },
      );
      try {
        await replayInbox.waitFor(() => replayInbox.metaCursor() !== undefined);
        expect(replayInbox.text()).toContain("READY");
        expect(replayInbox.metaCursor()).toBeGreaterThanOrEqual("READY\n".length);
      } finally {
        replayWs.close();
      }

      const resized = await httpRequest(baseUrl, "PUT", `/api/pty/${id}${query}`, {
        token,
        body: { size: { rows: 24, cols: 90 } },
      });
      expect(resized.status).toBe(200);

      // A cursor of -1 tails the session without replaying the older buffer.
      const { ws: tailWs, inbox: tailInbox } = await openWithInbox(
        wsPath(baseUrl, `/api/pty/${id}/connect`, cwd, { cursor: "-1" }),
        { headers: authHeaders(token) },
      );
      try {
        await tailInbox.waitFor(() => tailInbox.metaCursor() !== undefined);
        expect(tailInbox.text()).toBe("");
        tailWs.send("tail\n");
        await tailInbox.waitFor(() => tailInbox.text().includes("ECHO:tail"));
      } finally {
        tailWs.close();
      }

      const noHeader = await httpRequest(baseUrl, "POST", `/api/pty/${id}/connect-token${query}`, { token });
      expect(noHeader.status).toBe(403);
      const tokenRes = await httpRequest(baseUrl, "POST", `/api/pty/${id}/connect-token${query}`, {
        token,
        headers: { "x-opencode-ticket": "1" },
      });
      expect(tokenRes.status).toBe(200);
      expect(tokenRes.json.data.expires_in).toBe(60);
      const ticket = tokenRes.json.data.ticket as string;

      const { ws: ticketWs, inbox: ticketInbox } = await openWithInbox(
        wsPath(baseUrl, `/api/pty/${id}/connect`, cwd, { cursor: "-1", ticket }),
      );
      try {
        await ticketInbox.waitFor(() => ticketInbox.metaCursor() !== undefined);
        ticketWs.send("ticket\n");
        await ticketInbox.waitFor(() => ticketInbox.text().includes("ECHO:ticket"));
      } finally {
        ticketWs.close();
      }

      const reused = await openWsStatus(wsPath(baseUrl, `/api/pty/${id}/connect`, cwd, { ticket }));
      expect(reused.status).toBe(403);
    } finally {
      ws.close();
      await httpRequest(baseUrl, "DELETE", `/api/pty/${id}${query}`, { token });
    }
  }, 20000);

  it("reports process exit, sends a normal WebSocket close, and retains exited sessions", async () => {
    const { harness, token, baseUrl } = await setup();
    const cwd = harness.cwd;
    const query = `?location[directory]=${encodeURIComponent(cwd)}`;
    const created = await httpRequest(baseUrl, "POST", `/api/pty${query}`, {
      token,
      body: { cwd, command: "/bin/sh", args: ["-c", "printf 'BYE\\n'; sleep 0.5; exit 7"] },
    });
    expect(created.status).toBe(200);
    const id = created.json.data.id as string;
    const { inbox } = await openWithInbox(wsPath(baseUrl, `/api/pty/${id}/connect`, cwd, { cursor: "0" }), {
      headers: authHeaders(token),
    });
    await inbox.waitFor(() => inbox.text().includes("BYE") && inbox.closeCode !== undefined);
    expect(await inbox.closed).toBe(1000);

    const exited = await httpRequest(baseUrl, "GET", `/api/pty/${id}${query}`, { token });
    expect(exited.status).toBe(200);
    expect(exited.json.data.status).toBe("exited");
    expect(exited.json.data.exitCode).toBe(7);
    const listed = await httpRequest(baseUrl, "GET", `/api/pty${query}`, { token });
    expect(listed.json.data.find((item: any) => item.id === id)).toMatchObject({ status: "exited", exitCode: 7 });
    expect((await httpRequest(baseUrl, "DELETE", `/api/pty/${id}${query}`, { token })).status).toBe(204);
  });
});
