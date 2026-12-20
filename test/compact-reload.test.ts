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

describe("session compaction", () => {
  it("runs Pi compaction, streams started/ended events, and exposes the compaction in the transcript", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    harness.nextCompaction = { summary: "Short summary of the work" };

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const response = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/compact`, {
        token,
        body: {},
      });
      expect(response.status).toBe(200);
      expect(response.json.data).toMatchObject({
        sessionID,
        type: "compaction",
        delivery: "steer",
        payload: {},
      });
      const compactionID = response.json.data.id as string;
      expect(compactionID).toMatch(/^msg_/);

      const started = await sse.next();
      expect(started.type).toBe("session.compaction.started");
      expect(started.data).toMatchObject({ sessionID, reason: "manual", inputID: compactionID });

      const ended = await sse.next();
      expect(ended.type).toBe("session.compaction.ended");
      expect(ended.data).toMatchObject({
        sessionID,
        reason: "manual",
        text: "Short summary of the work",
      });
      expect(ended.data.model).toMatchObject({ providerID: "opencode-go", id: "kimi-k3" });

      const inbox = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
      expect(inbox.json.data).toEqual([]);

      const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
      const compaction = messages.json.data.find((message: any) => message.type === "compaction");
      expect(compaction).toMatchObject({
        id: compactionID,
        type: "compaction",
        status: "completed",
        reason: "manual",
        summary: "Short summary of the work",
      });
      expect(compaction.time.created).toBeGreaterThan(0);
    } finally {
      sse.close();
    }
  });

  it("emits session.compaction.failed when Pi cannot compact and accepts a client-supplied id", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    harness.nextCompaction = { error: "Nothing to compact (session too small)" };

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const response = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/compact`, {
        token,
        body: { id: "msg_compact_fail", delivery: "queue" },
      });
      expect(response.status).toBe(200);
      expect(response.json.data.id).toBe("msg_compact_fail");
      expect(response.json.data.delivery).toBe("queue");

      const started = await sse.next();
      expect(started.type).toBe("session.compaction.started");
      expect(started.data.inputID).toBe("msg_compact_fail");

      const failed = await sse.next();
      expect(failed.type).toBe("session.compaction.failed");
      expect(failed.data).toMatchObject({
        sessionID,
        reason: "manual",
        inputID: "msg_compact_fail",
        error: { type: "error", message: "Nothing to compact (session too small)" },
      });
    } finally {
      sse.close();
    }

    expect(
      (await httpRequest(baseUrl, "POST", "/api/session/ses_missing/compact", { token, body: {} })).status,
    ).toBe(404);
  });
});

describe("command status and reload", () => {
  it("shows status for bare /opencode-remote instead of starting the server", async () => {
    const harness = makeHarness();
    await harness.start();
    await harness.runCommand("");
    expect(harness.service.isRunning()).toBe(false);
    expect(harness.notifications.at(-1)?.message).toContain("OpenCode Remote: stopped");
    expect(harness.notifications.at(-1)?.message).toContain("/opencode-remote remote|lan|local");

    await harness.runCommand("local 0");
    expect(harness.service.isRunning()).toBe(true);
    await harness.runCommand("");
    const status = harness.notifications.filter((entry) => entry.message.includes("OpenCode Remote: running")).at(-1);
    expect(status?.message).toContain("Mode: local");
  });

  it("restarts the server after /reload using the same mode and port", async () => {
    const { harness, token, baseUrl } = await setup();
    const port = harness.service.runningInfo()!.port;

    await harness.reloadExtension();

    expect(harness.service.isRunning()).toBe(true);
    const info = harness.service.runningInfo()!;
    expect(info.mode).toBe("local");
    expect(info.port).toBe(port);
    const health = await httpRequest(`http://127.0.0.1:${port}`, "GET", "/api/info", { token });
    expect(health.status).toBe(200);
    expect(harness.notifications.some((entry) => entry.message.includes("restarted after reload"))).toBe(true);
    void baseUrl;
  });
});
