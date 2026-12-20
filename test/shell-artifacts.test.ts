import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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

async function setup() {
  const harness = makeHarness();
  await harness.startRemote("local", 0);
  const paired = await pairHarness(harness);
  return { harness, ...paired };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("shell API", () => {
  it("runs, inspects, pages output from, and removes a standalone shell", async () => {
    const { token, baseUrl } = await setup();
    const created = await httpRequest(baseUrl, "POST", "/api/shell", {
      token,
      body: { command: "printf hello" },
    });
    expect(created.status).toBe(200);
    const id = created.json.data.id as string;
    expect(id).toMatch(/^sh_/);
    expect(created.json.data).toMatchObject({ command: "printf hello", cwd: expect.any(String), metadata: {} });

    let info = created.json.data;
    for (let i = 0; i < 50 && info.status === "running"; i += 1) {
      await sleep(20);
      info = (await httpRequest(baseUrl, "GET", `/api/shell/${id}`, { token })).json.data;
    }
    expect(info.status).toBe("exited");
    expect(info.exit).toBe(0);
    expect(info.time.completed).toBeGreaterThan(0);

    const output = await httpRequest(baseUrl, "GET", `/api/shell/${id}/output?cursor=0&limit=3`, { token });
    expect(output.json.data).toMatchObject({ output: "hel", cursor: 3, size: 5, truncated: true });
    const rest = await httpRequest(baseUrl, "GET", `/api/shell/${id}/output?cursor=3`, { token });
    expect(rest.json.data).toMatchObject({ output: "lo", cursor: 5, size: 5, truncated: false });

    expect((await httpRequest(baseUrl, "DELETE", `/api/shell/${id}`, { token })).status).toBe(204);
    expect((await httpRequest(baseUrl, "GET", `/api/shell/${id}`, { token })).status).toBe(404);
  });

  it("lists running shells and removes a running one", async () => {
    const { token, baseUrl } = await setup();
    const created = await httpRequest(baseUrl, "POST", "/api/shell", {
      token,
      body: { command: "sleep 5" },
    });
    const id = created.json.data.id as string;
    const listed = await httpRequest(baseUrl, "GET", "/api/shell", { token });
    expect(listed.json.data.map((item: any) => item.id)).toContain(id);
    expect((await httpRequest(baseUrl, "DELETE", `/api/shell/${id}`, { token })).status).toBe(204);
    const after = await httpRequest(baseUrl, "GET", "/api/shell", { token });
    expect(after.json.data.map((item: any) => item.id)).not.toContain(id);
  });

  it("runs a session shell, emits session.shell events, and persists the shell transcript item", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const started = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/shell`, {
        token,
        body: { command: "printf session-out" },
      });
      expect(started.status).toBe(204);
      const events = await sse.collectUntil((event) => event.type === "session.shell.ended");
      const start = events.find((event) => event.type === "session.shell.started")!;
      expect(start.data.sessionID).toBe(sessionID);
      expect(start.data.shell.command).toBe("printf session-out");
      expect(start.data.shell.metadata.sessionID).toBe(sessionID);
      const ended = events.find((event) => event.type === "session.shell.ended")!;
      expect(ended.data.output.output).toBe("session-out");
    } finally {
      sse.close();
    }
    await sleep(30);
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    const shell = messages.json.data.find((message: any) => message.type === "shell");
    expect(shell).toMatchObject({ type: "shell", command: "printf session-out", status: "exited", exit: 0, output: "session-out" });
    expect(shell.id).toMatch(/^msg_/);
  });
});

describe("artifacts API", () => {
  it("is disabled without experimental.artifacts and works with it enabled", async () => {
    const { harness, token, baseUrl } = await setup();
    const off = await httpRequest(baseUrl, "GET", "/api/experimental/artifacts", { token });
    expect(off.status).toBe(403);
    expect(off.json.message).toContain("Artifacts are disabled");

    const configFile = join(harness.cwd, "opencode.json");
    writeFileSync(configFile, JSON.stringify({ experimental: { artifacts: true } }));
    const config = await httpRequest(baseUrl, "GET", "/api/config", { token });
    expect(config.json).toEqual([
      { type: "directory", path: harness.cwd },
      { type: "document", path: configFile, info: { experimental: { artifacts: true } } },
    ]);

    const providers = await httpRequest(baseUrl, "GET", "/api/experimental/artifacts/providers", { token });
    expect(providers.json.data[0]).toMatchObject({ id: "local", default: true });

    const created = await httpRequest(baseUrl, "POST", "/api/experimental/artifacts", {
      token,
      body: {
        title: "Demo",
        files: { "index.html": "<h1>Hello</h1>", "assets/app.js": "console.log(1)" },
        sessionID: "ses_test",
      },
    });
    expect(created.status).toBe(200);
    const artifact = created.json.data;
    expect(artifact).toMatchObject({
      provider: "local",
      sessionID: "ses_test",
      title: "Demo",
      entry: "index.html",
      url: `/api/experimental/artifacts/${artifact.id}/view/`,
      visibility: "local",
    });
    expect(artifact.id).toMatch(/^art_/);

    const listed = await httpRequest(baseUrl, "GET", "/api/experimental/artifacts", { token });
    expect(listed.json.data.map((item: any) => item.id)).toEqual([artifact.id]);
    const one = await httpRequest(baseUrl, "GET", `/api/experimental/artifacts/${artifact.id}`, { token });
    expect(one.json.data.title).toBe("Demo");

    const page = await fetch(`${baseUrl}/api/experimental/artifacts/${artifact.id}/view/`, {
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}` },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toBe("<h1>Hello</h1>");
    const asset = await fetch(`${baseUrl}/api/experimental/artifacts/${artifact.id}/view/assets/app.js`, {
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}` },
    });
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe("console.log(1)");

    const updated = await httpRequest(baseUrl, "PATCH", `/api/experimental/artifacts/${artifact.id}`, {
      token,
      body: { title: "Renamed", files: { "index.md": "# Markdown" } },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.data).toMatchObject({ title: "Renamed", entry: "index.md" });

    expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/artifacts/${artifact.id}`, { token })).status).toBe(204);
    expect((await httpRequest(baseUrl, "GET", `/api/experimental/artifacts/${artifact.id}`, { token })).status).toBe(404);

    writeFileSync(configFile, JSON.stringify({ experimental: { artifacts: false } }));
    expect((await httpRequest(baseUrl, "GET", "/api/experimental/artifacts", { token })).status).toBe(403);
  });
});
