import { afterEach, describe, expect, it } from "vitest";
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

describe("streaming reasoning", () => {
  it("settles the thought when text starts even if thinking_end arrives late", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Think first", delivery: "steer" },
    });
    await harness.deliverNextUserMessage();
    await harness.agentStart();

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next(); // server.connected
      const timestamp = harness.nextTimestamp();
      const base = {
        role: "assistant",
        content: [],
        api: "openai-completions",
        provider: "opencode-go",
        model: "kimi-k3",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
        stopReason: "pending",
        timestamp,
      };
      const thinking = { ...base, content: [{ type: "thinking", thinking: "" }] };
      const answer = { ...base, content: [{ type: "thinking", thinking: "Let me think." }, { type: "text", text: "" }] };

      await harness.current.emit({ type: "message_start", message: base });
      await harness.current.emit({
        type: "message_update",
        message: thinking,
        assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: thinking },
      });
      await harness.current.emit({
        type: "message_update",
        message: thinking,
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Let me ", partial: thinking },
      });
      await harness.current.emit({
        type: "message_update",
        message: thinking,
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "think.", partial: thinking },
      });
      // The provider starts the answer while thinking_end is still pending.
      await harness.current.emit({
        type: "message_update",
        message: answer,
        assistantMessageEvent: { type: "text_start", contentIndex: 1, partial: answer },
      });
      await harness.current.emit({
        type: "message_update",
        message: answer,
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Hi", partial: answer },
      });
      // A late thinking_end must not emit a second reasoning.ended.
      await harness.current.emit({
        type: "message_update",
        message: answer,
        assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "Let me think.", partial: answer },
      });
      await harness.current.emit({
        type: "message_update",
        message: answer,
        assistantMessageEvent: { type: "text_end", contentIndex: 1, content: "Hi", partial: answer },
      });
      const finalMessage = {
        ...base,
        content: [{ type: "thinking", thinking: "Let me think." }, { type: "text", text: "Hi" }],
        stopReason: "stop",
      };
      await harness.current.emit({ type: "message_end", message: finalMessage });
      await harness.agentSettled();

      const events = await sse.collectUntil((event) => event.type === "session.execution.succeeded");
      const types = events.map((event) => event.type);
      const reasoningEnds = events.filter((event) => event.type === "session.reasoning.ended");
      expect(reasoningEnds).toHaveLength(1);
      expect(reasoningEnds[0]!.data.text).toBe("Let me think.");
      expect(types.indexOf("session.reasoning.ended")).toBeLessThan(types.indexOf("session.text.started"));
      expect(types.indexOf("session.reasoning.ended")).toBeLessThan(types.indexOf("session.text.delta"));
    } finally {
      sse.close();
    }
  });
});

describe("multi-step live messages", () => {
  it("gives each assistant step in one agent run its own message id in live events", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Use tools", delivery: "steer" },
    });
    await harness.deliverNextUserMessage();
    await harness.agentStart();
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      await harness.assistantMessage({
        reasoning: "First I inspect.",
        toolCalls: [{ id: "call_step_1", name: "read", arguments: { path: "a.txt" } }],
      });
      await harness.toolExecutionStart({ id: "call_step_1", name: "read", arguments: { path: "a.txt" } });
      await harness.toolExecutionEnd(
        { id: "call_step_1", name: "read", arguments: { path: "a.txt" } },
        { content: [{ type: "text", text: "contents" }] },
      );
      await harness.assistantMessage({ reasoning: "Then I answer.", text: "Final answer" });
      await harness.agentSettled();
      const events = await sse.collectUntil((event) => event.type === "session.execution.succeeded");
      const steps = events.filter((event) => event.type === "session.step.started");
      expect(steps).toHaveLength(2);
      const firstID = steps[0]!.data.assistantMessageID as string;
      const secondID = steps[1]!.data.assistantMessageID as string;
      expect(secondID).not.toBe(firstID);
      const tool = events.find((event) => event.type === "session.tool.called")!;
      expect(tool.data.assistantMessageID).toBe(firstID);
      const textEnds = events.filter((event) => event.type === "session.text.ended");
      expect(textEnds[textEnds.length - 1]!.data.assistantMessageID).toBe(secondID);
      const reasoningEnds = events.filter((event) => event.type === "session.reasoning.ended");
      expect(reasoningEnds.map((event) => event.data.assistantMessageID)).toEqual([firstID, secondID]);
      const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?type=assistant&order=asc`, { token });
      expect(messages.json.data.map((message: any) => message.id)).toEqual(expect.arrayContaining([firstID, secondID]));
    } finally {
      sse.close();
    }
  });
});

describe("interrupt resume", () => {
  it("leaves parked steering input alone without resume and drains it with resume=true", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "First run", delivery: "steer" },
    });
    await harness.deliverNextUserMessage();
    await harness.agentStart();

    const parked = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { id: "msg_parked", text: "Resume me", delivery: "steer" },
    });
    expect(parked.status).toBe(200);
    expect(harness.current.parkedSubmissions).toHaveLength(1);

    const interrupted = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/interrupt`, { token });
    expect(interrupted.json).toEqual({ interrupted: true });
    await harness.assistantMessage({ text: "Partial", stopReason: "aborted", errorMessage: "Aborted" });
    await harness.agentSettled(true);
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Without resume the steering item stays parked and pending.
    expect(harness.current.parkedSubmissions).toHaveLength(1);
    expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token })).json.data).toHaveLength(1);
    expect(harness.current.isIdleFlag).toBe(true);

    // resume=true while idle rings the parked input into a new run.
    const resumed = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/interrupt?resume=true`, { token });
    expect(resumed.json).toEqual({ interrupted: false });
    await waitFor(async () => {
      const inbox = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
      return harness.current.parkedSubmissions.length === 0 && inbox.json.data.length === 0 && !harness.current.isIdleFlag;
    });
    expect(harness.submittedPrompts).toHaveLength(0);
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    const texts = messages.json.data.filter((message: any) => message.type === "user").map((message: any) => message.text);
    expect(texts).toContain("Resume me");
    expect(messages.json.data.some((message: any) => message.type === "custom")).toBe(false);
  });

  it("resumes parked steering immediately after the aborted run settles when resume=true", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "First run", delivery: "steer" },
    });
    await harness.deliverNextUserMessage();
    await harness.agentStart();
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { id: "msg_resume", text: "Continue with this", delivery: "steer" },
    });
    const interrupted = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/interrupt?resume=true`, { token });
    expect(interrupted.json).toEqual({ interrupted: true });
    await harness.assistantMessage({ text: "Partial", stopReason: "aborted", errorMessage: "Aborted" });
    await harness.agentSettled(true);
    await waitFor(async () => {
      const inbox = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
      return harness.current.parkedSubmissions.length === 0 && inbox.json.data.length === 0 && !harness.current.isIdleFlag;
    });
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(messages.json.data.some((message: any) => message.type === "user" && message.text === "Continue with this")).toBe(true);
  });
});
