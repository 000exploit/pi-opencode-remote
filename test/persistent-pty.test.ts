import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { type RawData } from "ws";
import { TerminalScreen } from "../src/persistent-pty.ts";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";
import { SseClient } from "./helpers/sse.ts";

const harnesses: FakePiHarness[] = [];

function makeHarness(): FakePiHarness {
  const harness = new FakePiHarness({ auth: ["opencode-go"] });
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
});

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}` };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

function textFrame(cols: number, rows: number, text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const frame = Buffer.alloc(5 + payload.length);
  frame[0] = 1;
  frame.writeUInt16BE(cols, 1);
  frame.writeUInt16BE(rows, 3);
  payload.copy(frame, 5);
  return frame;
}

function controlFrame(cols: number, rows: number): Buffer {
  const frame = Buffer.alloc(5);
  frame[0] = 0;
  frame.writeUInt16BE(cols, 1);
  frame.writeUInt16BE(rows, 3);
  return frame;
}

interface WireMessage {
  type?: string;
  [key: string]: any;
}

class PersistentInbox {
  readonly binary: Buffer[] = [];
  readonly messages: WireMessage[] = [];
  closeCode?: number;
  closeReason = "";
  readonly closed: Promise<void>;
  private waiters: {
    predicate: () => boolean;
    resolve: () => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];

  constructor(readonly ws: WebSocket) {
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        this.binary.push(toBuffer(data));
      } else {
        try {
          const parsed = JSON.parse(toBuffer(data).toString("utf8")) as WireMessage;
          if (parsed && typeof parsed === "object") this.messages.push(parsed);
        } catch {
          // Ignore malformed control message.
        }
      }
      this.flush();
    });
    ws.on("close", (code, reason) => {
      this.closeCode = code;
      this.closeReason = reason.toString();
      this.flush();
    });
    this.closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
  }

  private flush(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate()) {
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((item) => item !== waiter);
        waiter.resolve();
      }
    }
  }

  output(): string {
    return Buffer.concat(this.binary).toString("utf8");
  }

  async waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
    if (predicate()) return;
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((item) => item !== waiter);
          reject(
            new Error(
              `Timed out waiting for WS condition; messages=${JSON.stringify(this.messages)} output=${JSON.stringify(this.output())}`,
            ),
          );
        }, timeoutMs),
      };
      this.waiters.push(waiter);
      if (predicate()) {
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((item) => item !== waiter);
        resolve();
      }
    });
  }

  async waitForType(type: string, predicate?: (message: WireMessage) => boolean, timeoutMs = 6000): Promise<WireMessage> {
    let found: WireMessage | undefined;
    await this.waitFor(() => {
      const match = this.messages.find((message) => message.type === type && (!predicate || predicate(message)));
      if (match) found = match;
      return Boolean(match);
    }, timeoutMs);
    return found!;
  }
}

async function openPersistentSocket(
  baseUrl: string,
  ptyID: string,
  query: Record<string, string>,
  options?: { headers?: Record<string, string> },
): Promise<{ ws: WebSocket; inbox: PersistentInbox }> {
  const url = new URL(baseUrl);
  url.protocol = "ws:";
  url.pathname = `/api/experimental/persistent-pty/${encodeURIComponent(ptyID)}/connect`;
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const ws = new WebSocket(url.toString(), options);
  const inbox = new PersistentInbox(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", (error) => reject(error));
  });
  return { ws, inbox };
}

function openPersistentStatus(
  baseUrl: string,
  ptyID: string,
  query: Record<string, string>,
  options?: { headers?: Record<string, string> },
): Promise<{ ws?: WebSocket; status?: number }> {
  const url = new URL(baseUrl);
  url.protocol = "ws:";
  url.pathname = `/api/experimental/persistent-pty/${encodeURIComponent(ptyID)}/connect`;
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return new Promise((resolve) => {
    const ws = new WebSocket(url.toString(), options);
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
    ws.once("error", () => {
      if (settled) return;
      settled = true;
      resolve({});
    });
  });
}

async function setup() {
  const harness = makeHarness();
  await harness.startRemote("local", 0);
  const paired = await pairHarness(harness);
  return { harness, ...paired };
}

async function createTerminal(
  baseUrl: string,
  token: string,
  sessionID: string,
  body: Record<string, unknown>,
) {
  return httpRequest(baseUrl, "POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/terminal`, {
    token,
    body: {
      args: [],
      title: "terminal",
      env: {},
      ...body,
    },
  });
}

async function waitForSnapshotText(baseUrl: string, token: string, ptyID: string, text: string) {
  return waitUntil(async () => {
    const response = await httpRequest(baseUrl, "GET", `/api/experimental/persistent-pty/${ptyID}/snapshot`, {
      token,
    });
    if (response.status !== 200) return undefined;
    return typeof response.json.data.text === "string" && response.json.data.text.includes(text)
      ? response.json
      : undefined;
  });
}

async function waitForTerminal(
  baseUrl: string,
  token: string,
  ptyID: string,
  predicate: (info: any) => boolean,
) {
  return waitUntil(async () => {
    const response = await httpRequest(baseUrl, "GET", `/api/experimental/persistent-pty/${ptyID}`, { token });
    if (response.status !== 200) return undefined;
    return predicate(response.json.data) ? response.json.data : undefined;
  });
}

async function nextSseEvent(sse: SseClient, type: string, predicate?: (event: any) => boolean): Promise<any> {
  return waitUntil(async () => {
    try {
      while (true) {
        const event = await sse.next(500);
        if (event.type === type && (!predicate || predicate(event))) return event;
      }
    } catch {
      return undefined;
    }
  }, 6000);
}

describe("persistent PTY terminal", () => {
  it("creates, lists, snapshots and reads the session's controlled terminal", async () => {
    const { harness, token, baseUrl } = await setup();
    const cwd = harness.cwd;
    const sessionID = "ses_persistent_read";
    const doc = (await httpRequest(baseUrl, "GET", "/openapi.json", { token })).json;
    expect(doc.paths["/api/experimental/session/{sessionID}/terminal"].get.operationId).toBe(
      "experimental.persistentPty.list",
    );
    expect(doc.paths["/api/experimental/session/{sessionID}/terminal/read"].get).toBeDefined();
    expect(doc.paths["/api/experimental/persistent-pty/{ptyID}/snapshot"].get).toBeDefined();
    expect(doc.paths["/api/experimental/persistent-pty/{ptyID}/connect"].get["x-websocket"]).toBe(true);
    expect(doc.components.schemas.PersistentPtyInfo).toBeDefined();
    const info = await httpRequest(baseUrl, "GET", "/api/info", { token });
    expect(info.json.capabilities).toEqual({ persistentPty: true });

    const initialList = await httpRequest(
      baseUrl,
      "GET",
      `/api/experimental/session/${sessionID}/terminal`,
      { token },
    );
    expect(initialList.status).toBe(200);
    expect(initialList.json).toEqual({ data: [] });
    const initialRead = await httpRequest(
      baseUrl,
      "GET",
      `/api/experimental/session/${sessionID}/terminal/read`,
      { token },
    );
    expect(initialRead.status).toBe(200);
    expect(initialRead.json).toEqual({ data: null });

    for (const lines of ["0", "-1", "1.5", "65536", "nope"]) {
      const invalid = await httpRequest(
        baseUrl,
        "GET",
        `/api/experimental/session/${sessionID}/terminal/read?lines=${lines}`,
        { token },
      );
      expect(invalid.status).toBe(400);
    }

    // Missing and non-directory cwds are rejected without spawning a shell.
    const missingCwd = `${cwd}-missing`;
    const notDirectory = join(harness.root, "not-a-dir.txt");
    writeFileSync(notDirectory, "file\n");
    for (const invalidCwd of [missingCwd, notDirectory]) {
      const invalid = await createTerminal(baseUrl, token, sessionID, {
        command: "/bin/sh",
        args: [],
        cwd: invalidCwd,
      });
      expect(invalid.status).toBe(400);
      expect(invalid.json.name).toBe("InvalidRequestError");
      expect(invalid.json.data).toEqual({ kind: "invalid_cwd", field: "cwd" });
    }
    const missingTitle = await httpRequest(baseUrl, "POST", `/api/experimental/session/${sessionID}/terminal`, {
      token,
      body: { args: [], env: {} },
    });
    expect(missingTitle.status).toBe(400);

    const first = await createTerminal(baseUrl, token, sessionID, {
      command: "/bin/sh",
      args: ["-c", "printf 'LINE1\\nLINE2\\n'; exec cat"],
      cwd,
      title: "first",
      size: { cols: 40, rows: 4 },
    });
    expect(first.status).toBe(200);
    const firstID = first.json.data.id as string;
    expect(firstID).toMatch(/^pty_persistent_\d+$/);
    expect(first.json.data).toMatchObject({
      sessionID,
      title: "first",
      userTitle: null,
      foregroundProcess: null,
      command: "/bin/sh",
      args: ["-c", "printf 'LINE1\\nLINE2\\n'; exec cat"],
      cwd,
      status: "running",
      size: { cols: 40, rows: 4 },
    });
    expect(first.json.data.pid).toBeGreaterThan(0);
    expect(first.json.data.output).toMatchObject({ head: 0 });

    const second = await createTerminal(baseUrl, token, sessionID, {
      command: "/bin/sh",
      args: ["-c", "printf second; exec cat"],
      cwd,
      title: "second",
    });
    expect(second.status).toBe(200);
    const secondID = second.json.data.id as string;
    expect(second.json.data.size).toEqual({ cols: 80, rows: 24 });

    const listed = await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/terminal`, { token });
    expect(listed.json.data.map((item: any) => item.id).sort()).toEqual([firstID, secondID].sort());

    const snapshot = await waitForSnapshotText(baseUrl, token, firstID, "LINE2");
    expect(snapshot.data.text).toContain("LINE1\nLINE2");
    const checkpoint = Buffer.from(snapshot.data.checkpoint, "base64").toString("utf8");
    expect(checkpoint).toContain("\x1b[");
    expect(checkpoint).toContain("LINE2");
    expect(snapshot.data.cursor).toEqual({ x: expect.any(Number), y: expect.any(Number) });
    expect(snapshot.data.info.output.tail).toBeGreaterThan(0);
    expect(first.json.data.output.tail).toBeGreaterThanOrEqual(0);

    // Without an attached controller, read has no selected terminal yet.
    const beforeControl = await httpRequest(
      baseUrl,
      "GET",
      `/api/experimental/session/${sessionID}/terminal/read`,
      { token },
    );
    expect(beforeControl.json).toEqual({ data: null });

    // Attaching as a controller selects the terminal; an observer does not.
    const tokenRes = await httpRequest(
      baseUrl,
      "POST",
      `/api/experimental/persistent-pty/${firstID}/connect-token`,
      { token },
    );
    expect(tokenRes.status).toBe(403);
    const validToken = await httpRequest(
      baseUrl,
      "POST",
      `/api/experimental/persistent-pty/${firstID}/connect-token`,
      { token, headers: { "x-opencode-ticket": "1" } },
    );
    expect(validToken.status).toBe(200);
    expect(validToken.json.data.expires_in).toBe(60);
    expect(typeof validToken.json.data.ticket).toBe("string");
    const { ws, inbox } = await openPersistentSocket(baseUrl, firstID, {
      ticket: validToken.json.data.ticket,
      cursor: "0",
      attachment_id: "read-first",
      takeover: "true",
      input_protocol: "1",
    });
    try {
      const attached = await inbox.waitForType("attached");
      expect(attached).toMatchObject({
        attachmentID: "read-first",
        inputProtocol: 1,
        role: "controller",
        info: { id: firstID, size: { cols: 40, rows: 4 } },
      });
      await inbox.waitForType("replay_complete");
      expect(inbox.output()).toContain("LINE2");

      const read = await httpRequest(
        baseUrl,
        "GET",
        `/api/experimental/session/${sessionID}/terminal/read`,
        { token },
      );
      expect(read.status).toBe(200);
      expect(read.json.data).toMatchObject({
        ptyID: firstID,
        title: "first",
        cwd,
        foregroundProcess: null,
        screen: { cols: 40, rows: 4 },
      });
      expect(read.json.data.screen.text).toContain("LINE2");

      for (const lines of [2, 6, 65535]) {
        const rows = await httpRequest(
          baseUrl,
          "GET",
          `/api/experimental/session/${sessionID}/terminal/read?lines=${lines}`,
          { token },
        );
        expect(rows.status).toBe(200);
        expect(rows.json.data.ptyID).toBe(firstID);
        expect(rows.json.data.screen.rows).toBe(4);
        expect(rows.json.data.screen.text.split("\n").length).toBeGreaterThanOrEqual(1);
      }

      // A size-only control frame applies the canonical grid and broadcasts a checkpoint.
      ws.send(controlFrame(30, 3));
      await inbox.waitForType("resized", (message) => message.cols === 30 && message.rows === 3);
      expect(typeof inbox.messages.find((message) => message.type === "resized")?.checkpoint).toBe("string");
      expect((await waitForTerminal(baseUrl, token, firstID, (value) => value.size.cols === 30)).size).toEqual({
        cols: 30,
        rows: 3,
      });

      // A second attachment observes by default and shares replay/control.
      const observer = await openPersistentSocket(
        baseUrl,
        firstID,
        {
          cursor: "0",
          attachment_id: "read-second",
          role: "observer",
          takeover: "true",
          input_protocol: "1",
        },
        { headers: authHeaders(token) },
      );
      try {
        const observerAttached = await observer.inbox.waitForType("attached");
        expect(observerAttached.role).toBe("observer");
        await observer.inbox.waitForType("replay_complete");
        expect(observer.inbox.output()).toContain("LINE2");

        // Controller input reaches the shell; observer input takes over control.
        ws.send(textFrame(30, 3, "typed\n"));
        await inbox.waitFor(() => inbox.output().includes("typed"));

        observer.ws.send(textFrame(30, 3, "from-observer\n"));
        await observer.inbox.waitForType("controller_changed", (message) => message.attachmentID === "read-second");
        await observer.inbox.waitFor(() => observer.inbox.output().includes("from-observer"));
        const readObserver = await httpRequest(
          baseUrl,
          "GET",
          `/api/experimental/session/${sessionID}/terminal/read`,
          { token },
        );
        expect(readObserver.json.data.ptyID).toBe(firstID);
        expect(readObserver.json.data.screen.text).toContain("from-observer");

        // Closing the controller promotes the previously controlling observer.
        await observer.ws.close();
        await inbox.waitForType(
          "controller_changed",
          (message) => message.attachmentID === "read-first" && message.generation >= 3,
        );
        ws.send(textFrame(30, 3, "back\n"));
        await inbox.waitFor(() => inbox.output().includes("back"));
      } finally {
        observer.ws.close();
      }

      // Rename and clear user title.
      const renamed = await httpRequest(baseUrl, "PUT", `/api/experimental/persistent-pty/${firstID}`, {
        token,
        body: { title: "build" },
      });
      expect(renamed.status).toBe(200);
      expect(renamed.json.data).toMatchObject({ title: "build", userTitle: "build" });
      await inbox.waitForType("title_changed", (message) => message.title === "build");

      const cleared = await httpRequest(baseUrl, "PUT", `/api/experimental/persistent-pty/${firstID}`, {
        token,
        body: { title: null },
      });
      expect(cleared.status).toBe(200);
      expect(cleared.json.data).toMatchObject({ title: "first", userTitle: null });

      // HTTP resize with the controller's attachment id broadcasts a checkpoint.
      const resized = await httpRequest(baseUrl, "PUT", `/api/experimental/persistent-pty/${firstID}`, {
        token,
        body: { attachmentID: "read-first", size: { cols: 50, rows: 8 } },
      });
      expect(resized.status).toBe(200);
      expect(resized.json.data.size).toEqual({ cols: 50, rows: 8 });
      await inbox.waitForType("resized", (message) => message.cols === 50 && message.rows === 8);
      const wrongAttachment = await httpRequest(baseUrl, "PUT", `/api/experimental/persistent-pty/${firstID}`, {
        token,
        body: { attachmentID: "not-controller", size: { cols: 51, rows: 9 } },
      });
      expect(wrongAttachment.status).toBe(503);
    } finally {
      ws.close();
    }

    // Removing the controlled terminal clears selection; another terminal remains listed.
    expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/persistent-pty/${firstID}`, { token })).status).toBe(
      204,
    );
    expect(
      (
        await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/terminal/read`, { token })
      ).json,
    ).toEqual({ data: null });
    expect(
      (await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/terminal`, { token })).json.data.map(
        (item: any) => item.id,
      ),
    ).toEqual([secondID]);
    expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/persistent-pty/${secondID}`, { token })).status).toBe(
      204,
    );
    expect(
      (await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/terminal`, { token })).json.data,
    ).toEqual([]);
    await waitUntil(async () => {
      const response = await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/terminal/read`, {
        token,
      });
      return response.json.data === null;
    });

    // Defaults: cwd falls back to / and the server's login shell is used.
    const defaults = await createTerminal(baseUrl, token, "ses_default_terminal", {
      title: "default shell",
      env: { SHELL: "/missing/client/zsh" },
    });
    expect(defaults.status).toBe(200);
    expect(defaults.json.data.cwd).toBe("/");
    expect(typeof defaults.json.data.command).toBe("string");
    expect(defaults.json.data.command.length).toBeGreaterThan(0);
    expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/persistent-pty/${defaults.json.data.id}`, { token })).status).toBe(204);

    // Deleting a Pi session removes its persistent terminals.
    const activeSessionID = `ses_${harness.current.sm.getSessionId()}`;
    const attachedToSession = await createTerminal(baseUrl, token, activeSessionID, {
      command: "/bin/sh",
      args: ["-c", "exec cat"],
      cwd,
      title: "session terminal",
    });
    expect(attachedToSession.status).toBe(200);
    const deleteSession = await httpRequest(baseUrl, "DELETE", `/api/session/${activeSessionID}`, { token });
    expect(deleteSession.status).toBe(204);
    expect(
      (
        await httpRequest(baseUrl, "GET", `/api/experimental/session/${activeSessionID}/terminal`, { token })
      ).json.data,
    ).toEqual([]);
  }, 20000);

  it("streams snapshots, exits, events, OSC titles and shutdown", async () => {
    const { harness, token, baseUrl } = await setup();
    const cwd = harness.cwd;
    const sessionID = "ses_persistent_events";
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      const created = await createTerminal(baseUrl, token, sessionID, {
        command: "/bin/sh",
        args: ["-c", "printf '\\033]2;from-shell\\007ready'; exec cat"],
        cwd,
        title: "created",
        size: { cols: 40, rows: 10 },
      });
      expect(created.status).toBe(200);
      const id = created.json.data.id as string;
      const added = await nextSseEvent(sse, "persistent-pty.added", (event) => event.data.terminal.id === id);
      expect(added.data).toMatchObject({ sessionID, terminal: { id } });
      await waitForSnapshotText(baseUrl, token, id, "ready");
      await waitForTerminal(baseUrl, token, id, (info) => info.title === "from-shell");
      expect((await waitForTerminal(baseUrl, token, id, (info) => info.title === "from-shell")).userTitle).toBeNull();

      const renamed = await httpRequest(baseUrl, "PUT", `/api/experimental/persistent-pty/${id}`, {
        token,
        body: { title: "build" },
      });
      expect(renamed.json.data).toMatchObject({ title: "build", userTitle: "build" });
      const updated = await nextSseEvent(sse, "persistent-pty.updated", (event) => event.data.terminal.id === id);
      expect(updated.data).toMatchObject({ sessionID, terminal: { id, title: "build", userTitle: "build" } });

      const cleared = await httpRequest(baseUrl, "PUT", `/api/experimental/persistent-pty/${id}`, {
        token,
        body: { title: null },
      });
      expect(cleared.json.data).toMatchObject({ title: "from-shell", userTitle: null });

      expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/persistent-pty/${id}`, { token })).status).toBe(
        204,
      );
      const removed = await nextSseEvent(sse, "persistent-pty.removed", (event) => event.data.ptyID === id);
      expect(removed.data).toEqual({ sessionID, ptyID: id });
    } finally {
      sse.close();
    }

    // Unattended exits stay listed with their exit code until removed.
    const unattended = await createTerminal(baseUrl, token, sessionID, {
      command: "/bin/sh",
      args: ["-c", "exit 7"],
      cwd,
      title: "unattended",
    });
    expect(unattended.status).toBe(200);
    const unattendedID = unattended.json.data.id as string;
    const exited = await waitForTerminal(baseUrl, token, unattendedID, (info) => info.status === "exited");
    expect(exited.exitCode).toBe(7);
    expect(
      (await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/terminal`, { token })).json.data,
    ).toMatchObject([{ id: unattendedID, status: "exited", exitCode: 7 }]);
    expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/persistent-pty/${unattendedID}`, { token })).status).toBe(
      204,
    );

    // A visible terminal that exits is removed automatically and closes its attachment.
    const visible = await createTerminal(baseUrl, token, sessionID, {
      command: "/bin/sh",
      args: ["-c", "read value"],
      cwd,
      title: "visible",
    });
    expect(visible.status).toBe(200);
    const visibleID = visible.json.data.id as string;
    const { ws, inbox } = await openPersistentSocket(
      baseUrl,
      visibleID,
      {
        attachment_id: "visible",
        takeover: "true",
        input_protocol: "1",
      },
      { headers: authHeaders(token) },
    );
    try {
      await inbox.waitForType("attached");
      await inbox.waitForType("replay_complete");
      ws.send(textFrame(80, 24, "\n"));
      const exitMessage = await inbox.waitForType("exited");
      expect(exitMessage.exitCode).toBe(0);
      await inbox.closed;
      expect(inbox.closeCode).toBe(1000);
      await waitUntil(async () => {
        const list = await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/terminal`, { token });
        return list.json.data.length === 0;
      });
    } finally {
      ws.close();
    }

    // A valid ticket upgrades, then reports a removed terminal with close code 4404.
    const doomed = await createTerminal(baseUrl, token, sessionID, {
      command: "/bin/sh",
      args: ["-c", "exec cat"],
      cwd,
      title: "doomed",
    });
    const doomedID = doomed.json.data.id as string;
    const ticketResponse = await httpRequest(
      baseUrl,
      "POST",
      `/api/experimental/persistent-pty/${doomedID}/connect-token`,
      { token, headers: { "x-opencode-ticket": "1" } },
    );
    const ticket = ticketResponse.json.data.ticket as string;
    expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/persistent-pty/${doomedID}`, { token })).status).toBe(
      204,
    );
    const invalidTicket = await openPersistentStatus(baseUrl, doomedID, { ticket: "invalid" });
    expect(invalidTicket.status).toBe(403);
    const { ws: closedWs, inbox: closedInbox } = await openPersistentSocket(baseUrl, doomedID, { ticket });
    await closedInbox.closed;
    expect(closedInbox.closeCode).toBe(4404);
    expect(closedInbox.closeReason).toBe("terminal unavailable");
    closedWs.close();

    // Handoff is honestly unavailable for in-process terminals; shutdown clears sessions and allows reuse.
    const handoff = await httpRequest(baseUrl, "POST", "/api/experimental/persistent-pty/handoff", { token, body: {} });
    expect(handoff.status).toBe(200);
    expect(handoff.json).toEqual({ handoff: null });
    const survivor = await createTerminal(baseUrl, token, sessionID, {
      command: "/bin/sh",
      args: ["-c", "exec cat"],
      cwd,
      title: "survivor",
    });
    expect(survivor.status).toBe(200);
    expect(
      (await httpRequest(baseUrl, "POST", "/api/experimental/persistent-pty/shutdown", { token, body: {} })).status,
    ).toBe(204);
    expect(
      (await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/terminal`, { token })).json.data,
    ).toEqual([]);
    const fresh = await createTerminal(baseUrl, token, sessionID, {
      command: "/bin/sh",
      args: ["-c", "exec cat"],
      cwd,
      title: "fresh",
    });
    expect(fresh.status).toBe(200);
    expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/persistent-pty/${fresh.json.data.id}`, { token })).status).toBe(
      204,
    );
  }, 20000);
});

describe("persistent PTY terminal screen", () => {
  it("formats history rows, alternate screen, reflow and checkpoints", () => {
    const rows = new TerminalScreen(10, 5);
    rows.write("\x1b[31mone  \x1b[0m\r\n\r\n  three\r\n");
    expect(rows.formatRows()).toEqual(["one", "", "  three", "", ""]);
    expect(rows.formatRows(2)).toEqual(["", ""]);
    expect(rows.formatRows(65535)).toEqual(["one", "", "  three", "", ""]);

    const history = new TerminalScreen(10, 3);
    history.write("one\r\ntwo\r\nthree\r\nfour\r\nfive");
    expect(history.formatRows()).toEqual(["three", "four", "five"]);
    expect(history.formatRows(2)).toEqual(["four", "five"]);
    expect(history.formatRows(4)).toEqual(["two", "three", "four", "five"]);
    expect(history.formatRows(65535)).toEqual(["one", "two", "three", "four", "five"]);

    history.write("\x1b[?1049hA\r\nB\r\nC\r\nD\r\nE");
    expect(history.formatRows(65535)).toEqual(["C", "D", "E"]);
    expect(history.formatRows()).toEqual(["C", "D", "E"]);
    history.write("\x1b[?1049l");
    expect(history.formatRows(65535)).toEqual(["one", "two", "three", "four", "five"]);

    const reflow = new TerminalScreen(4, 3);
    reflow.write("abcdefghij");
    expect(reflow.formatRows()).toEqual(["abcd", "efgh", "ij"]);
    reflow.resize(6, 4);
    expect(reflow.formatRows()).toEqual(["abcdef", "ghij", "", ""]);
    reflow.resize(4, 2);
    expect(reflow.formatRows()).toEqual(["efgh", "ij"]);
    expect(reflow.formatRows(3)).toEqual(["abcd", "efgh", "ij"]);

    const replies = new TerminalScreen(10, 4);
    replies.write("\x1b[5n\x1b[6n");
    expect(replies.takeReplies()).toBe("\x1b[0n\x1b[1;1R");
    replies.write("\x1b]2;from-shell\x07ready");
    expect(replies.takeTitle()).toBe("from-shell");
    expect(replies.takeTitle()).toBeUndefined();
    expect(replies.formatPlain()).toContain("ready");

    const checkpointSource = new TerminalScreen(30, 4);
    checkpointSource.write("hello\r\nworld\x1b[2;3H");
    const checkpoint = checkpointSource.formatCheckpoint();
    const restored = new TerminalScreen(30, 4);
    restored.write(checkpoint);
    expect(restored.formatPlain()).toBe(checkpointSource.formatPlain());
    expect(restored.cursor()).toEqual(checkpointSource.cursor());
  });
});
