import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdapterConfigStore } from "../src/config.ts";
import { evaluatePermission, matchesAllowedCommand } from "../src/agents.ts";
import { RemoteService } from "../src/service.ts";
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("adapter config", () => {
  it("patches agent models, permissions and plan allowlist, persists them, and reports them on /api/agent", async () => {
    const { harness, token, baseUrl } = await setup();
    const patched = await httpRequest(baseUrl, "PATCH", "/api/experimental/config", {
      token,
      body: {
        agents: {
          build: { model: "opencode-go/deepseek-v4#high" },
          plan: {
            model: "opencode-go/kimi-k3",
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
        },
        plan: { allowedCommands: ["git status", "git log *"] },
      },
    });
    expect(patched.status).toBe(204);

    const agents = await httpRequest(baseUrl, "GET", "/api/agent", { token });
    expect(agents.json.data[0].model).toEqual({ id: "deepseek-v4", providerID: "opencode-go", variant: "high" });
    expect(agents.json.data[1].model).toEqual({ id: "kimi-k3", providerID: "opencode-go" });
    expect(agents.json.data[1].permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);

    const configFile = join(harness.stateDir, "config.json");
    expect(existsSync(configFile)).toBe(true);
    const reloaded = new AdapterConfigStore(harness.stateDir);
    expect(reloaded.agentModel("build")).toBe("opencode-go/deepseek-v4#high");
    expect(reloaded.planAllowedCommands()).toEqual(["git status", "git log *"]);
    expect(reloaded.agentPermissions("plan")).toEqual([{ action: "*", resource: "*", effect: "allow" }]);

    const cleared = await httpRequest(baseUrl, "PATCH", "/api/experimental/config", {
      token,
      body: { agents: { build: { model: null } }, plan: null },
    });
    expect(cleared.status).toBe(204);
    expect(new AdapterConfigStore(harness.stateDir).agentModel("build")).toBeUndefined();
    expect(new AdapterConfigStore(harness.stateDir).planAllowedCommands()).toBeUndefined();

    expect((await httpRequest(baseUrl, "PATCH", "/api/experimental/config", { token, body: { nope: true } })).status).toBe(400);
    expect(
      (await httpRequest(baseUrl, "PATCH", "/api/experimental/config", {
        token,
        body: { agents: { build: { model: "bad" } } },
      })).status,
    ).toBe(400);
  });

  it("evaluates Plan shell allowlists safely and lets config permissions override defaults", () => {
    const allowed = ["git status", "git log *"];
    expect(matchesAllowedCommand("git status", allowed)).toBe(true);
    expect(matchesAllowedCommand("git log -5", allowed)).toBe(true);
    expect(matchesAllowedCommand("git status; rm -rf /x", allowed)).toBe(false);
    expect(matchesAllowedCommand("git log $(whoami)", allowed)).toBe(false);
    expect(evaluatePermission("plan", "shell", ["git status"], { planAllowedCommands: allowed })).toBe("allow");
    expect(evaluatePermission("plan", "shell", ["echo hi"], { planAllowedCommands: allowed })).toBe("ask");
    expect(
      evaluatePermission("plan", "shell", ["echo hi"], {
        permissions: { plan: [{ action: "*", resource: "*", effect: "allow" }] },
      }),
    ).toBe("allow");
    expect(
      evaluatePermission("plan", "edit", ["/tmp/a"], {
        permissions: { plan: [{ action: "edit", resource: "*", effect: "deny" }] },
      }),
    ).toBe("deny");
  });
});

describe("persisted saved permissions", () => {
  it("writes always replies to permissions.json and reloads them into a new service instance", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, { token, body: { agent: "plan" } });
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const pending = harness.emitToolCall({ id: "call_always", name: "bash", arguments: { command: "echo ok" } });
      const asked = await sse.next();
      expect(asked.type).toBe("permission.asked");
      const reply = await httpRequest(
        baseUrl,
        "POST",
        `/api/session/${sessionID}/permission/${asked.data.id}/reply`,
        { token, body: { decision: "always" } },
      );
      expect(reply.status).toBe(204);
      expect(await pending).toBeUndefined();
    } finally {
      sse.close();
    }
    const file = join(harness.stateDir, "permissions.json");
    expect(existsSync(file)).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as any;
    expect(raw.version).toBe(2);
    expect(JSON.stringify(raw.sessions)).toContain('"action":"shell"');

    const reloaded = new RemoteService({ stateDir: harness.stateDir });
    reloaded.onSessionStart(999, harness.current.pi, harness.current.context(), { reason: "startup" });
    const saved = reloaded.listSavedPermissions();
    expect(saved.data).toHaveLength(1);
    expect((saved.data as any[])[0]).toMatchObject({ action: "shell", resource: "*" });
    await reloaded.stop("test");
  });

  it("scopes saved permissions to the session instead of the project", async () => {
    const { harness, token, baseUrl } = await setup();
    const firstSession = harness.service.openCodeSessionId();
    await httpRequest(baseUrl, "POST", `/api/session/${firstSession}/agent`, { token, body: { agent: "plan" } });
    const sse1 = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse1.next();
      const pending = harness.emitToolCall({ id: "call_s1", name: "bash", arguments: { command: "echo ok" } });
      const asked = await sse1.next();
      expect(asked.type).toBe("permission.asked");
      await httpRequest(baseUrl, "POST", `/api/session/${firstSession}/permission/${asked.data.id}/reply`, {
        token,
        body: { decision: "always" },
      });
      expect(await pending).toBeUndefined();
    } finally {
      sse1.close();
    }
    expect((await httpRequest(baseUrl, "GET", "/api/permission/saved", { token })).json.data).toHaveLength(1);

    const created = await httpRequest(baseUrl, "POST", "/api/session", { token, body: { title: "Second session" } });
    expect(created.status).toBe(200);
    const secondSession = created.json.data.id as string;
    await httpRequest(baseUrl, "POST", `/api/session/${secondSession}/agent`, { token, body: { agent: "plan" } });
    expect((await httpRequest(baseUrl, "GET", "/api/permission/saved", { token })).json.data).toEqual([]);
    const sse2 = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse2.next();
      const pending = harness.emitToolCall({ id: "call_s2", name: "bash", arguments: { command: "echo ok" } });
      const asked = await sse2.next();
      expect(asked.type).toBe("permission.asked");
      await httpRequest(baseUrl, "POST", `/api/session/${secondSession}/permission/${asked.data.id}/reply`, {
        token,
        body: { decision: "reject" },
      });
      expect(await pending).toMatchObject({ block: true });
    } finally {
      sse2.close();
    }
  });
});

describe("session archive persistence", () => {
  it("stores archive state in archived.json and reloads it in a new service instance", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const archived = await httpRequest(baseUrl, "PATCH", `/api/session/${sessionID}`, { token, body: { archived: true } });
    expect(archived.status).toBe(204);
    expect(existsSync(join(harness.stateDir, "archived.json"))).toBe(true);

    const reloaded = new RemoteService({ stateDir: harness.stateDir });
    reloaded.onSessionStart(999, harness.current.pi, harness.current.context(), { reason: "startup" });
    const info = await reloaded.getSession(sessionID);
    expect(typeof (info.data as any).time.archived).toBe("number");
    const archivedList = await reloaded.listSessions({ archived: true, directory: harness.cwd });
    expect((archivedList.data as any[]).map((row) => row.id)).toContain(sessionID);
    const activeList = await reloaded.listSessions({ archived: false, directory: harness.cwd });
    expect((activeList.data as any[]).map((row) => row.id)).not.toContain(sessionID);
    await reloaded.stop("test");

    expect((await httpRequest(baseUrl, "DELETE", `/api/session/${sessionID}`, { token })).status).toBe(204);
    const raw = JSON.parse(readFileSync(join(harness.stateDir, "archived.json"), "utf8")) as any;
    expect(Object.keys(raw.sessions)).not.toContain(sessionID.replace(/^ses_/, ""));
  });
});

describe("goal providers", () => {
  it("reads goals persisted by pi-codex-goal custom entries and maps statuses", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const append = (data: unknown) => harness.current.pi.appendEntry("pi-codex-goal", data);
      const goal = {
        goalId: "g1",
        objective: "Finish the goal feature",
        status: "active",
        tokenBudget: null,
        usage: { tokensUsed: 0, activeSeconds: 0 },
        createdAt: 10,
        updatedAt: 20,
      };
      append({ version: 1, kind: "set", source: "command", at: 20, goal });
      const first = await httpRequest(baseUrl, "POST", "/api/rpc/opencode.goal/get", {
        token,
        body: { input: { sessionID } },
      });
      expect(first.status).toBe(200);
      expect(first.json.output).toMatchObject({
        id: "g1",
        objective: "Finish the goal feature",
        status: "active",
        rounds: 0,
        maxRounds: 50,
        updatedAt: 20000,
      });
      const changed = await sse.next();
      expect(changed.type).toBe("rpc.opencode.goal.changed");
      expect(changed.data).toMatchObject({ sessionID, goal: { id: "g1", status: "active" } });

      append({
        version: 1,
        kind: "usage",
        source: "runtime",
        goalId: "g1",
        status: "budgetLimited",
        usage: { tokensUsed: 500000, activeSeconds: 10 },
        updatedAt: 30,
        at: 30,
      });
      const paused = await httpRequest(baseUrl, "POST", "/api/rpc/opencode.goal/get", {
        token,
        body: { input: { sessionID } },
      });
      expect(paused.json.output).toMatchObject({ status: "paused", reason: "Token budget reached" });
      expect((await sse.next()).data.goal.status).toBe("paused");

      append({ version: 1, kind: "clear", source: "command", clearedGoalId: "g1", at: 40 });
      const cleared = await httpRequest(baseUrl, "POST", "/api/rpc/opencode.goal/get", {
        token,
        body: { input: { sessionID } },
      });
      expect(cleared.json.output).toBeNull();
      expect((await sse.next()).data.goal).toBeNull();
    } finally {
      sse.close();
    }
  });

  it("provides a built-in /goal command that sets, pauses, resumes and clears goals", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const commands = await httpRequest(baseUrl, "GET", "/api/command", { token });
    expect(commands.json.data.some((command: any) => command.name === "goal")).toBe(true);

    const rpc = async () =>
      (await httpRequest(baseUrl, "POST", "/api/rpc/opencode.goal/get", { token, body: { input: { sessionID } } })).json
        .output;
    const command = async (text: string) => {
      const response = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/command`, {
        token,
        body: { name: "goal", text },
      });
      expect(response.status).toBe(204);
    };

    await command("Ship the feature");
    await waitFor(async () => (await rpc())?.objective === "Ship the feature");
    expect(await rpc()).toMatchObject({ objective: "Ship the feature", status: "active", rounds: 0, maxRounds: 50 });

    await command("pause");
    await waitFor(async () => (await rpc())?.status === "paused");
    expect(await rpc()).toMatchObject({ status: "paused", reason: "Paused by user" });

    await command("resume");
    await waitFor(async () => (await rpc())?.status === "active");

    await command("clear");
    await waitFor(async () => (await rpc()) === null);
  });
});


describe("artifact config restore", () => {
  it("allows fs/write to restore the project's opencode.json atomically and validates it", async () => {
    const { harness, token, baseUrl } = await setup();
    const configPath = join(harness.cwd, "opencode.json");
    const write = await httpRequest(
      baseUrl,
      "POST",
      `/api/experimental/fs/write?path=${encodeURIComponent(configPath)}`,
      { token, body: { experimental: { artifacts: true } } },
    );
    expect(write.status).toBe(200);
    expect(write.json.data.path).toBe(configPath);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ experimental: { artifacts: true } });

    const config = await httpRequest(baseUrl, "GET", "/api/config", { token });
    expect(config.json.some((entry: any) => entry.type === "document" && entry.info.experimental?.artifacts === true)).toBe(
      true,
    );

    const invalid = await fetch(
      `${baseUrl}/api/experimental/fs/write?path=${encodeURIComponent(configPath)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}`,
          "Content-Type": "application/json",
        },
        body: "{not json",
      },
    );
    expect(invalid.status).toBe(400);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ experimental: { artifacts: true } });

    const outside = await httpRequest(
      baseUrl,
      "POST",
      `/api/experimental/fs/write?path=${encodeURIComponent(join(harness.cwd, "evil.json"))}`,
      { token, body: { x: 1 } },
    );
    expect(outside.status).toBe(403);
  });
});


describe("auto-start state", () => {
  it("persists last start mode/port and clears it on an explicit stop", async () => {
    const { harness, token, baseUrl } = await setup();
    expect(harness.service.savedStartOptions()).toMatchObject({ mode: "local", port: expect.any(Number) });
    expect((await httpRequest(baseUrl, "GET", "/api/info", { token })).status).toBe(200);
    await harness.runCommand("stop");
    expect(harness.service.savedStartOptions()).toBeUndefined();
  });

  it("exposes Pi slash commands to mobile and resolves skills by name", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    let received: string | undefined;
    harness.current.commands.set("skill:demo", {
      description: "Demo skill",
      handler: (args) => {
        received = args;
      },
    });
    const commands = await httpRequest(baseUrl, "GET", "/api/command", { token });
    expect(commands.json.data.some((command: any) => command.name === "skill:demo")).toBe(false);
    const run = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/command`, {
      token,
      body: { name: "demo", text: "hello skill" },
    });
    expect(run.status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toBe("hello skill");
  });
});


describe("MCP resource catalog", () => {
  it("lists resources and templates from configured MCP servers over stdio", async () => {
    const { harness, token, baseUrl } = await setup();
    const script = join(harness.root, "fake-mcp.cjs");
    writeFileSync(
      script,
      [
        'let buf = "";',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'process.stdin.on("data", (chunk) => {',
        '  buf += chunk.toString();',
        '  let idx;',
        '  while ((idx = buf.indexOf("\\n")) >= 0) {',
        '    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);',
        '    if (!line.trim()) continue;',
        '    let msg; try { msg = JSON.parse(line); } catch { continue; }',
        '    if (msg.method === "initialize") {',
        '      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { resources: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } } });',
        '    } else if (msg.method === "notifications/initialized") {',
        '    } else if (msg.method === "resources/list") {',
        '      send({ jsonrpc: "2.0", id: msg.id, result: { resources: [{ uri: "file:///demo.txt", name: "demo.txt", description: "Demo file", mimeType: "text/plain" }, { uri: "ui://app/view", name: "view", mimeType: "text/html;profile=mcp-app" }] } });',
        '    } else if (msg.method === "resources/templates/list") {',
        '      send({ jsonrpc: "2.0", id: msg.id, result: { resourceTemplates: [{ uriTemplate: "file:///{path}", name: "file", description: "Any file", mimeType: "text/plain" }] } });',
        '    } else if (msg.method === "ping") {',
        '      send({ jsonrpc: "2.0", id: msg.id, result: {} });',
        '    } else if (msg.id !== undefined) {',
        '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });',
        '    }',
        '  }',
        '});',
      ].join("\n"),
    );
    mkdirSync(join(harness.cwd, ".pi"), { recursive: true });
    writeFileSync(
      join(harness.cwd, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          demo: { command: process.execPath, args: [script] },
          off: { command: process.execPath, args: [script], enabled: false },
        },
      }),
    );
    const response = await httpRequest(baseUrl, "GET", "/api/mcp/resource", { token });
    expect(response.status).toBe(200);
    expect(response.json.data).toEqual({
      resources: [
        {
          server: "demo",
          name: "demo.txt",
          uri: "file:///demo.txt",
          description: "Demo file",
          mimeType: "text/plain",
        },
      ],
      templates: [
        {
          server: "demo",
          name: "file",
          uriTemplate: "file:///{path}",
          description: "Any file",
          mimeType: "text/plain",
        },
      ],
    });
  });
});
