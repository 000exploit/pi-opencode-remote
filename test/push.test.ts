import { afterEach, describe, expect, it } from "vitest";
import { createDecipheriv, createECDH, hkdfSync } from "node:crypto";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";
import { SseClient } from "./helpers/sse.ts";

const PUSH_CONTEXT = "OpenCode mobile notifications v2";
const DEVICE_ID = "11111111-1111-4111-8111-111111111111";
const CALLBACK_URL = "https://relay.example/v2/notify/tokenABC";

type PushCall = { url: string; body: Record<string, unknown> };

const harnesses: FakePiHarness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
});

function makeHarness(pushCalls: PushCall[] = []): FakePiHarness {
  const pushFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    pushCalls.push({
      url: String(input),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const harness = new FakePiHarness({ auth: ["opencode-go"], pushFetch, pushRetryDelayMs: 0 });
  harnesses.push(harness);
  return harness;
}

async function setup(calls: PushCall[] = []) {
  const harness = makeHarness(calls);
  await harness.startRemote("local", 0);
  const paired = await pairHarness(harness);
  return { harness, ...paired };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function openBox(phone: ReturnType<typeof createECDH>, serverPublicKey: string, box: string): any {
  const shared = phone.computeSecret(Buffer.from(serverPublicKey, "base64"));
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(DEVICE_ID, "utf8"), PUSH_CONTEXT, 32));
  const combined = Buffer.from(box, "base64");
  const nonce = combined.subarray(0, 12);
  const tag = combined.subarray(combined.length - 16);
  const ciphertext = combined.subarray(12, combined.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(`${PUSH_CONTEXT}:${DEVICE_ID}`));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(plaintext);
}

async function registerDevice(
  baseUrl: string,
  token: string,
  options: { level?: "all" | "attention" | "none" } = {},
): Promise<{ phone: ReturnType<typeof createECDH>; serverKey: string }> {
  const phone = createECDH("prime256v1");
  phone.generateKeys();
  const response = await httpRequest(baseUrl, "PUT", `/api/experimental/push/device/${DEVICE_ID}`, {
    token,
    body: {
      callbackURL: CALLBACK_URL,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      publicKey: phone.getPublicKey("base64"),
      platform: "ios",
      name: "Test Phone",
      ...(options.level ? { settings: { default: options.level } } : {}),
    },
  });
  expect(response.status).toBe(200);
  return { phone, serverKey: response.json.data.publicKey as string };
}

describe("push notifications", () => {
  it("registers a phone, sends an encrypted finished-turn push, and clears it on the next prompt", async () => {
    const calls: PushCall[] = [];
    const { harness, token, baseUrl } = await setup(calls);
    const { phone, serverKey } = await registerDevice(baseUrl, token);

    const info = await httpRequest(baseUrl, "GET", "/api/experimental/push", { token });
    expect(info.status).toBe(200);
    expect(info.json.data.devices).toHaveLength(1);
    expect(info.json.data.devices[0]).toMatchObject({
      id: DEVICE_ID,
      name: "Test Phone",
      platform: "ios",
      settings: { default: "all" },
      paused: false,
    });
    expect(info.text).not.toContain("callbackURL");
    expect(info.text).not.toContain(serverKey);
    expect(info.text).not.toContain("secret");

    const sessionID = harness.service.openCodeSessionId();
    const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Do the thing", delivery: "steer" },
    });
    expect(prompt.status).toBe(200);
    await harness.deliverNextUserMessage();
    await harness.agentStart();
    await harness.assistantMessage({ text: "All done, nicely." });
    await harness.agentSettled();

    await waitFor(() => calls.length >= 1);
    expect(calls[0]!.url).toBe(CALLBACK_URL);
    const message = openBox(phone, serverKey, String(calls[0]!.body.box));
    expect(message).toMatchObject({
      v: 1,
      type: "turn",
      id: sessionID,
      sessionID,
      directory: harness.cwd,
      title: "Do the thing",
      body: "Finished",
      data: { outcome: "succeeded", text: "All done, nicely." },
    });
    expect(message.attention).toBeUndefined();

    const next = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Next", delivery: "queue" },
    });
    expect(next.status).toBe(200);
    await waitFor(() => calls.length >= 2);
    expect(calls[1]!.body.silent).toBe(true);
    expect(openBox(phone, serverKey, String(calls[1]!.body.box))).toMatchObject({
      v: 1,
      type: "clear",
      ids: [sessionID],
    });
  });

  it("pushes permission requests without an SSE subscriber and clears them on reply", async () => {
    const calls: PushCall[] = [];
    const { harness, token, baseUrl } = await setup(calls);
    const { phone, serverKey } = await registerDevice(baseUrl, token);
    const sessionID = harness.service.openCodeSessionId();
    const toPlan = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/agent`, { token, body: { agent: "plan" } });
    expect(toPlan.status).toBe(204);
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Run a command", delivery: "steer" },
    });
    await harness.deliverNextUserMessage();
    await harness.agentStart();

    const pending = harness.emitToolCall({ id: "call_perm", name: "bash", arguments: { command: "echo hi" } });
    await waitFor(() => calls.length >= 1);
    const message = openBox(phone, serverKey, String(calls[0]!.body.box));
    expect(message).toMatchObject({
      v: 1,
      type: "permission",
      attention: true,
      body: "Needs permission: shell",
      data: {
        replySessionID: sessionID,
        action: "shell",
        resources: ["echo hi"],
        source: { type: "tool", id: "call_perm" },
      },
    });
    expect(message.data.decisions).toEqual(["once", "always", "reject"]);

    const reply = await httpRequest(
      baseUrl,
      "POST",
      `/api/session/${sessionID}/permission/${message.data.requestID}/reply`,
      { token, body: { decision: "once" } },
    );
    expect(reply.status).toBe(204);
    await pending;
    await waitFor(() => calls.length >= 2);
    expect(calls[1]!.body.silent).toBe(true);
    expect(openBox(phone, serverKey, String(calls[1]!.body.box))).toMatchObject({
      type: "clear",
      ids: [message.data.requestID],
    });
  });

  it("respects the attention-only level for turn notifications", async () => {
    const calls: PushCall[] = [];
    const { harness, token, baseUrl } = await setup(calls);
    await registerDevice(baseUrl, token, { level: "attention" });
    const sessionID = harness.service.openCodeSessionId();
    await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Quiet turn", delivery: "steer" },
    });
    await harness.deliverNextUserMessage();
    await harness.agentStart();
    await harness.assistantMessage({ text: "Done" });
    await harness.agentSettled();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toHaveLength(0);
  });

  it("manages devices, bells and settings", async () => {
    const calls: PushCall[] = [];
    const { token, baseUrl } = await setup(calls);
    const phone = createECDH("prime256v1");
    phone.generateKeys();

    const bad = await httpRequest(baseUrl, "PUT", `/api/experimental/push/device/${DEVICE_ID}`, {
      token,
      body: {
        callbackURL: "http://insecure.example/notify",
        expiresAt: Date.now() + 1000,
        publicKey: phone.getPublicKey("base64"),
        platform: "ios",
        name: "Phone",
      },
    });
    expect(bad.status).toBe(400);

    const registered = await registerDevice(baseUrl, token);
    expect(registered.serverKey.length).toBeGreaterThan(0);

    const patched = await httpRequest(baseUrl, "PATCH", `/api/experimental/push/device/${DEVICE_ID}`, {
      token,
      body: { paused: true, settings: { default: "attention" } },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.data).toMatchObject({ paused: true, settings: { default: "attention" } });

    const bell = await httpRequest(baseUrl, "PUT", `/api/experimental/push/session/ses_demo`, {
      token,
      body: { level: "all", until: Date.now() + 60_000 },
    });
    expect(bell.status).toBe(200);
    expect(bell.json.data.level).toBe("all");
    expect(
      (await httpRequest(baseUrl, "PUT", `/api/experimental/push/device/${DEVICE_ID}/session/ses_demo`, {
        token,
        body: { level: "none" },
      })).status,
    ).toBe(200);
    expect(
      (await httpRequest(baseUrl, "DELETE", `/api/experimental/push/device/${DEVICE_ID}/session/ses_demo`, { token }))
        .status,
    ).toBe(204);
    expect((await httpRequest(baseUrl, "DELETE", "/api/experimental/push/session/ses_demo", { token })).status).toBe(204);

    const settings = await httpRequest(baseUrl, "PUT", "/api/experimental/push/settings", {
      token,
      body: { paused: true, until: Date.now() + 60_000 },
    });
    expect(settings.status).toBe(200);
    expect(settings.json.data.paused).toBe(true);

    expect((await httpRequest(baseUrl, "DELETE", `/api/experimental/push/device/${DEVICE_ID}`, { token })).status).toBe(204);
    const info = await httpRequest(baseUrl, "GET", "/api/experimental/push", { token });
    expect(info.json.data.devices).toEqual([]);

    expect((await httpRequest(baseUrl, "PATCH", "/api/experimental/push/device/missing", { token, body: {} })).status).toBe(404);
  });
});

describe("ask_user_question bridge", () => {
  it("exposes prompt events as OpenCode forms, pushes them, and answers through rpiv:ask-user:answer", async () => {
    const calls: PushCall[] = [];
    const { harness, token, baseUrl } = await setup(calls);
    const { phone, serverKey } = await registerDevice(baseUrl, token, { level: "attention" });
    const sessionID = harness.service.openCodeSessionId();
    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      harness.current.pi.events.emit("rpiv:ask-user:prompt", {
        toolCallId: "call_q1",
        questions: [
          {
            question: "Which database should the cache use?",
            header: "Database",
            multiSelect: false,
            options: [
              { label: "Postgres", description: "Best for production", hasPreview: false },
              { label: "SQLite", description: "Small and local", hasPreview: false },
            ],
          },
        ],
      });

      const created = await sse.next();
      expect(created.type).toBe("form.created");
      const form = created.data.form;
      expect(form).toMatchObject({
        sessionID,
        title: "New session",
        metadata: { kind: "question", tool: { id: "call_q1" } },
      });
      expect(form.fields[0]).toMatchObject({
        key: "q0",
        type: "string",
        title: "Database",
        description: "Which database should the cache use?",
        custom: true,
      });

      const listed = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token });
      expect(listed.status).toBe(200);
      expect(listed.json.data.map((item: any) => item.id)).toEqual([form.id]);
      const located = await httpRequest(baseUrl, "GET", "/api/form", { token });
      expect(located.json.data.map((item: any) => item.id)).toEqual([form.id]);
      const detail = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form/${form.id}`, { token });
      expect(detail.json.data.state).toEqual({ status: "pending" });

      await waitFor(() => calls.length >= 1);
      const push = openBox(phone, serverKey, String(calls[0]!.body.box));
      expect(push).toMatchObject({
        v: 1,
        type: "form",
        attention: true,
        id: form.id,
        body: "Which database should the cache use?",
        data: {
          formID: form.id,
          replySessionID: sessionID,
          kind: "question",
          fieldCount: 1,
          inlineReply: true,
          fields: [{ key: "q0", type: "string", title: "Database", custom: true }],
        },
      });
      expect(push.data.fields[0].options.map((option: any) => option.label)).toEqual(["Postgres", "SQLite"]);

      let answerPayload: any;
      const off = harness.current.pi.events.on("rpiv:ask-user:answer", (data: unknown) => {
        answerPayload = data;
        const record = data as Record<string, unknown>;
        harness.current.pi.events.emit("rpiv:ask-user:answer-result", {
          ok: true,
          requestId: record.requestId,
          toolCallId: record.toolCallId,
        });
      });
      try {
        const reply = await httpRequest(
          baseUrl,
          "POST",
          `/api/session/${sessionID}/form/${form.id}/reply`,
          { token, body: { answer: { q0: "SQLite" } } },
        );
        expect(reply.status).toBe(204);
      } finally {
        off();
      }
      expect(answerPayload).toMatchObject({
        toolCallId: "call_q1",
        answers: [{ questionIndex: 0, optionIndexes: [1] }],
      });
      const repliedEvent = await sse.next();
      expect(repliedEvent.type).toBe("form.replied");
      expect(repliedEvent.data).toMatchObject({ id: form.id, sessionID, answer: { q0: "SQLite" } });
      expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token })).json.data).toEqual([]);
      const settled = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form/${form.id}`, { token });
      expect(settled.json.data.state).toEqual({ status: "answered", answer: { q0: "SQLite" } });
      expect(
        (
          await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form/${form.id}/reply`, {
            token,
            body: { answer: { q0: "SQLite" } },
          })
        ).status,
      ).toBe(409);

      await waitFor(() => calls.length >= 2);
      expect(calls[1]!.body.silent).toBe(true);
      expect(openBox(phone, serverKey, String(calls[1]!.body.box))).toMatchObject({ type: "clear", ids: [form.id] });
    } finally {
      sse.close();
    }
  });

  it("maps multi-question and multiselect answers and cancels through the inbound event", async () => {
    const calls: PushCall[] = [];
    const { harness, token, baseUrl } = await setup(calls);
    const { phone, serverKey } = await registerDevice(baseUrl, token, { level: "attention" });
    const sessionID = harness.service.openCodeSessionId();

    harness.current.pi.events.emit("rpiv:ask-user:prompt", {
      toolCallId: "call_q2",
      questions: [
        { question: "Pick one", header: "One", options: [{ label: "A" }, { label: "B" }] },
        { question: "Pick many", header: "Many", multiSelect: true, options: [{ label: "X" }, { label: "Y" }] },
      ],
    });
    const listed = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token });
    const form = listed.json.data[0];
    expect(form.fields).toHaveLength(2);
    await waitFor(() => calls.length >= 1);
    const push = openBox(phone, serverKey, String(calls[0]!.body.box));
    expect(push.data.fieldCount).toBe(2);
    expect(push.data.inlineReply).toBeUndefined();

    let answerPayload: any;
    const responses: ((data: unknown) => void)[] = [];
    const off = harness.current.pi.events.on("rpiv:ask-user:answer", (data: unknown) => {
      answerPayload = data;
      for (const handler of responses) handler(data);
    });
    try {
      const reply = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form/${form.id}/reply`, {
        token,
        body: { answer: { q0: "B", q1: ["X", "typed"] } },
      });
      expect(reply.status).toBe(204);
    } finally {
      off();
    }
    expect(answerPayload.answers).toEqual([
      { questionIndex: 0, optionIndexes: [1] },
      { questionIndex: 1, optionIndexes: [0], text: "typed" },
    ]);

    harness.current.pi.events.emit("rpiv:ask-user:prompt", {
      toolCallId: "call_q3",
      questions: [{ question: "Cancel me?", header: "Cancel", options: [{ label: "Yes" }, { label: "No" }] }],
    });
    const second = (await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token })).json.data[0];
    let cancelPayload: any;
    const offCancel = harness.current.pi.events.on("rpiv:ask-user:answer", (data: unknown) => {
      cancelPayload = data;
      harness.current.pi.events.emit("rpiv:ask-user:answer-result", { ok: true, toolCallId: "call_q3" });
    });
    try {
      const cancelled = await httpRequest(
        baseUrl,
        "DELETE",
        `/api/session/${sessionID}/form/${second.id}?message=not%20now`,
        { token },
      );
      expect(cancelled.status).toBe(204);
    } finally {
      offCancel();
    }
    expect(cancelPayload).toMatchObject({ cancel: true, globalNote: "not now", toolCallId: "call_q3" });
    expect(
      (await httpRequest(baseUrl, "DELETE", `/api/session/${sessionID}/form/${second.id}`, { token })).status,
    ).toBe(409);
  });

  it("rejects invalid answers and clears the form when the questionnaire closes locally", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    harness.current.pi.events.emit("rpiv:ask-user:prompt", {
      toolCallId: "call_q4",
      questions: [{ question: "Pick", header: "Pick", options: [{ label: "A" }, { label: "B" }] }],
    });
    const form = (await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token })).json.data[0];

    const off = harness.current.pi.events.on("rpiv:ask-user:answer", (data: unknown) => {
      harness.current.pi.events.emit("rpiv:ask-user:answer-result", {
        ok: false,
        code: "invalid_answer",
        reason: "nope",
        toolCallId: (data as any).toolCallId,
      });
    });
    try {
      const invalid = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/form/${form.id}/reply`, {
        token,
        body: { answer: { q0: "A" } },
      });
      expect(invalid.status).toBe(400);
      expect(invalid.json.name).toBe("FormInvalidAnswerError");
    } finally {
      off();
    }
    expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token })).json.data).toHaveLength(1);

    harness.current.pi.events.emit("rpiv:ask-user:blocked", { active: false, toolCallId: "call_q4" });
    expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form`, { token })).json.data).toEqual([]);
    expect((await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/form/${form.id}`, { token })).json.data.state)
      .toEqual({ status: "cancelled" });
  });
});
