import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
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

interface ChildFixture {
  id: string;
  path: string;
  parentFile: string;
  root: string;
}

function writeChildSession(
  parentFile: string,
  cwd: string,
  options: { id?: string; name: string; userText: string; assistantText: string; runDir?: string },
): ChildFixture {
  const id = options.id ?? randomUUID();
  const root = join(dirname(parentFile), basename(parentFile, ".jsonl"));
  const directory = join(root, options.runDir ?? randomUUID(), "run-0");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "session.jsonl");
  const timestamp = new Date().toISOString();
  const entries = [
    {
      type: "session",
      version: 3,
      id,
      timestamp,
      cwd,
      parentSession: parentFile,
    },
    {
      type: "session_info",
      id: "si_child",
      parentId: null,
      timestamp,
      name: options.name,
    },
    {
      type: "message",
      id: "u_child",
      parentId: "si_child",
      timestamp,
      message: {
        role: "user",
        content: [{ type: "text", text: `You are a subagent spawned by another session.\n${options.userText}` }],
        timestamp: Date.parse(timestamp),
      },
    },
    {
      type: "message",
      id: "a_child",
      parentId: "u_child",
      timestamp,
      message: {
        role: "assistant",
        content: [{ type: "text", text: options.assistantText }],
        api: "openai-completions",
        provider: "opencode-go",
        model: "kimi-k3",
        stopReason: "stop",
        timestamp: Date.parse(timestamp) + 10,
      },
    },
  ];
  writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
  return { id, path, parentFile, root };
}

async function startParentTurn(harness: FakePiHarness, token: string, baseUrl: string, text: string) {
  const sessionID = harness.service.openCodeSessionId();
  const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
    token,
    body: { text },
  });
  expect(prompt.status).toBe(200);
  await harness.deliverNextUserMessage();
  await harness.agentStart();
  return { sessionID, prompt };
}

describe("pi-subagents integration", () => {
  it("links foreground subagent tool parts to real Pi child sessions and lists them", async () => {
    const { harness, token, baseUrl } = await setup();
    const { sessionID } = await startParentTurn(harness, token, baseUrl, "delegate a scout");
    const parentFile = harness.current.sm.getSessionFile();
    expect(parentFile).toBeTruthy();

    const child = writeChildSession(parentFile!, harness.cwd, {
      name: "scout: Inspect the code",
      userText: "Inspect the code",
      assistantText: "Child answer",
    });
    const childSessionID = `ses_${child.id}`;
    const call = {
      id: "call_subagent_fg",
      name: "subagent",
      arguments: { agent: "scout", task: "Inspect the code", async: false },
    };
    await harness.assistantMessage({ toolCalls: [call] });
    await harness.toolExecutionStart(call);
    await harness.toolExecutionUpdate(call, {
      content: [{ type: "text", text: "running" }],
      details: { results: [{ agent: "scout", sessionFile: child.path }] },
    });
    await harness.toolExecutionEnd(call, {
      content: [{ type: "text", text: "Child answer" }],
      details: {
        mode: "single",
        results: [{ agent: "scout", sessionFile: child.path, sessionName: "scout: Inspect the code" }],
      },
    });
    await harness.assistantMessage({ text: "Scout finished" });
    await harness.agentSettled();

    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(messages.status).toBe(200);
    const assistant = messages.json.data.find(
      (message: any) => message.type === "assistant" && message.content.some((part: any) => part.id === call.id),
    );
    const tool = assistant.content.find((part: any) => part.id === call.id);
    expect(tool.name).toBe("subagent");
    expect(tool.state.status).toBe("completed");
    expect(tool.state.input).toMatchObject({
      agent: "scout",
      description: "Inspect the code",
      prompt: "Inspect the code",
    });
    expect(tool.state.metadata).toMatchObject({
      sessionID: childSessionID,
      agent: "scout",
    });
    expect(tool.state.metadata.background).toBeUndefined();

    const fetched = await httpRequest(baseUrl, "GET", `/api/session/${childSessionID}`, { token });
    expect(fetched.status).toBe(200);
    expect(fetched.json.data).toMatchObject({
      id: childSessionID,
      parentID: sessionID,
      title: "Inspect the code",
      agent: "scout",
      location: { directory: harness.cwd },
    });
    const parentInfo = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}`, { token });
    expect(fetched.json.data.projectID).toBe(parentInfo.json.data.projectID);

    const children = await httpRequest(baseUrl, "GET", `/api/session?parentID=${sessionID}`, { token });
    expect(children.status).toBe(200);
    expect(children.json.data.map((row: any) => row.id)).toContain(childSessionID);
    expect(children.json.data.find((row: any) => row.id === childSessionID)).toMatchObject({
      parentID: sessionID,
      agent: "scout",
    });

    const roots = await httpRequest(baseUrl, "GET", "/api/session?parentID=null", { token });
    expect(roots.json.data.map((row: any) => row.id)).not.toContain(childSessionID);

    const childMessages = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${childSessionID}/message?order=asc`,
      { token },
    );
    expect(childMessages.status).toBe(200);
    expect(childMessages.json.data.map((message: any) => message.type)).toEqual(["user", "assistant"]);
    expect(childMessages.json.data[1].content[0].text).toBe("Child answer");
  });

  it("tracks background subagent children via async status artifacts", async () => {
    const { harness, token, baseUrl } = await setup();
    const { sessionID } = await startParentTurn(harness, token, baseUrl, "delegate in background");
    const parentFile = harness.current.sm.getSessionFile()!;

    const child = writeChildSession(parentFile, harness.cwd, {
      name: "reviewer: Review the change",
      userText: "Review the change",
      assistantText: "Background child answer",
      runDir: "async-run-1",
    });
    const childSessionID = `ses_${child.id}`;
    const asyncDir = join(harness.root, "pi-subagents-async", "run-1");
    mkdirSync(asyncDir, { recursive: true });
    writeFileSync(
      join(asyncDir, "status.json"),
      JSON.stringify({
        state: "running",
        steps: [{ agent: "reviewer", status: "running", sessionFile: child.path }],
      }),
    );
    const call = {
      id: "call_subagent_bg",
      name: "subagent",
      arguments: { agent: "reviewer", task: "Review the change", async: true },
    };
    await harness.assistantMessage({ toolCalls: [call] });
    await harness.toolExecutionStart(call);
    await harness.toolExecutionEnd(call, {
      content: [{ type: "text", text: "Subagent is working in the background" }],
      details: { mode: "single", results: [], asyncId: "run-1", asyncDir },
    });
    await harness.assistantMessage({ text: "Started in background" });
    await harness.agentSettled();

    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    const assistant = messages.json.data.find(
      (message: any) => message.type === "assistant" && message.content.some((part: any) => part.id === call.id),
    );
    const tool = assistant.content.find((part: any) => part.id === call.id);
    expect(tool.state.metadata).toMatchObject({
      sessionID: childSessionID,
      agent: "reviewer",
      background: true,
    });

    const childInfo = await httpRequest(baseUrl, "GET", `/api/session/${childSessionID}`, { token });
    expect(childInfo.status).toBe(200);
    expect(childInfo.json.data).toMatchObject({
      parentID: sessionID,
      title: "Review the change",
      agent: "reviewer",
    });

    // Even when the parent turn is idle, the async child's status artifact marks it running.
    const active = await httpRequest(baseUrl, "GET", "/api/session/active", { token });
    expect(active.json.data).toHaveProperty(childSessionID);
    expect(active.json.data).not.toHaveProperty(sessionID);

    // Once the async artifact reports completion, the child is no longer active.
    writeFileSync(join(asyncDir, "status.json"), JSON.stringify({ state: "complete", steps: [{ status: "complete", sessionFile: child.path }] }));
    const idle = await httpRequest(baseUrl, "GET", "/api/session/active", { token });
    expect(idle.json.data).not.toHaveProperty(childSessionID);
  });
});

describe("pi-subagents live child updates and child creation", () => {
  it("streams new child transcript entries over SSE as child-session events", async () => {
    const { harness, token, baseUrl } = await setup();
    const { sessionID } = await startParentTurn(harness, token, baseUrl, "live child");
    const parentFile = harness.current.sm.getSessionFile()!;
    const childId = randomUUID();
    const childSessionID = `ses_${childId}`;
    const root = join(dirname(parentFile), basename(parentFile, ".jsonl"));
    const directory = join(root, randomUUID(), "run-0");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "session.jsonl");
    const baseTs = new Date().toISOString();
    const baseLines = [
      { type: "session", version: 3, id: childId, timestamp: baseTs, cwd: harness.cwd, parentSession: parentFile },
      { type: "session_info", id: "si_live", parentId: null, timestamp: baseTs, name: "worker: Live task" },
      {
        type: "message",
        id: "u_live",
        parentId: "si_live",
        timestamp: baseTs,
        message: {
          role: "user",
          content: [{ type: "text", text: "You are a subagent spawned by another session.\nDo live work" }],
          timestamp: Date.parse(baseTs),
        },
      },
    ];
    writeFileSync(path, `${baseLines.map((line) => JSON.stringify(line)).join("\n")}\n`, "utf8");
    // Let the watcher establish its baseline for the already-written child file.
    await new Promise((resolve) => setTimeout(resolve, 450));
    await harness.assistantMessage({ text: "Spawned" });
    await harness.agentSettled();

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next(); // connected
      const append = (entries: Record<string, unknown>[]) => {
        writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n", {
          encoding: "utf8",
          flag: "a",
        });
      };
      const ts1 = new Date().toISOString();
      append([
        {
          type: "message",
          id: "a_tool",
          parentId: "u_live",
          timestamp: ts1,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Checking" },
              { type: "toolCall", id: "tc_child_1", name: "bash", arguments: { command: "echo hi" } },
            ],
            provider: "opencode-go",
            model: "kimi-k3",
            stopReason: "toolUse",
            timestamp: Date.parse(ts1),
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
          },
        },
        {
          type: "message",
          id: "tr_child_1",
          parentId: "a_tool",
          timestamp: ts1,
          message: {
            role: "toolResult",
            toolCallId: "tc_child_1",
            toolName: "bash",
            content: [{ type: "text", text: "hi\n" }],
            details: { exitCode: 0 },
            isError: false,
            timestamp: Date.parse(ts1) + 1,
          },
        },
        {
          type: "message",
          id: "a_final",
          parentId: "tr_child_1",
          timestamp: ts1,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "All done" }],
            provider: "opencode-go",
            model: "kimi-k3",
            stopReason: "stop",
            timestamp: Date.parse(ts1) + 2,
            usage: { input: 20, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 27 },
          },
        },
      ]);
      const events = await sse.collectUntil(
        (event) => event.type === "session.execution.succeeded" && event.data.sessionID === childSessionID,
        5000,
      );
      const childEvents = events.filter((event) => event.data.sessionID === childSessionID);
      expect(childEvents.map((event) => event.type)).toEqual(
        expect.arrayContaining([
          "session.execution.started",
          "session.step.started",
          "session.text.ended",
          "session.tool.input.started",
          "session.tool.input.ended",
          "session.tool.called",
          "session.step.ended",
          "session.tool.success",
          "session.execution.succeeded",
        ]),
      );
      const toolSuccess = childEvents.find((event) => event.type === "session.tool.success")!;
      expect(toolSuccess.data.id).toBe("tc_child_1");
      expect(toolSuccess.data.metadata).toMatchObject({ exit: 0 });
      const finalText = childEvents
        .filter((event) => event.type === "session.text.ended")
        .map((event) => event.data.text);
      expect(finalText).toContain("All done");
      expect(events.some((event) => event.type === "session.execution.succeeded" && event.data.sessionID === sessionID)).toBe(false);
    } finally {
      sse.close();
    }
  });

  it("creates a child session via POST /api/session with parentID", async () => {
    const { harness, token, baseUrl } = await setup();
    const { sessionID } = await startParentTurn(harness, token, baseUrl, "create child");
    await harness.assistantMessage({ text: "Parent ready" });
    await harness.agentSettled();

    const created = await httpRequest(baseUrl, "POST", "/api/session", {
      token,
      body: { parentID: sessionID, title: "Manual child", agent: "reviewer" },
    });
    expect(created.status).toBe(200);
    const childId = created.json.data.id as string;
    expect(created.json.data).toMatchObject({
      parentID: sessionID,
      title: "Manual child",
      agent: "reviewer",
      location: { directory: harness.cwd },
    });

    const parentFile = harness.current.sm.getSessionFile()!;
    const children = await httpRequest(baseUrl, "GET", `/api/session?parentID=${sessionID}`, { token });
    expect(children.json.data.map((row: any) => row.id)).toContain(childId);
    const roots = await httpRequest(baseUrl, "GET", "/api/session?parentID=null", { token });
    expect(roots.json.data.map((row: any) => row.id)).not.toContain(childId);
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${childId}/message?order=asc`, { token });
    expect(messages.status).toBe(200);
    expect(messages.json.data).toEqual([]);
    const header = JSON.parse(
      readFileSync(
        join(dirname(parentFile), basename(parentFile, ".jsonl"), `manual-${childId.replace(/^ses_/, "").slice(0, 8)}`, "run-0", "session.jsonl"),
        "utf8",
      ).split("\n")[0]!,
    );
    expect(header).toMatchObject({ type: "session", parentSession: parentFile, cwd: harness.cwd });

    const missingParent = await httpRequest(baseUrl, "POST", "/api/session", {
      token,
      body: { parentID: "ses_00000000-0000-0000-0000-000000000000" },
    });
    expect(missingParent.status).toBe(404);
  });
});
