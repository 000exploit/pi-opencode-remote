import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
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

async function runTurn(harness: FakePiHarness, token: string, baseUrl: string, sessionID: string, text: string, answer: string) {
  const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
    token,
    body: { text, delivery: "steer" },
  });
  expect(prompt.status).toBe(200);
  const promptID = prompt.json.data.id as string;
  await harness.deliverNextUserMessage();
  await harness.agentStart();
  await harness.assistantMessage({ text: answer });
  await harness.agentSettled();
  return promptID;
}

describe("fork", () => {
  it("forks a session before a user message and exposes it as a top-level session", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const firstUser = await runTurn(harness, token, baseUrl, sessionID, "First question", "First answer");
    const secondUser = await runTurn(harness, token, baseUrl, sessionID, "Second question", "Second answer");

    const before = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(before.json.data.map((message: any) => message.id)).toEqual([
      firstUser,
      expect.any(String),
      secondUser,
      expect.any(String),
    ]);

    const forked = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/fork`, {
      token,
      body: { before: secondUser },
    });
    expect(forked.status).toBe(200);
    const forkID = forked.json.data.id as string;
    expect(forkID).not.toBe(sessionID);
    expect(forked.json.data.parentID).toBeUndefined();
    expect(forked.json.data.fork).toMatchObject({
      sessionID,
      boundary: { type: "before", messageID: secondUser },
    });
    expect(harness.service.openCodeSessionId()).toBe(forkID);

    const forkMessages = await httpRequest(baseUrl, "GET", `/api/session/${forkID}/message?order=asc`, { token });
    expect(forkMessages.json.data.map((message: any) => message.type)).toEqual(["user", "assistant"]);
    expect(forkMessages.json.data[0].text).toBe("First question");

    // Forked sessions are roots, not child/subagent sessions.
    const roots = await httpRequest(baseUrl, "GET", "/api/session?parentID=null", { token });
    expect(roots.json.data.map((session: any) => session.id)).toEqual(expect.arrayContaining([sessionID, forkID]));

    expect(
      (await httpRequest(baseUrl, "POST", `/api/session/${forkID}/fork`, { token, body: { before: "msg_missing" } })).status,
    ).toBe(404);
  });

  it("copies the full history when before is omitted", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    await runTurn(harness, token, baseUrl, sessionID, "Hello", "Hi");
    const forked = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/fork`, { token, body: {} });
    expect(forked.status).toBe(200);
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${forked.json.data.id}/message?order=asc`, { token });
    expect(messages.json.data).toHaveLength(2);
  });
});

describe("revert", () => {
  it("stages, clears and commits a revert at a user message", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    await runTurn(harness, token, baseUrl, sessionID, "Keep me", "Kept");
    const secondUser = await runTurn(harness, token, baseUrl, sessionID, "Drop me", "Dropped");

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const staged = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/revert/stage`, {
        token,
        body: { messageID: secondUser },
      });
      expect(staged.status).toBe(200);
      expect(staged.json.data).toEqual({ messageID: secondUser });
      const stagedEvent = await sse.next();
      expect(stagedEvent.type).toBe("session.revert.staged");
      expect(stagedEvent.data).toMatchObject({ sessionID, revert: { messageID: secondUser } });

      const session = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}`, { token });
      expect(session.json.data.revert).toEqual({ messageID: secondUser });
      const stillThere = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
      expect(stillThere.json.data).toHaveLength(4);

      const cleared = await httpRequest(baseUrl, "DELETE", `/api/session/${sessionID}/revert`, { token });
      expect(cleared.status).toBe(204);
      const clearedEvent = await sse.next();
      expect(clearedEvent.type).toBe("session.revert.cleared");
      expect(clearedEvent.data).toEqual({ sessionID });
      const afterClear = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}`, { token });
      expect(afterClear.json.data.revert).toBeUndefined();

      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/revert/stage`, {
        token,
        body: { messageID: secondUser },
      });
      await sse.next();
      const committed = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/revert/commit`, { token, body: {} });
      expect(committed.status).toBe(204);
      const committedEvent = await sse.next();
      expect(committedEvent.type).toBe("session.revert.committed");
      expect(committedEvent.data).toEqual({ sessionID, to: secondUser });

      const reverted = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
      expect(reverted.json.data).toHaveLength(2);
      expect(reverted.json.data[0].text).toBe("Keep me");
      expect(reverted.json.data[1].content[0]).toMatchObject({ type: "text", text: "Kept" });
      const afterCommit = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}`, { token });
      expect(afterCommit.json.data.revert).toBeUndefined();
    } finally {
      sse.close();
    }

    expect(
      (
        await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/revert/stage`, {
          token,
          body: { messageID: "msg_missing" },
        })
      ).status,
    ).toBe(404);
  });
});

describe("inbox cancel and delivery updates", () => {
  it("cancels a queued prompt before delivery and leaves no Pi submission", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const first = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Running", delivery: "steer" },
    });
    expect(first.status).toBe(200);
    await harness.deliverNextUserMessage();
    await harness.agentStart();

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const queued = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
        token,
        body: { id: "msg_queued_cancel", text: "Queued to cancel", delivery: "queue" },
      });
      expect(queued.status).toBe(200);
      await sse.next(); // inbox.enqueued
      // Queue delivery waits while Pi is busy, so nothing was handed to Pi yet.
      expect(harness.submittedPrompts).toHaveLength(0);
      const inbox = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
      expect(inbox.json.data.map((item: any) => item.id)).toEqual(["msg_queued_cancel"]);

      const cancelled = await httpRequest(baseUrl, "DELETE", `/api/session/${sessionID}/inbox/msg_queued_cancel`, {
        token,
      });
      expect(cancelled.status).toBe(204);
      const cancelledEvent = await sse.next();
      expect(cancelledEvent.type).toBe("session.inbox.cancelled");
      expect(cancelledEvent.data).toEqual({ sessionID, inboxID: "msg_queued_cancel" });
      expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token })).json.data).toEqual([]);
      expect(harness.submittedPrompts).toHaveLength(0);

      await harness.agentSettled();
      expect(harness.submittedPrompts).toHaveLength(0);
      // Cancelling again or an unknown inbox item is a no-op.
      expect(
        (await httpRequest(baseUrl, "DELETE", `/api/session/${sessionID}/inbox/msg_queued_cancel`, { token })).status,
      ).toBe(204);
    } finally {
      sse.close();
    }
  });

  it("steers a queued prompt, rejects changing an already-sent one, and delivers queued prompts after settle", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Running", delivery: "steer" },
    });
    await harness.deliverNextUserMessage();
    await harness.agentStart();

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
        token,
        body: { id: "msg_queue_to_steer", text: "Wake up", delivery: "queue" },
      });
      await sse.next();
      const steered = await httpRequest(baseUrl, "PATCH", `/api/session/${sessionID}/inbox/msg_queue_to_steer`, {
        token,
        body: { delivery: "steer" },
      });
      expect(steered.status).toBe(204);
      const changed = await sse.next();
      expect(changed.type).toBe("session.inbox.delivery.changed");
      expect(changed.data).toEqual({ sessionID, inboxID: "msg_queue_to_steer", delivery: "steer" });
      expect(harness.submittedPrompts).toHaveLength(1);
      expect(harness.submittedPrompts[0]!.options?.deliverAs).toBe("steer");

      // Once handed to Pi it can no longer switch back to queue.
      const back = await httpRequest(baseUrl, "PATCH", `/api/session/${sessionID}/inbox/msg_queue_to_steer`, {
        token,
        body: { delivery: "queue" },
      });
      expect(back.status).toBe(409);

      await harness.deliverNextUserMessage();
      await harness.agentSettled();

      // A new queued prompt is delivered automatically when the session becomes idle.
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
        token,
        body: { text: "Another run", delivery: "steer" },
      });
      await harness.deliverNextUserMessage();
      await harness.agentStart();
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
        token,
        body: { id: "msg_after_settle", text: "Run me next", delivery: "queue" },
      });
      expect(harness.submittedPrompts).toHaveLength(0);
      await harness.agentSettled();
      expect(harness.submittedPrompts).toHaveLength(1);
      await harness.deliverNextUserMessage();
      const inbox = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
      expect(inbox.json.data).toEqual([]);
    } finally {
      sse.close();
    }
  });
});

describe("context, context usage and side questions", () => {
  it("returns active context, usage buckets/steps and raw context index", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    harness.systemPrompt = "You are Pi.";
    harness.tools = [
      { name: "read", description: "Read a file", parameters: { type: "object" }, sourceInfo: { source: "builtin" } },
    ];
    harness.contextUsage = { tokens: 1234, contextWindow: 200000, percent: 0.6 };
    const userID = await runTurn(harness, token, baseUrl, sessionID, "Explain this", "Here is the answer");
    void userID;

    const context = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/context`, { token });
    expect(context.status).toBe(200);
    expect(context.json.data.map((message: any) => message.type)).toEqual(["user", "assistant"]);

    const usage = await httpRequest(
      baseUrl,
      "GET",
      `/api/experimental/session/${sessionID}/context/usage?topItems=5&includeText=true`,
      { token },
    );
    expect(usage.status).toBe(200);
    expect(usage.json.data).toMatchObject({
      sessionID,
      compacted: false,
      compactionCount: 0,
      estimatedTotal: 1234,
      window: { measured: 1234, limit: 200000, lastOutput: 5, lastReasoning: 0 },
      prompt: { source: "live" },
    });
    expect(usage.json.data.prompt.system[0]).toMatchObject({ label: "system", text: "You are Pi." });
    expect(usage.json.data.prompt.tools[0]).toMatchObject({ label: "read", source: "builtin" });
    expect(usage.json.data.steps).toHaveLength(1);
    expect(usage.json.data.steps[0]).toMatchObject({ input: 10, output: 5, prompt: 10, primary: "chat" });
    expect(usage.json.data.buckets.map((bucket: any) => bucket.id)).toEqual(
      expect.arrayContaining(["baseline", "chat"]),
    );

    const noText = await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/context/usage`, { token });
    expect(noText.json.data.prompt.system[0].text).toBeUndefined();

    const raw = await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/context/raw`, { token });
    expect(raw.status).toBe(200);
    expect(raw.json.data).toMatchObject({ sessionID, source: "live", measuredPrompt: 1234 });
    expect(raw.json.data.parts.map((part: any) => part.slot)).toEqual(
      expect.arrayContaining(["system", "tools", "messages"]),
    );
  });

  it("answers a side question without mutating the transcript and records usage", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    harness.nextCompletion = {
      text: "Because reasons",
      usage: { input: 20, output: 7, cacheRead: 1, cacheWrite: 2, totalTokens: 30, cost: { total: 0.05 } },
    };
    const response = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/generate`, {
      token,
      body: { prompt: "Why?" },
    });
    expect(response.status).toBe(200);
    expect(response.json.data).toMatchObject({
      text: "Because reasons",
      cost: 0.05,
      tokens: { input: 20, output: 7, reasoning: 0, cache: { read: 1, write: 2 } },
    });
    expect(harness.completions).toHaveLength(1);
    const sent = harness.completions[0]!;
    expect(sent.context.messages.at(-1)).toMatchObject({ role: "user", content: "Why?" });
    expect(harness.usageRecords).toHaveLength(1);
    expect(harness.usageRecords[0]).toMatchObject({ kind: "generate", provider: "opencode-go", model: "kimi-k3" });
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(messages.json.data).toEqual([]);
    const session = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}`, { token });
    expect(session.json.data.cost).toBeCloseTo(0.05);
    expect(session.json.data.tokens).toMatchObject({ input: 20, output: 7, reasoning: 0, cache: { read: 1, write: 2 } });

    harness.nextCompletion = { error: "provider unavailable" };
    const failed = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/generate`, {
      token,
      body: { prompt: "Again?" },
    });
    expect(failed.status).toBe(503);
    expect((await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/generate`, { token, body: {} })).status).toBe(400);
  });
});

describe("synthetic input, instructions, saved permissions and skill files", () => {
  it("adds synthetic input, exposes it in the transcript, and is idempotent by id", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const response = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/synthetic`, {
      token,
      body: {
        id: "msg_syn_1",
        text: "System note for the model",
        description: "Plan note",
        metadata: { notice: "plan" },
        resume: false,
      },
    });
    expect(response.status).toBe(200);
    expect(response.json.data).toMatchObject({
      id: "msg_syn_1",
      sessionID,
      type: "synthetic",
      delivery: "steer",
      payload: {
        text: "System note for the model",
        description: "Plan note",
        metadata: { notice: "plan" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const inbox = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
    expect(inbox.json.data).toEqual([]);
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(messages.json.data).toEqual([
      expect.objectContaining({
        id: "msg_syn_1",
        type: "synthetic",
        text: "System note for the model",
        description: "Plan note",
        metadata: { notice: "plan" },
      }),
    ]);
    const retry = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/synthetic`, {
      token,
      body: { id: "msg_syn_1", text: "System note for the model", resume: false },
    });
    expect(retry.status).toBe(200);
    expect(retry.json.data.id).toBe("msg_syn_1");
    expect((await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/synthetic`, { token, body: {} })).status).toBe(400);
    void harness;
  });

  it("stores instruction entries with validation and emits updates", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const put = await httpRequest(
        baseUrl,
        "PUT",
        `/api/experimental/session/${sessionID}/instructions/entries/artifact-rules`,
        { token, body: { value: "Follow the artifact rules" } },
      );
      expect(put.status).toBe(204);
      const updated = await sse.next();
      expect(updated.type).toBe("session.instructions.updated");
      expect(updated.data).toMatchObject({
        sessionID,
        text: "Follow the artifact rules",
        delta: { "artifact-rules": "Follow the artifact rules" },
      });

      const listed = await httpRequest(
        baseUrl,
        "GET",
        `/api/experimental/session/${sessionID}/instructions/entries`,
        { token },
      );
      expect(listed.json.data).toEqual([{ key: "artifact-rules", value: "Follow the artifact rules" }]);

      const removed = await httpRequest(
        baseUrl,
        "DELETE",
        `/api/experimental/session/${sessionID}/instructions/entries/artifact-rules`,
        { token },
      );
      expect(removed.status).toBe(204);
      const cleared = await sse.next();
      expect(cleared.type).toBe("session.instructions.updated");
      expect(
        (
          await httpRequest(baseUrl, "GET", `/api/experimental/session/${sessionID}/instructions/entries`, {
            token,
          })
        ).json.data,
      ).toEqual([]);
      expect(
        (
          await httpRequest(baseUrl, "PUT", `/api/experimental/session/${sessionID}/instructions/entries/BadKey`, {
            token,
            body: { value: "x" },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await httpRequest(baseUrl, "PUT", `/api/experimental/session/${sessionID}/instructions/entries/big`, {
            token,
            body: { value: "x".repeat(300 * 1024) },
          })
        ).status,
      ).toBe(413);
    } finally {
      sse.close();
    }
    void harness;
  });

  it("lists, updates and removes saved permissions created by always replies", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const toPlan = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, { token, body: { agent: "plan" } });
    expect(toPlan.status).toBe(204);
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const pending = harness.emitToolCall({ id: "call_saved", name: "bash", arguments: { command: "echo ok" } });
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

      const saved = await httpRequest(baseUrl, "GET", "/api/permission/saved", { token });
      expect(saved.status).toBe(200);
      expect(saved.json.data).toHaveLength(1);
      const entry = saved.json.data[0];
      expect(entry).toMatchObject({ projectID: expect.any(String), action: "shell", resource: "*" });
      expect(entry.time.created).toBeGreaterThan(0);

      const updated = await httpRequest(baseUrl, "PATCH", `/api/permission/saved/${entry.id}`, {
        token,
        body: { resource: "git *" },
      });
      expect(updated.status).toBe(200);
      expect(updated.json.data).toMatchObject({ id: entry.id, action: "shell", resource: "git *" });

      const removed = await httpRequest(baseUrl, "DELETE", `/api/permission/saved/${entry.id}`, { token });
      expect(removed.status).toBe(204);
      expect((await httpRequest(baseUrl, "GET", "/api/permission/saved", { token })).json.data).toEqual([]);
      expect((await httpRequest(baseUrl, "DELETE", `/api/permission/saved/${entry.id}`, { token })).status).toBe(404);
    } finally {
      sse.close();
    }
  });

  it("serves skill files with SKILL.md frontmatter stripped", async () => {
    const { harness, token, baseUrl } = await setup();
    const skillDir = join(harness.root, "skills", "files");
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    writeFileSync(skillPath, "---\nname: files\ndescription: File skill\n---\n\nSkill body\n");
    writeFileSync(join(skillDir, "reference.md"), "Reference text\n");
    harness.skills = [{ name: "files", description: "File skill", path: skillPath }];

    const body = await fetch(`${baseUrl}/api/experimental/skill/files/file/SKILL.md`, {
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}` },
    });
    expect(body.status).toBe(200);
    expect(await body.text()).toBe("Skill body\n");

    const extra = await fetch(`${baseUrl}/api/experimental/skill/files/file/reference.md`, {
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}` },
    });
    expect(extra.status).toBe(200);
    expect(await extra.text()).toBe("Reference text\n");

    const missing = await fetch(`${baseUrl}/api/experimental/skill/files/file/../../secret.txt`, {
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}` },
    });
    expect(missing.status).toBe(404);
  });
});

describe("MCP and skills catalogs", () => {
  it("lists MCP servers with inferred status and skills from Pi commands", async () => {
    const { harness, token, baseUrl } = await setup();
    harness.mcpServers = [
      { name: "docs", config: { url: "https://docs.example/mcp" } },
      { name: "off", config: { url: "https://off.example/mcp", enabled: false } },
    ];
    harness.tools = [{ name: "mcp__docs__search", description: "Search", parameters: {}, sourceInfo: { source: "mcp" } }];
    const skillDir = join(harness.root, "skills", "demo");
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    writeFileSync(skillPath, "---\nname: demo\ndescription: Demo skill\n---\n\nBody\n");
    harness.skills = [{ name: "demo", description: "Demo skill", path: skillPath, content: "Body" }];

    const mcp = await httpRequest(baseUrl, "GET", "/api/mcp", { token });
    expect(mcp.status).toBe(200);
    expect(mcp.json.location.directory).toBe(harness.cwd);
    expect(mcp.json.data).toEqual([
      { name: "docs", status: { status: "connected" } },
      { name: "off", status: { status: "disabled" } },
    ]);

    const skills = await httpRequest(baseUrl, "GET", "/api/skill", { token });
    expect(skills.status).toBe(200);
    expect(skills.json.data).toEqual([
      expect.objectContaining({
        id: "demo",
        name: "demo",
        description: "Demo skill",
        path: skillPath,
        content: expect.stringContaining("Body"),
      }),
    ]);
  });
});
