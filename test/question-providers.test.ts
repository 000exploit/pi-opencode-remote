import { afterEach, describe, expect, it } from "vitest";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";

const harnesses: FakePiHarness[] = [];

function makeHarness(): FakePiHarness {
  const harness = new FakePiHarness({ auth: ["opencode-go"], pushRetryDelayMs: 0 });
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

const SYSTEM_FIELDS = [
  {
    key: "q0",
    type: "string",
    title: "Pick one",
    description: "Which option?",
    required: true,
    custom: true,
    options: [
      { value: "a", label: "Alpha" },
      { value: "b", label: "Beta" },
    ],
  },
];

describe("question providers", () => {
  it("creates, lists, answers and cancels system-provider forms through the OpenCode form API", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    const created = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form`, {
      token,
      body: {
        id: "frm_system1",
        title: "System question",
        metadata: { kind: "question" },
        fields: SYSTEM_FIELDS,
      },
    });
    expect(created.status).toBe(200);
    expect(created.json.data).toMatchObject({
      id: "frm_system1",
      sessionID,
      title: "System question",
      metadata: { kind: "question", provider: "system" },
    });
    expect(created.json.data.fields[0]).toMatchObject({ key: "q0", type: "string", required: true, custom: true });

    const duplicate = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form`, {
      token,
      body: { id: "frm_system1", title: "Again", fields: SYSTEM_FIELDS },
    });
    expect(duplicate.status).toBe(409);

    const listed = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token });
    expect(listed.json.data.map((item: any) => item.id)).toEqual(["frm_system1"]);
    expect(listed.json.data[0].metadata.provider).toBe("system");

    const badType = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form/frm_system1/reply`, {
      token,
      body: { answer: { q0: 42 } },
    });
    expect(badType.status).toBe(400);
    expect(badType.json.name).toBe("FormInvalidAnswerError");
    const unknownField = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form/frm_system1/reply`, {
      token,
      body: { answer: { q0: "a", q9: "nope" } },
    });
    expect(unknownField.status).toBe(400);

    const replied = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form/frm_system1/reply`, {
      token,
      body: { answer: { q0: "a" } },
    });
    expect(replied.status).toBe(204);
    const detail = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form/frm_system1`, { token });
    expect(detail.json.data.state).toEqual({ status: "answered", answer: { q0: "a" } });

    const second = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form`, {
      token,
      body: { title: "Cancel me", fields: SYSTEM_FIELDS },
    });
    const formID = second.json.data.id as string;
    expect((await httpRequest(baseUrl, "DELETE", `/api/session/${sessionID}/form/${formID}`, { token })).status).toBe(204);
    const cancelled = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form/${formID}`, { token });
    expect(cancelled.json.data.state).toEqual({ status: "cancelled" });
    expect((await httpRequest(baseUrl, "DELETE", `/api/session/${sessionID}/form/${formID}`, { token })).status).toBe(409);

    const invalid = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form`, {
      token,
      body: { title: "Broken", fields: [{ key: "x", type: "question" }] },
    });
    expect(invalid.status).toBe(400);
  });

  it("lists forms from the rpiv extension provider and the system provider side by side", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    harness.current.pi.events.emit("rpiv:ask-user:prompt", {
      toolCallId: "call_provider",
      questions: [{ question: "External?", header: "Ext", options: [{ label: "Yes" }, { label: "No" }] }],
    });
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form`, {
      token,
      body: { title: "System", metadata: { kind: "question" }, fields: SYSTEM_FIELDS },
    });
    const listed = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token });
    expect(listed.json.data).toHaveLength(2);
    expect(listed.json.data.map((item: any) => item.metadata.provider).sort()).toEqual([
      "rpiv-ask-user-question",
      "system",
    ]);
  });

  it("cancels a pending ask_user_question through its provider on interrupt, then resumes parked steering", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();

    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Start", delivery: "steer" },
    });
    await harness.deliverNextUserMessage();
    await harness.agentStart();
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { id: "msg_steer_after_form", text: "After the interrupt", delivery: "steer" },
    });
    expect(harness.current.parkedSubmissions).toHaveLength(1);

    harness.current.pi.events.emit("rpiv:ask-user:prompt", {
      toolCallId: "call_waiting",
      questions: [{ question: "Waiting for you?", header: "Wait", options: [{ label: "Yes" }, { label: "No" }] }],
    });
    const form = (await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token })).json.data[0];
    expect(form.metadata).toMatchObject({ kind: "question", provider: "rpiv-ask-user-question" });

    let cancelPayload: any;
    const off = harness.current.pi.events.on("rpiv:ask-user:answer", (data: unknown) => {
      cancelPayload = data;
      const record = data as Record<string, unknown>;
      harness.current.pi.events.emit("rpiv:ask-user:answer-result", {
        ok: true,
        requestId: record.requestId,
        toolCallId: record.toolCallId,
      });
    });
    try {
      const interrupted = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/interrupt?resume=true`, {
        token,
      });
      expect(interrupted.json).toEqual({ interrupted: true });
    } finally {
      off();
    }
    expect(cancelPayload).toMatchObject({ cancel: true, toolCallId: "call_waiting" });
    expect(harness.current.abortCalled).toBe(true);
    expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token })).json.data).toEqual([]);
    const cancelled = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form/${form.id}`, { token });
    expect(cancelled.json.data.state).toEqual({ status: "cancelled" });

    await harness.assistantMessage({ text: "Partial", stopReason: "aborted", errorMessage: "Aborted" });
    await harness.agentSettled(true);
    await waitFor(async () => {
      const inbox = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/inbox`, { token });
      return harness.current.parkedSubmissions.length === 0 && inbox.json.data.length === 0 && !harness.current.isIdleFlag;
    });
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(
      messages.json.data.some(
        (message: any) => message.type === "user" && message.text === "After the interrupt",
      ),
    ).toBe(true);
  });
});
