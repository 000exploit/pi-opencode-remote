import { afterEach, describe, expect, it } from "vitest";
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(25);
  }
  throw lastError ?? new Error("timed out waiting for condition");
}

function bashTool(harness: FakePiHarness): any {
  const tool = harness.current.registeredTools.get("bash");
  if (!tool) throw new Error("bash tool was not registered");
  return tool;
}

async function startBash(harness: FakePiHarness, callId: string, command: string): Promise<void> {
  await harness.assistantMessage({ toolCalls: [{ id: callId, name: "bash", arguments: { command } }] });
  await harness.toolExecutionStart({ id: callId, name: "bash", arguments: { command } });
}

async function waitForShellStatus(baseUrl: string, token: string, shellID: string, status: string): Promise<any> {
  return waitFor(async () => {
    const response = await httpRequest(baseUrl, "GET", `/api/shell/${shellID}`, { token });
    if (response.status !== 200) return undefined;
    return response.json.data.status === status ? response.json.data : undefined;
  });
}

async function waitForSynthetic(
  baseUrl: string,
  token: string,
  sessionID: string,
  predicate: (text: string) => boolean,
): Promise<any> {
  return waitFor(async () => {
    const response = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    return (response.json.data as any[]).find(
      (message) => message.type === "synthetic" && typeof message.text === "string" && predicate(message.text),
    );
  });
}

describe("background bash tool", () => {
  it("moves a command that exceeds its foreground timeout to the background and notifies on completion", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const callId = "call_bg_timeout";
    const command = "sleep 0.45; printf bg-done";
    await startBash(harness, callId, command);

    const result = await bashTool(harness).execute(callId, { command, timeout: 0.08 }, undefined, undefined, undefined);
    const text = result.content[0].text as string;
    expect(text).toContain("Command moved to the background");
    expect(text).toContain("timeout of 0.08 seconds");
    expect(text).toContain("Do not start another copy while it is running");
    expect(result.details.shellID).toMatch(/^sh_/);
    expect(result.details.background).toBe(true);
    const shellID = result.details.shellID as string;
    await harness.toolExecutionEnd({ id: callId, name: "bash", arguments: { command } }, result);

    const listed = await httpRequest(baseUrl, "GET", "/api/shell", { token });
    expect(listed.json.data.map((shell: any) => shell.id)).toContain(shellID);

    const exited = await waitForShellStatus(baseUrl, token, shellID, "exited");
    expect(exited.exit).toBe(0);
    const output = await httpRequest(baseUrl, "GET", `/api/shell/${shellID}/output`, { token });
    expect(output.json.data.output).toBe("bg-done");

    const notification = await waitForSynthetic(baseUrl, token, sessionID, (body) =>
      body.includes(`<background-result kind="shell" id="${shellID}" state="completed"`),
    );
    expect(notification.text).toContain("bg-done");
    expect(notification.metadata).toMatchObject({ source: "shell", shellID, state: "completed" });

    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    const toolPart = (messages.json.data as any[])
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((part) => part.type === "tool" && part.id === callId);
    expect(toolPart?.state?.metadata).toMatchObject({ shellID, background: true, status: "running" });
  });

  it("starts an explicit background command immediately and notifies when it exits", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const callId = "call_bg_explicit";
    const command = "sleep 0.3; printf explicit-bg";
    await startBash(harness, callId, command);

    const startedAt = Date.now();
    const result = await bashTool(harness).execute(callId, { command, background: true }, undefined, undefined, undefined);
    expect(Date.now() - startedAt).toBeLessThan(250);
    expect(result.content[0].text).toContain("Command moved to the background");
    expect(result.content[0].text).not.toContain("did not finish within its timeout");
    expect(result.details.background).toBe(true);
    const shellID = result.details.shellID as string;
    await harness.toolExecutionEnd({ id: callId, name: "bash", arguments: { command } }, result);

    await waitForShellStatus(baseUrl, token, shellID, "exited");
    const output = await httpRequest(baseUrl, "GET", `/api/shell/${shellID}/output`, { token });
    expect(output.json.data.output).toBe("explicit-bg");
    const notification = await waitForSynthetic(baseUrl, token, sessionID, (body) =>
      body.includes(`<background-result kind="shell" id="${shellID}" state="completed"`),
    );
    expect(notification.text).toContain("explicit-bg");
  });

  it("moves active foreground bash calls to the background on POST /api/session/{id}/background", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const callId = "call_bg_promote";
    const command = "sleep 0.4; printf promoted-done";
    await startBash(harness, callId, command);

    const execution = bashTool(harness).execute(callId, { command, timeout: 10 }, undefined, undefined, undefined);
    await sleep(100);
    const promoted = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/background`, { token });
    expect(promoted.status).toBe(204);

    const result = await execution;
    expect(result.content[0].text).toContain("Command moved to the background");
    expect(result.content[0].text).not.toContain("did not finish within its timeout");
    expect(result.details.background).toBe(true);
    const shellID = result.details.shellID as string;
    await harness.toolExecutionEnd({ id: callId, name: "bash", arguments: { command } }, result);

    await waitForSynthetic(baseUrl, token, sessionID, (body) =>
      body.includes("User requested that active blocking work be moved to the background"),
    );
    await waitForShellStatus(baseUrl, token, shellID, "exited");
    const output = await httpRequest(baseUrl, "GET", `/api/shell/${shellID}/output`, { token });
    expect(output.json.data.output).toBe("promoted-done");
    await waitForSynthetic(baseUrl, token, sessionID, (body) =>
      body.includes(`<background-result kind="shell" id="${shellID}" state="completed"`),
    );

    // With nothing blocking, the endpoint is a no-op.
    expect((await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/background`, { token })).status).toBe(204);
  });

  it("notifies cancellation when a running background shell is stopped", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const callId = "call_bg_cancel";
    const command = "sleep 5";
    await startBash(harness, callId, command);

    const result = await bashTool(harness).execute(callId, { command, background: true }, undefined, undefined, undefined);
    const shellID = result.details.shellID as string;
    await harness.toolExecutionEnd({ id: callId, name: "bash", arguments: { command } }, result);

    expect((await httpRequest(baseUrl, "DELETE", `/api/shell/${shellID}`, { token })).status).toBe(204);
    expect((await httpRequest(baseUrl, "GET", `/api/shell/${shellID}`, { token })).status).toBe(404);
    const notification = await waitForSynthetic(baseUrl, token, sessionID, (body) =>
      body.includes(`<background-result kind="shell" id="${shellID}" state="cancelled"`),
    );
    expect(notification.text).toContain("Cancelled");
  });
});
