import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { PLAN_DIRECTORY } from "../src/agents.ts";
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

describe("Plan and Build agents", () => {
  it("lists Build and Plan with their OpenCode-style permission rules", async () => {
    const { token, baseUrl } = await setup();
    const response = await httpRequest(baseUrl, "GET", "/api/agent", { token });
    expect(response.status).toBe(200);
    expect(response.json.data.map((agent: any) => agent.id)).toEqual(["build", "plan"]);
    expect(response.json.data[0]).toMatchObject({
      id: "build",
      name: "Build",
      mode: "primary",
      hidden: false,
      permissions: expect.arrayContaining([{ action: "*", resource: "*", effect: "allow" }]),
    });
    expect(response.json.data[1]).toMatchObject({
      id: "plan",
      name: "Plan",
      mode: "primary",
      hidden: false,
      permissions: expect.arrayContaining([
        { action: "edit", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "ask" },
      ]),
    });
  });

  it("lets Build edit and run shell commands without asking, while .env reads still ask", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      expect(
        await harness.emitToolCall({ id: "call_build_bash", name: "bash", arguments: { command: "echo hi" } }),
      ).toBeUndefined();
      expect(
        await harness.emitToolCall({ id: "call_build_edit", name: "edit", arguments: { path: "src/a.ts" } }),
      ).toBeUndefined();
      expect(harness.service.pendingPermissionRequests()).toEqual([]);

      const envPath = join(harness.cwd, ".env");
      const pending = harness.emitToolCall({ id: "call_env", name: "read", arguments: { path: ".env" } });
      const asked = await sse.next();
      expect(asked.type).toBe("permission.asked");
      expect(asked.data).toMatchObject({ action: "read", resources: [envPath], save: ["*"] });
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/permission/${asked.data.id}/reply`, {
        token,
        body: { decision: "reject" },
      });
      const result = await pending;
      expect(result).toMatchObject({ block: true });
    } finally {
      sse.close();
    }
  });

  it("switches to Plan, emits the agent event, records agent-switched, denies edits, and adds Plan instructions", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const switched = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, {
        token,
        body: { agent: "plan" },
      });
      expect(switched.status).toBe(204);
      const event = await sse.next();
      expect(event.type).toBe("session.agent.selected");
      expect(event.data).toEqual({ sessionID, agent: "plan", previous: "build" });

      const session = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}`, { token });
      expect(session.json.data.agent).toBe("plan");
      const transcript = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
      const notices = transcript.json.data.filter((message: any) => message.type === "agent-switched");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ type: "agent-switched", agent: "plan", previous: "build" });

      const again = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, {
        token,
        body: { agent: "plan" },
      });
      expect(again.status).toBe(204);
      const transcriptAfter = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
      expect(transcriptAfter.json.data.filter((message: any) => message.type === "agent-switched")).toHaveLength(1);

      const edit = await harness.emitToolCall({
        id: "call_plan_edit",
        name: "edit",
        arguments: { path: "src/a.ts" },
      });
      expect(edit).toMatchObject({ block: true });
      expect((edit as any).reason).toContain("Cannot use edit to modify files outside the Plan directory");
      expect(harness.service.pendingPermissionRequests()).toEqual([]);

      const planNote = await harness.emitToolCall({
        id: "call_plan_note",
        name: "edit",
        arguments: { path: join(PLAN_DIRECTORY, "notes.md") },
      });
      expect(planNote).toBeUndefined();

      const pendingShell = harness.emitToolCall({
        id: "call_plan_shell",
        name: "bash",
        arguments: { command: "echo planning" },
      });
      const asked = await sse.next();
      expect(asked.type).toBe("permission.asked");
      expect(asked.data).toMatchObject({ action: "shell", resources: ["echo planning"] });
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/permission/${asked.data.id}/reply`, {
        token,
        body: { decision: "reject" },
      });
      expect(await pendingShell).toMatchObject({ block: true });
      expect((await sse.next()).type).toBe("permission.replied");

      const before = await harness.current.emit({ type: "before_agent_start", systemPrompt: "BASE PROMPT" });
      expect(String(before[0]?.systemPrompt)).toContain("You are in Plan mode");
      expect(String(before[0]?.systemPrompt)).toContain(PLAN_DIRECTORY);

      const back = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, {
        token,
        body: { agent: "build" },
      });
      expect(back.status).toBe(204);
      const buildEvent = await sse.next();
      expect(buildEvent.data).toEqual({ sessionID, agent: "build", previous: "plan" });
      expect(
        await harness.emitToolCall({ id: "call_build_again", name: "edit", arguments: { path: "src/a.ts" } }),
      ).toBeUndefined();
    } finally {
      sse.close();
    }
  });

  it("accepts an initial agent when creating a session and rejects unknown agents", async () => {
    const { harness, token, baseUrl } = await setup();
    const created = await httpRequest(baseUrl, "POST", "/api/session", {
      token,
      body: { title: "Plan first", agent: "plan" },
    });
    expect(created.status).toBe(200);
    expect(created.json.data).toMatchObject({ title: "Plan first", agent: "plan" });
    const sessionID = created.json.data.id as string;
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(messages.json.data.some((message: any) => message.type === "agent-switched")).toBe(false);
    expect(
      await harness.emitToolCall({ id: "call_initial_plan_edit", name: "edit", arguments: { path: "src/a.ts" } }),
    ).toMatchObject({ block: true });

    const bad = await httpRequest(baseUrl, "POST", "/api/session", { token, body: { agent: "nope" } });
    expect(bad.status).toBe(400);
    expect((await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, { token, body: { agent: "nope" } })).status).toBe(400);
  });
});
