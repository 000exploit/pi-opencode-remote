import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";
import { SseClient, type SseEvent } from "./helpers/sse.ts";

const harnesses: FakePiHarness[] = [];

function makeHarness(auth: string[] = ["opencode-go"]): FakePiHarness {
  const harness = new FakePiHarness({ auth });
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
});

async function setup(auth: string[] = ["opencode-go"]) {
  const harness = makeHarness(auth);
  await harness.startRemote("local", 0);
  const paired = await pairHarness(harness);
  return { harness, ...paired };
}

async function runTurn(
  harness: FakePiHarness,
  token: string,
  baseUrl: string,
  text: string,
  reply: string,
): Promise<{ sessionID: string; userID: string; assistantID: string }> {
  const sessionID = harness.service.openCodeSessionId();
  const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
    token,
    body: { text },
  });
  expect(prompt.status).toBe(200);
  const userID = prompt.json.data.id;
  await harness.deliverNextUserMessage();
  await harness.agentStart();
  await harness.assistantMessage({ text: reply });
  await harness.agentSettled();
  const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
  const assistant = messages.json.data.find((message: any) => message.type === "assistant");
  return { sessionID, userID, assistantID: assistant.id };
}

describe("mobile workflow", () => {
  it("exposes location/project/session CRUD, multi-session browsing, switching, and deletion", async () => {
    const { harness, token, baseUrl } = await setup();
    const cwd = harness.cwd;

    const location = await httpRequest(baseUrl, "GET", `/api/location?location[directory]=${encodeURIComponent(cwd)}`, { token });
    expect(location.status).toBe(200);
    expect(location.json.directory).toBe(cwd);
    expect(location.json.project).toEqual({ id: expect.stringMatching(/^[0-9a-f]{40}$/), directory: cwd, canonical: cwd });
    expect((await httpRequest(baseUrl, "GET", "/api/location?location[directory]=/definitely/elsewhere", { token })).status).toBe(404);

    const projects = await httpRequest(baseUrl, "GET", "/api/project?archived=false", { token });
    expect(projects.status).toBe(200);
    expect(Array.isArray(projects.json)).toBe(true);
    expect(projects.json).toHaveLength(1);
    expect(projects.json[0]).toMatchObject({ id: location.json.project.id, canonical: cwd });
    expect(Array.isArray((await httpRequest(baseUrl, "GET", "/api/project?archived=true", { token })).json)).toBe(true);
    expect((await httpRequest(baseUrl, "GET", "/api/project?archived=true", { token })).json).toEqual([]);

    const first = await runTurn(harness, token, baseUrl, "First project prompt", "First answer");
    const firstSession = first.sessionID;

    const listed = await httpRequest(baseUrl, "GET", "/api/session?order=desc", { token });
    expect(listed.status).toBe(200);
    expect(listed.json.data).toHaveLength(1);
    expect(listed.json.data[0]).toMatchObject({ id: firstSession, title: "First project prompt", agent: "build" });
    expect(listed.json.data[0].location).toEqual({ directory: cwd });
    expect(listed.json.data[0].outcome).toBe("succeeded");

    // Create a new session (model + title) and observe session.created/session.renamed on SSE.
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next(); // connected
      const created = await httpRequest(baseUrl, "POST", "/api/session", {
        token,
        body: { title: "Second session", model: { providerID: "opencode-go", id: "deepseek-v4" }, location: { directory: cwd } },
      });
      expect(created.status).toBe(200);
      const secondSession = created.json.data.id as string;
      expect(secondSession).not.toBe(firstSession);
      expect(created.json.data.title).toBe("Second session");
      expect(created.json.data.model).toMatchObject({ id: "deepseek-v4", providerID: "opencode-go" });
      expect(harness.service.openCodeSessionId()).toBe(secondSession);
      expect(harness.current.model?.id).toBe("deepseek-v4");

      const events = await sse.collectUntil((event) => event.type === "session.renamed" && event.data.sessionID === secondSession);
      const createdEvent = events.find((event) => event.type === "session.created" && event.data.sessionID === secondSession);
      expect(createdEvent).toBeDefined();
      expect(createdEvent!.data.projectID).toBe(location.json.project.id);
      expect(createdEvent!.data.location).toEqual({ directory: cwd });
      const renamedEvent = events.find((event) => event.type === "session.renamed" && event.data.sessionID === secondSession);
      expect(renamedEvent!.data.title).toBe("Second session");
    } finally {
      sse.close();
    }

    // Give the new session a turn so Pi persists it as a session file.
    await runTurn(harness, token, baseUrl, "Second prompt", "Second answer");

    // Unknown model is rejected before creating any session.
    const instanceCount = harness.instances.length;
    const badCreate = await httpRequest(baseUrl, "POST", "/api/session", {
      token,
      body: { model: { providerID: "opencode", id: "console-model" } },
    });
    expect(badCreate.status).toBe(400);
    expect(harness.instances).toHaveLength(instanceCount);

    // Both sessions are listed; old one is browsable without switching.
    const all = await httpRequest(baseUrl, "GET", "/api/session?order=desc", { token });
    const ids = all.json.data.map((session: any) => session.id);
    expect(ids).toContain(firstSession);
    expect(ids).toContain(harness.service.openCodeSessionId());
    expect(all.json.cursor).toEqual({});

    const limited = await httpRequest(baseUrl, "GET", "/api/session?order=desc&limit=1", { token });
    expect(limited.json.data).toHaveLength(1);
    expect(typeof limited.json.cursor.next).toBe("string");
    const secondPage = await httpRequest(baseUrl, "GET", `/api/session?cursor=${encodeURIComponent(limited.json.cursor.next)}`, { token });
    expect(secondPage.json.data).toHaveLength(1);
    expect(secondPage.json.data[0].id).not.toBe(limited.json.data[0].id);

    const searched = await httpRequest(baseUrl, "GET", "/api/session?search=first%20project", { token });
    expect(searched.json.data.map((session: any) => session.id)).toEqual([firstSession]);

    const oldMessages = await httpRequest(baseUrl, "GET", `/api/session/${firstSession}/message?order=asc`, { token });
    expect(oldMessages.status).toBe(200);
    expect(oldMessages.json.data.map((message: any) => message.type)).toEqual(["user", "assistant"]);
    expect(oldMessages.json.data[0]).toMatchObject({ id: first.userID, text: "First project prompt" });
    expect(oldMessages.json.data[1]).toMatchObject({ id: first.assistantID, content: [{ type: "text", text: "First answer" }] });

    const oldInfo = await httpRequest(baseUrl, "GET", `/api/session/${firstSession}`, { token });
    expect(oldInfo.status).toBe(200);
    expect(oldInfo.json.data.id).toBe(firstSession);
    expect(oldInfo.json.data.outcome).toBe("succeeded");

    // Prompting the old session switches Pi to it first.
    const secondSession = harness.service.openCodeSessionId();
    const promptOld = await httpRequest(baseUrl, "POST", `/api/session/${firstSession}/prompt`, {
      token,
      body: { text: "Back to first" },
    });
    expect(promptOld.status).toBe(200);
    expect(harness.service.openCodeSessionId()).toBe(firstSession);
    await harness.deliverNextUserMessage();
    await harness.agentStart();
    await harness.assistantMessage({ text: "Welcome back" });
    await harness.agentSettled();

    // Delete the inactive session.
    const deletedInactive = await httpRequest(baseUrl, "DELETE", `/api/session/${secondSession}`, { token });
    expect(deletedInactive.status).toBe(204);
    expect((await httpRequest(baseUrl, "GET", `/api/session/${secondSession}`, { token })).status).toBe(404);

    // Delete the active idle session: Pi moves to a fresh session and the old file is removed.
    const activeFile = harness.current.sm.getSessionFile();
    expect(activeFile).toBeTruthy();
    const deletedActive = await httpRequest(baseUrl, "DELETE", `/api/session/${firstSession}`, { token });
    expect(deletedActive.status).toBe(204);
    expect(harness.service.openCodeSessionId()).not.toBe(firstSession);
    expect(existsSync(activeFile!)).toBe(false);

    // Archive/restore the active session, including list filters and SSE events.
    const archivableSession = harness.service.openCodeSessionId();
    const archiveSse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await archiveSse.next(); // connected
      expect(
        (await httpRequest(baseUrl, "PATCH", `/api/session/${archivableSession}`, { token, body: { archived: "yes" } })).status,
      ).toBe(400);
      const patchArchived = await httpRequest(baseUrl, "PATCH", `/api/session/${archivableSession}`, {
        token,
        body: { archived: true },
      });
      expect(patchArchived.status).toBe(204);
      const archivedEvent = await archiveSse.next();
      expect(archivedEvent.type).toBe("session.archived");
      expect(archivedEvent.data.sessionID).toBe(archivableSession);

      const archivedInfo = await httpRequest(baseUrl, "GET", `/api/session/${archivableSession}`, { token });
      expect(typeof archivedInfo.json.data.time.archived).toBe("number");
      const archivedOnly = await httpRequest(baseUrl, "GET", "/api/session?archived=true", { token });
      expect(archivedOnly.json.data.map((row: any) => row.id)).toContain(archivableSession);
      const archivedByProject = await httpRequest(
        baseUrl,
        "GET",
        `/api/session?archived=true&project=${location.json.project.id}`,
        { token },
      );
      expect(archivedByProject.json.data.map((row: any) => row.id)).toContain(archivableSession);
      const activeOnly = await httpRequest(baseUrl, "GET", "/api/session?archived=false", { token });
      expect(activeOnly.json.data.map((row: any) => row.id)).not.toContain(archivableSession);

      // Repeating the current state is a no-op and publishes no extra event.
      const repeated = await httpRequest(baseUrl, "PATCH", `/api/session/${archivableSession}`, {
        token,
        body: { archived: true },
      });
      expect(repeated.status).toBe(204);
      const patchRestored = await httpRequest(baseUrl, "PATCH", `/api/session/${archivableSession}`, {
        token,
        body: { archived: false },
      });
      expect(patchRestored.status).toBe(204);
      const restoredEvent = await archiveSse.next();
      expect(restoredEvent.type).toBe("session.unarchived");
      expect(restoredEvent.data.sessionID).toBe(archivableSession);

      const restoredInfo = await httpRequest(baseUrl, "GET", `/api/session/${archivableSession}`, { token });
      expect(restoredInfo.json.data.time.archived).toBeUndefined();
      const noArchived = await httpRequest(baseUrl, "GET", "/api/session?archived=true", { token });
      expect(noArchived.json.data.map((row: any) => row.id)).not.toContain(archivableSession);
      const restoredList = await httpRequest(baseUrl, "GET", "/api/session?archived=false", { token });
      expect(restoredList.json.data.map((row: any) => row.id)).toContain(archivableSession);
    } finally {
      archiveSse.close();
    }
  });

  it("prompt submission is asynchronous, idempotent, validates input, and preserves image attachments", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    expect((await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body: {} })).status).toBe(400);
    expect(
      (await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body: { text: "x", delivery: "later" } })).status,
    ).toBe(400);
    expect(
      (await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body: { text: "x", resume: false } })).status,
    ).toBe(400);
    expect(
      (await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body: { text: "x", files: [{ uri: "media:abc" }] } })).status,
    ).toBe(400);

    const png = Buffer.from("fake-png-bytes").toString("base64");
    const body = {
      id: "msg_idem_1",
      text: "Look at this",
      delivery: "steer",
      files: [{ uri: `data:image/png;base64,${png}`, name: "shot.png" }],
    };
    const first = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body });
    expect(first.status).toBe(200);
    expect(first.json.data).toMatchObject({
      id: "msg_idem_1",
      sessionID,
      type: "user",
      delivery: "steer",
      payload: { text: "Look at this", files: [{ uri: `data:image/png;base64,${png}`, name: "shot.png" }] },
    });
    expect(harness.submittedPrompts).toHaveLength(1);

    // Same ID + same content returns the original item and does not submit again.
    const repeat = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body });
    expect(repeat.status).toBe(200);
    expect(repeat.json).toEqual(first.json);
    expect(harness.submittedPrompts).toHaveLength(1);

    // Same ID with different content conflicts.
    const conflict = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { ...body, text: "Different text" },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json.name).toBe("ConflictError");

    // Pending inbox lists the item until delivered.
    const inboxBefore = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
    expect(inboxBefore.json.data).toHaveLength(1);
    expect(inboxBefore.json.data[0].id).toBe("msg_idem_1");

    await harness.deliverNextUserMessage();
    const inboxAfter = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
    expect(inboxAfter.json.data).toEqual([]);

    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(messages.json.data).toHaveLength(1);
    expect(messages.json.data[0]).toMatchObject({
      id: "msg_idem_1",
      type: "user",
      text: "Look at this",
      files: [{ uri: `data:image/png;base64,${png}`, mime: "image/png" }],
    });

    // After a stop/start the transcript still recognizes the same ID without duplicating it.
    await harness.runCommand("stop");
    await harness.runCommand("local 0");
    const newBase = harness.service.runningInfo()!.bindUrl;
    const beforeRetry = harness.submittedPrompts.length;
    const retryAfterRestart = await httpRequest(newBase, "POST", `/api/session/${sessionID}/prompt`, { token, body });
    expect(retryAfterRestart.status).toBe(200);
    expect(retryAfterRestart.json.data.id).toBe("msg_idem_1");
    expect(harness.submittedPrompts.length).toBe(beforeRetry);
  });

  it("paginates and filters transcript messages, and returns 404 for unknown messages", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body: { text: "Question" } });
    const userID = prompt.json.data.id;
    await harness.deliverNextUserMessage();
    await harness.agentStart();
    await harness.assistantMessage({ text: "Answer" });
    await harness.agentSettled();

    const asc = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(asc.json.data.map((message: any) => message.type)).toEqual(["user", "assistant"]);
    const assistantID = asc.json.data[1].id;

    const descPage1 = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=desc&limit=1`, { token });
    expect(descPage1.json.data).toHaveLength(1);
    expect(descPage1.json.data[0].id).toBe(assistantID);
    expect(typeof descPage1.json.cursor.next).toBe("string");

    const descPage2 = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?cursor=${encodeURIComponent(descPage1.json.cursor.next)}`, { token });
    expect(descPage2.json.data).toHaveLength(1);
    expect(descPage2.json.data[0].id).toBe(userID);
    expect(descPage2.json.cursor.next).toBeUndefined();

    // order + cursor is rejected like upstream InvalidCursorError.
    const invalid = await httpRequest(
      baseUrl,
      "GET",
      `/api/session/${sessionID}/message?cursor=${encodeURIComponent(descPage1.json.cursor.next)}&order=desc`,
      { token },
    );
    expect(invalid.status).toBe(400);
    expect(invalid.json.name).toBe("InvalidCursorError");

    const assistantOnly = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?type=assistant`, { token });
    expect(assistantOnly.json.data).toHaveLength(1);
    expect(assistantOnly.json.data[0].id).toBe(assistantID);

    const single = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message/${assistantID}`, { token });
    expect(single.status).toBe(200);
    expect(single.json.data.id).toBe(assistantID);
    expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message/msg_missing`, { token })).status).toBe(404);
    expect((await httpRequest(baseUrl, "GET", "/api/session/ses_missing/message", { token })).status).toBe(404);
  });

  it("interrupts a running turn and reports active sessions", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    expect((await httpRequest(baseUrl, "GET", "/api/session/active", { token })).json).toEqual({ data: {} });

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body: { text: "Long task" } });
      await harness.deliverNextUserMessage();
      await harness.agentStart();

      const active = await httpRequest(baseUrl, "GET", "/api/session/active", { token });
      expect(active.json).toEqual({ data: { [sessionID]: { type: "running" } } });

      const interrupted = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/interrupt?resume=true`, { token });
      expect(interrupted.status).toBe(200);
      expect(interrupted.json).toEqual({ interrupted: true });
      expect(harness.current.abortCalled).toBe(true);

      await harness.assistantMessage({ text: "Partial", stopReason: "aborted", errorMessage: "Aborted" });
      await harness.agentSettled(true);
      const events = await sse.collectUntil((event) => event.type === "session.execution.interrupted");
      const stepFailed = events.find((event) => event.type === "session.step.failed");
      expect(stepFailed).toBeDefined();
      expect(stepFailed!.data.error.type).toBe("aborted");
      expect(events.find((event) => event.type === "session.execution.interrupted")!.data).toEqual({ sessionID, reason: "user" });

      expect((await httpRequest(baseUrl, "GET", "/api/session/active", { token })).json).toEqual({ data: {} });
      const again = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/interrupt`, { token });
      expect(again.json).toEqual({ interrupted: false });

      const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?type=assistant`, { token });
      expect(messages.json.data[0].finish).toBe("error");
      expect(messages.json.data[0].error.type).toBe("aborted");
    } finally {
      sse.close();
    }
  });

  it("streams tool lifecycle, asks the phone for permission, honors reject/once/always, and persists tool parts", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const toPlan = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, { token, body: { agent: "plan" } });
    expect(toPlan.status).toBe(204);
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body: { text: "Run a command" } });
      await harness.deliverNextUserMessage();
      await harness.agentStart();
      await sse.collectUntil((event) => event.type === "session.execution.started");

      const call = { id: "call_1", name: "bash", arguments: { command: "echo hi" } };
      await harness.assistantMessage({ text: "Let me run it", toolCalls: [call] });
      const stepEvents = await sse.collectUntil((event) => event.type === "session.step.ended");
      const assistantID = stepEvents.find((event) => event.type === "session.step.started")!.data.assistantMessageID as string;
      expect(stepEvents.map((event) => event.type)).toEqual(
        expect.arrayContaining([
          "session.tool.input.started",
          "session.tool.input.delta",
          "session.tool.input.ended",
        ]),
      );
      expect(stepEvents.find((event) => event.type === "session.tool.input.started")!.data).toMatchObject({
        assistantMessageID: assistantID,
        id: "call_1",
        name: "bash",
      });
      expect(stepEvents.find((event) => event.type === "session.step.ended")!.data.finish).toBe("tool-calls");

      await harness.toolExecutionStart(call);
      const calledEvents = await sse.collectUntil((event) => event.type === "session.tool.called");
      const calledEvent = calledEvents.find((event) => event.type === "session.tool.called")!;
      expect(calledEvent.type).toBe("session.tool.called");
      expect(calledEvent.data).toMatchObject({
        sessionID,
        assistantMessageID: assistantID,
        id: "call_1",
        name: "bash",
        input: { command: "echo hi" },
        executed: true,
      });

      // --- reject ---
      const pendingReject = harness.emitToolCall(call);
      const askedEvents = await sse.collectUntil((event) => event.type === "permission.asked");
      const asked = askedEvents.find((event) => event.type === "permission.asked")!;
      expect(asked.type).toBe("permission.asked");
      expect(asked.data.id).toMatch(/^per_/);
      expect(asked.data).toMatchObject({
        sessionID,
        action: "shell",
        resources: ["echo hi"],
        save: ["*"],
        metadata: { command: "echo hi" },
        source: { type: "tool", messageID: assistantID, id: "call_1" },
      });
      const requestID = asked.data.id as string;

      const sessionPermissions = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/permission`, { token });
      expect(sessionPermissions.json.data.map((item: any) => item.id)).toEqual([requestID]);
      const globalPermissions = await httpRequest(
        baseUrl,
        "GET",
        `/api/permission/request?location[directory]=${encodeURIComponent(harness.cwd)}`,
        { token },
      );
      expect(globalPermissions.json.data.map((item: any) => item.id)).toEqual([requestID]);

      const replyReject = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/permission/${requestID}/reply`, {
        token,
        body: { decision: "reject", message: "not now" },
      });
      expect(replyReject.status).toBe(204);
      const replied = await sse.next();
      expect(replied.type).toBe("permission.replied");
      expect(replied.data).toEqual({ sessionID, requestID, reply: "reject" });

      const blockResult = await pendingReject;
      expect(blockResult).toMatchObject({ block: true });
      expect(blockResult.reason).toBe("The user rejected permission with the following feedback: not now");

      // Replying twice is a 404.
      const secondReply = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/permission/${requestID}/reply`, {
        token,
        body: { decision: "once" },
      });
      expect(secondReply.status).toBe(404);

      await harness.toolExecutionEnd(call, {
        content: [{ type: "text", text: blockResult.reason }],
        isError: true,
      });
      const failedEvents = await sse.collectUntil((event) => event.type === "session.tool.failed");
      const failedEvent = failedEvents.find((event) => event.type === "session.tool.failed")!;
      expect(failedEvent.type).toBe("session.tool.failed");
      expect(failedEvent.data.error).toEqual({ type: "permission.rejected", message: "not now" });

      await harness.assistantMessage({ text: "Understood, not running it." });
      await harness.agentSettled();
      await sse.collectUntil((event) => event.type === "session.execution.succeeded");

      let transcript = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?type=assistant`, { token });
      const rejectedTool = transcript.json.data[0].content.find((part: any) => part.type === "tool");
      expect(rejectedTool).toMatchObject({
        type: "tool",
        id: "call_1",
        name: "bash",
        state: {
          status: "error",
          executed: true,
          input: { command: "echo hi" },
          error: { type: "permission.rejected", message: "not now" },
        },
      });

      // --- once ---
      const call2 = { id: "call_2", name: "bash", arguments: { command: "npm test" } };
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, { token, body: { text: "List files" } });
      await harness.deliverNextUserMessage();
      await harness.agentStart();
      await harness.assistantMessage({ toolCalls: [call2] });
      await sse.collectUntil((event) => event.type === "session.step.ended");
      await harness.toolExecutionStart(call2);
      await sse.collectUntil((event) => event.type === "shell.created");
      const pendingOnce = harness.emitToolCall(call2);
      const askedOnce = await sse.next();
      expect(askedOnce.type).toBe("permission.asked");
      const replyOnce = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/permission/${askedOnce.data.id}/reply`, {
        token,
        body: { decision: "once" },
      });
      expect(replyOnce.status).toBe(204);
      const onceResult = await pendingOnce;
      expect(onceResult).toBeUndefined();
      expect((await sse.next()).data.reply).toBe("once");

      await harness.toolExecutionUpdate(call2, { content: [{ type: "text", text: "partial output" }], details: {} });
      const progress = await sse.next();
      expect(progress.type).toBe("session.tool.progress");
      expect(progress.data).toMatchObject({ id: "call_2", metadata: { output: "partial output" }, output: "partial output" });

      await harness.toolExecutionEnd(call2, {
        content: [{ type: "text", text: "file.txt\n" }],
        details: { exitCode: 0 },
      });
      const successEvents = await sse.collectUntil((event) => event.type === "session.tool.success");
      const success = successEvents.find((event) => event.type === "session.tool.success")!;
      expect(success.type).toBe("session.tool.success");
      expect(success.data).toMatchObject({
        id: "call_2",
        executed: true,
        content: [{ type: "text", text: "file.txt\n" }],
        metadata: { exit: 0 },
      });

      // --- always ---
      const call3 = { id: "call_3", name: "bash", arguments: { command: "make build" } };
      await harness.assistantMessage({ toolCalls: [call3] });
      await sse.collectUntil((event) => event.type === "session.step.ended");
      await harness.toolExecutionStart(call3);
      await sse.collectUntil((event) => event.type === "shell.created");
      const pendingAlways = harness.emitToolCall(call3);
      const askedAlways = await sse.next();
      expect(askedAlways.type).toBe("permission.asked");
      await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/permission/${askedAlways.data.id}/reply`, {
        token,
        body: { decision: "always" },
      });
      expect(await pendingAlways).toBeUndefined();
      await sse.next(); // permission.replied
      await harness.toolExecutionEnd(call3, { content: [{ type: "text", text: "/work\n" }] });
      await sse.collectUntil((event) => event.type === "shell.exited");

      // Next bash call is allowed without asking.
      const call4 = { id: "call_4", name: "bash", arguments: { command: "whoami" } };
      await harness.assistantMessage({ toolCalls: [call4] });
      await sse.collectUntil((event) => event.type === "session.step.ended");
      await harness.toolExecutionStart(call4);
      await sse.collectUntil((event) => event.type === "shell.created");
      const directResult = await harness.emitToolCall(call4);
      expect(directResult).toBeUndefined();
      expect(harness.service.pendingPermissionRequests()).toEqual([]);
      await harness.toolExecutionEnd(call4, { content: [{ type: "text", text: "flex\n" }] });
      await sse.collectUntil((event) => event.type === "shell.exited");

      // Read-only tools never ask.
      const readCall = { id: "call_read", name: "read", arguments: { path: "README.md" } };
      await harness.assistantMessage({ toolCalls: [readCall] });
      await sse.collectUntil((event) => event.type === "session.step.ended");
      await harness.toolExecutionStart(readCall);
      await sse.next();
      expect(await harness.emitToolCall(readCall)).toBeUndefined();
      await harness.toolExecutionEnd(readCall, { content: [{ type: "text", text: "readme" }] });
      await sse.next();

      await harness.assistantMessage({ text: "All done" });
      await harness.agentSettled();
      await sse.collectUntil((event) => event.type === "session.execution.succeeded");

      transcript = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?type=assistant`, { token });
      const allTools = transcript.json.data.flatMap((message: any) => message.content.filter((part: any) => part.type === "tool"));
      expect(allTools.map((tool: any) => [tool.id, tool.state.status])).toEqual([
        ["call_1", "error"],
        ["call_2", "completed"],
        ["call_3", "completed"],
        ["call_4", "completed"],
        ["call_read", "completed"],
      ]);
      expect(allTools[1].state).toMatchObject({
        input: { command: "npm test" },
        content: [{ type: "text", text: "file.txt\n" }],
        metadata: { exit: 0 },
        executed: true,
      });
    } finally {
      sse.close();
    }

    // With no SSE subscriber connected, Pi's local behavior is not blocked by remote approval.
    const localCall = { id: "call_local", name: "bash", arguments: { command: "echo local" } };
    await harness.agentStart();
    await harness.assistantMessage({ toolCalls: [localCall] });
    await harness.toolExecutionStart(localCall);
    const localResult = await harness.emitToolCall(localCall);
    expect(localResult).toBeUndefined();
    await harness.toolExecutionEnd(localCall, { content: [{ type: "text", text: "local\n" }] });
    await harness.agentSettled();
  });

  it("exposes one honest agent, lists real commands, and runs commands via the session command route", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    const agents = await httpRequest(baseUrl, "GET", "/api/agent", { token });
    expect(agents.status).toBe(200);
    expect(agents.json.data).toHaveLength(2);
    expect(agents.json.data[0]).toMatchObject({ id: "build", name: "Build", mode: "primary", hidden: false });
    expect(agents.json.data[1]).toMatchObject({ id: "plan", name: "Plan", mode: "primary", hidden: false });

    let receivedArgs: string | undefined;
    harness.current.commands.set("greet", {
      description: "Say hello",
      handler: (args) => {
        receivedArgs = args;
      },
    });

    const commands = await httpRequest(baseUrl, "GET", "/api/command", { token });
    expect(commands.status).toBe(200);
    expect(commands.json.data.map((command: any) => command.name)).toEqual(["goal", "greet"]);
    expect(
      commands.json.data.find((command: any) => command.name === "greet"),
    ).toMatchObject({ name: "greet", description: "Say hello", source: "extension" });

    const run = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/command`, {
      token,
      body: { name: "greet", text: "world" },
    });
    expect(run.status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(receivedArgs).toBe("world");

    expect((await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/command`, { token, body: { name: "nope" } })).status).toBe(404);
    expect(
      (await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/command`, { token, body: { name: "opencode-remote" } })).status,
    ).toBe(400);

    const switchAgent = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, { token, body: { agent: "plan" } });
    expect(switchAgent.status).toBe(204);
    const badAgent = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, { token, body: { agent: "nope" } });
    expect(badAgent.status).toBe(400);
  });

  it("model switching updates Pi, emits events, and is reflected in the transcript", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const response = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/model`, {
        token,
        body: { model: { providerID: "opencode-go", id: "deepseek-v4", variant: "high" } },
      });
      expect(response.status).toBe(204);
      expect(harness.current.model?.id).toBe("deepseek-v4");
      expect(harness.current.thinkingLevel).toBe("high");

      const events = await sse.collectUntil((event) => event.type === "session.model.selected");
      expect(events[events.length - 1]!.data).toMatchObject({
        sessionID,
        model: { id: "deepseek-v4", providerID: "opencode-go" },
      });
    } finally {
      sse.close();
    }

    const unknown = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/model`, {
      token,
      body: { model: { providerID: "opencode", id: "console-model" } },
    });
    expect(unknown.status).toBe(400);
    const badVariant = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/model`, {
      token,
      body: { model: { providerID: "opencode-go", id: "kimi-k3", variant: "turbo" } },
    });
    expect(badVariant.status).toBe(400);

    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    const switched = messages.json.data.find((message: any) => message.type === "model-switched");
    expect(switched).toBeDefined();
    expect(switched.model).toEqual({ id: "deepseek-v4", providerID: "opencode-go" });
    expect(messages.json.data.some((message: any) => message.type === "agent-switched")).toBe(false);
  });

  it("returns truthful empty collections for forms and marks sessions viewed", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const forms = await httpRequest(baseUrl, "GET", "/api/form", { token });
    expect(forms.status).toBe(200);
    expect(forms.json.data).toEqual([]);
    expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token })).json.data).toEqual([]);
    const view = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/view`, { token, body: { idle: 12345 } });
    expect(view.status).toBe(204);
    const info = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}`, { token });
    expect(info.json.data.time.viewed).toBe(12345);
  });
});
