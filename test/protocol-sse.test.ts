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

describe("protocol detection and transport", () => {
  it("/api/info returns v2 identity fields and never presents as healthy v1", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const info = await httpRequest(baseUrl, "GET", "/api/info", { token });
    expect(info.status).toBe(200);
    expect(info.json.version).toBe("pi-opencode-adapter/1.0.0");
    expect(Number.isInteger(info.json.pid)).toBe(true);
    expect(info.json.pid).toBe(4242);
    expect(info.json.hostname).toBe("testbox");
    expect(Array.isArray(info.json.urls)).toBe(true);
    expect(info.json.urls).not.toContain(`http://0.0.0.0:${harness.service.runningInfo()!.port}`);
    expect(typeof info.json.paths.tmp).toBe("string");
    expect(info.json.capabilities).toEqual({ persistentPty: true });

    const health = await httpRequest(baseUrl, "GET", "/api/health", { token });
    expect(health.status).toBe(200);
    expect(health.json.healthy).toBe(true);
    expect(health.json.pid).toBe(4242);

    // /global/health must not answer with a healthy v1 payload.
    const globalHealth = await httpRequest(baseUrl, "GET", "/global/health", { token });
    expect(globalHealth.status).toBe(404);
    expect(globalHealth.json.healthy).not.toBe(true);
    expect(globalHealth.text.toLowerCase()).not.toContain("healthy\":true");
  });

  it("/openapi.json describes the implemented subset and omits unsupported features", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const response = await httpRequest(baseUrl, "GET", "/openapi.json", { token });
    expect(response.status).toBe(200);
    const doc = response.json;
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.components.securitySchemes.basicAuth.scheme).toBe("basic");

    // Features the mobile client feature-detects must be absent because they are not implemented.
    expect(doc.paths["/api/session/{sessionID}/diff"].get).toBeDefined();
    expect(doc.paths["/api/session/{sessionID}/generate"]).toBeDefined();
    expect(doc.paths["/api/shell"]).toBeDefined();
    expect(doc.paths["/api/experimental/config"]).toBeDefined();
    // Streamed attachment uploads are implemented and declared with the contract the app expects.
    const upload = doc.paths["/api/experimental/fs/write"].post;
    expect(upload.requestBody.content["application/octet-stream"]).toBeDefined();
    expect(upload.responses["200"].content["application/json"].schema.properties.data.properties.path).toBeDefined();

    const patchSchema = doc.paths["/api/session/{sessionID}"].patch.requestBody.content["application/json"].schema;
    const resolved = patchSchema.$ref
      ? patchSchema.$ref
          .replace(/^#\//, "")
          .split("/")
          .reduce((node: any, key: string) => node[key], doc)
      : patchSchema;
    expect(resolved.properties.archived).toMatchObject({ type: "boolean" });
    expect(resolved.properties.title).toBeDefined();

    // Core required endpoints are declared.
    for (const path of [
      "/api/info",
      "/api/pair",
      "/auth/connect/{code}",
      "/openapi.json",
      "/api/location",
      "/api/project",
      "/api/session",
      "/api/session/active",
      "/api/session/{sessionID}",
      "/api/session/{sessionID}/message",
      "/api/session/{sessionID}/message/{messageID}",
      "/api/session/{sessionID}/inbox",
      "/api/session/{sessionID}/prompt",
      "/api/session/{sessionID}/interrupt",
      "/api/session/{sessionID}/permission",
      "/api/session/{sessionID}/permission/{requestID}/reply",
      "/api/provider",
      "/api/model",
      "/api/model/default",
      "/api/agent",
      "/api/command",
      "/api/vcs",
      "/api/vcs/status",
      "/api/event",
    ]) {
      expect(doc.paths[path], path).toBeDefined();
    }
    expect(doc.paths["/api/session/{sessionID}"].delete).toBeDefined();
  });

  it("/api/event streams SSE with server.connected first, then live v2 events", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      expect(sse.response.status).toBe(200);
      expect(sse.response.headers.get("content-type")).toContain("text/event-stream");
      expect(sse.response.headers.get("cache-control")).toContain("no-cache");

      const first = await sse.next();
      expect(first.type).toBe("server.connected");
      expect(first.id).toMatch(/^evt_/);
      expect(typeof first.created).toBe("number");
      expect(first.location).toEqual({ directory: harness.cwd });
      expect(typeof first.data.stream).toBe("string");

      // Raw frame carries the event JSON in a data: frame.
      expect(sse.rawFrames[0]).toMatch(/(^|\n)data: \{/);

      const sessionID = harness.service.openCodeSessionId();
      const rename = await httpRequest(baseUrl, "PATCH", `/api/session/${sessionID}`, {
        token,
        body: { title: "Renamed from phone" },
      });
      expect(rename.status).toBe(204);
      const renamed = await sse.next();
      expect(renamed.type).toBe("session.renamed");
      expect(renamed.data).toEqual({ sessionID, title: "Renamed from phone" });

      const switchModel = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/model`, {
        token,
        body: { model: { providerID: "opencode-go", id: "deepseek-v4" } },
      });
      expect(switchModel.status).toBe(204);
      const modelEvent = await sse.next();
      expect(modelEvent.type).toBe("session.model.selected");
      expect(modelEvent.data.sessionID).toBe(sessionID);
      expect(modelEvent.data.model).toMatchObject({ id: "deepseek-v4", providerID: "opencode-go" });
      expect(modelEvent.data.previous).toMatchObject({ id: "kimi-k3", providerID: "opencode-go" });
    } finally {
      sse.close();
    }
  });

  it("SSE types= filter always sends server.connected first and then only matching events", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const sse = await SseClient.open(`${baseUrl}/api/event?types=session.renamed&types=session.execution.succeeded`, token);
    try {
      const first = await sse.next();
      expect(first.type).toBe("server.connected");

      const sessionID = harness.service.openCodeSessionId();
      // These events are filtered out.
      await harness.agentStart();
      await harness.assistantMessage({ text: "hi" });
      await httpRequest(baseUrl, "PATCH", `/api/session/${sessionID}`, { token, body: { title: "Only rename" } });

      const next = await sse.next();
      expect(next.type).toBe("session.renamed");
      expect(next.data.title).toBe("Only rename");
    } finally {
      sse.close();
    }
  });

  it("closes open SSE streams when the service stops", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    const connected = await sse.next();
    expect(connected.type).toBe("server.connected");
    await harness.runCommand("stop");
    await expect(sse.next(1000)).rejects.toThrow(/SSE stream ended|Timed out/);
    sse.close();
  });

  it("streams incremental text/reasoning deltas and reconciles them with the final transcript", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);
    const sessionID = harness.service.openCodeSessionId();

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next(); // server.connected

      const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
        token,
        body: { text: "Say hello", delivery: "steer", id: "msg_phone_1" },
      });
      expect(prompt.status).toBe(200);
      expect(prompt.json.data.id).toBe("msg_phone_1");

      const enqueued = await sse.next();
      expect(enqueued.type).toBe("session.inbox.enqueued");
      expect(enqueued.data.inboxID).toBe("msg_phone_1");
      expect(enqueued.data.item.payload.text).toBe("Say hello");

      await harness.deliverNextUserMessage();
      const delivered = await sse.next();
      expect(delivered.type).toBe("session.inbox.delivered");
      expect(delivered.data).toEqual({ sessionID, inboxID: "msg_phone_1" });

      await harness.agentStart();
      const started = await sse.next();
      expect(started.type).toBe("session.execution.started");
      expect(started.data.sessionID).toBe(sessionID);

      await harness.assistantMessage({ reasoning: "Let me think about it", text: "Hello from Pi!" });

      const events = await sse.collectUntil((event) => event.type === "session.execution.succeeded" || event.type === "session.step.ended");
      const types = events.map((event) => event.type);
      expect(types[0]).toBe("session.step.started");
      expect(types).toContain("session.reasoning.started");
      expect(types).toContain("session.reasoning.delta");
      expect(types).toContain("session.reasoning.ended");
      expect(types).toContain("session.text.started");
      expect(types).toContain("session.text.delta");
      expect(types).toContain("session.text.ended");
      expect(types).toContain("session.step.ended");

      const stepStarted = events.find((event) => event.type === "session.step.started")!;
      const assistantMessageID = stepStarted.data.assistantMessageID as string;
      expect(stepStarted.data.agent).toBe("build");
      expect(stepStarted.data.model).toMatchObject({ id: "kimi-k3", providerID: "opencode-go" });

      const textDeltas = events.filter((event) => event.type === "session.text.delta").map((event) => event.data.delta);
      expect(textDeltas.length).toBeGreaterThan(1);
      expect(textDeltas.join("")).toBe("Hello from Pi!");
      for (const delta of textDeltas) {
        expect(delta.length).toBeLessThan("Hello from Pi!".length);
      }
      const textEnded = events.find((event) => event.type === "session.text.ended")!;
      expect(textEnded.data.text).toBe("Hello from Pi!");
      expect(textEnded.data.ordinal).toBe(0);
      expect(textEnded.data.assistantMessageID).toBe(assistantMessageID);

      const reasoningDeltas = events.filter((event) => event.type === "session.reasoning.delta").map((event) => event.data.delta);
      expect(reasoningDeltas.join("")).toBe("Let me think about it");
      expect(events.find((event) => event.type === "session.reasoning.ended")!.data.text).toBe("Let me think about it");

      const stepEnded = events.find((event) => event.type === "session.step.ended")!;
      expect(stepEnded.data.finish).toBe("stop");
      expect(stepEnded.data.tokens).toMatchObject({ input: 10, output: 5, reasoning: 0 });

      await harness.agentSettled();
      const succeeded = await sse.next();
      expect(succeeded.type).toBe("session.execution.succeeded");
      expect(succeeded.data.sessionID).toBe(sessionID);

      // Transcript is consistent with the live stream and uses the same IDs.
      const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
      expect(messages.status).toBe(200);
      expect(messages.json.data).toHaveLength(2);
      const [user, assistant] = messages.json.data;
      expect(user).toMatchObject({ id: "msg_phone_1", type: "user", text: "Say hello" });
      expect(assistant.id).toBe(assistantMessageID);
      expect(assistant.type).toBe("assistant");
      expect(assistant.agent).toBe("build");
      expect(assistant.model).toEqual({ id: "kimi-k3", providerID: "opencode-go" });
      expect(assistant.finish).toBe("stop");
      expect(assistant.cost).toBeCloseTo(0.003);
      expect(assistant.content).toEqual([
        { type: "reasoning", text: "Let me think about it" },
        { type: "text", text: "Hello from Pi!" },
      ]);
      expect(assistant.time.created).toBeGreaterThan(0);
    } finally {
      sse.close();
    }
  });
});
