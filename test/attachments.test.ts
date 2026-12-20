import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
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

async function upload(baseUrl: string, token: string, targetPath: string, data: Buffer): Promise<Response> {
  return fetch(`${baseUrl}/api/experimental/fs/write?path=${encodeURIComponent(targetPath)}`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}`,
      "Content-Type": "application/octet-stream",
      Connection: "close",
    },
    body: data,
  });
}

describe("attachments and streamed uploads", () => {
  it("declares the exact upload contract OpenCode Mobile feature-detects", async () => {
    const { harness, token, baseUrl } = await setup();
    const info = await httpRequest(baseUrl, "GET", "/api/info", { token });
    expect(info.json.paths.tmp).toBe(join(harness.root, "tmp"));

    const doc = (await httpRequest(baseUrl, "GET", "/openapi.json", { token })).json;
    const post = doc.paths["/api/experimental/fs/write"].post;
    expect(post.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "path", in: "query", required: true })]),
    );
    expect(post.requestBody.content["application/octet-stream"]).toBeDefined();
    const schema = post.responses["200"].content["application/json"].schema;
    expect(schema.properties.data.properties.path).toBeDefined();
  });

  it("stores uploads only inside <tmp>/uploads and returns the stored path", async () => {
    const { harness, token, baseUrl } = await setup();
    const uploadsRoot = join(harness.root, "tmp", "uploads");
    const target = join(uploadsRoot, "11111111-2222-3333-4444-555555555555", "photo.heic");
    const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 255, 0, 42]);

    const response = await upload(baseUrl, token, target, bytes);
    expect(response.status).toBe(200);
    const json = (await response.json()) as { data: { path: string } };
    expect(json.data.path).toBe(target);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target).equals(bytes)).toBe(true);

    // Escapes and missing paths are rejected.
    expect((await upload(baseUrl, token, join(harness.root, "outside.bin"), Buffer.from("x"))).status).toBe(403);
    expect((await upload(baseUrl, token, join(uploadsRoot, "..", "outside.bin"), Buffer.from("x"))).status).toBe(403);
    expect((await upload(baseUrl, token, "relative/path.bin", Buffer.from("x"))).status).toBe(400);
    const missing = await fetch(`${baseUrl}/api/experimental/fs/write`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`opencode:${token}`).toString("base64")}`,
        "Content-Type": "application/octet-stream",
        Connection: "close",
      },
      body: Buffer.from("x"),
    });
    expect(missing.status).toBe(400);
    // A symlink inside uploads pointing outside must not allow writes outside.
    symlinkSync(harness.root, join(uploadsRoot, "evil"));
    expect((await upload(baseUrl, token, join(uploadsRoot, "evil", "evil.bin"), Buffer.from("x"))).status).toBe(403);
  });

  it("accepts prompt metadata.attachments, keeps them in the inbox/SSE/transcript, and validates paths", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const uploadsRoot = join(harness.root, "tmp", "uploads");
    const target = join(uploadsRoot, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "archive.heic");
    const uploaded = await upload(baseUrl, token, target, Buffer.from([0, 1, 2, 250, 0, 7]));
    expect(uploaded.status).toBe(200);

    const metadata = { attachments: [{ name: "archive.heic", mime: "image/heic", path: target }] };
    const text = `Посмотри файл\nAttached file: \`${target}\``;

    // A metadata attachment that was not uploaded through the server is rejected.
    const bad = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text, metadata: { attachments: [{ name: "x", mime: "image/heic", path: join(harness.root, "nope.heic") }] } },
    });
    expect(bad.status).toBe(400);

    const sse = await SseClient.open(`${baseUrl}/api/event`, token);
    try {
      await sse.next();
      const prompt = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
        token,
        body: { id: "msg_upload_1", text, metadata, delivery: "steer" },
      });
      expect(prompt.status).toBe(200);
      expect(prompt.json.data.payload.metadata).toEqual(metadata);
      // The prompt handed to Pi ends with the attachment line at the very end.
      expect(harness.submittedPrompts[0]!.content).toBe(text);

      const enqueued = await sse.next();
      expect(enqueued.type).toBe("session.inbox.enqueued");
      expect(enqueued.data.item.payload.metadata).toEqual(metadata);

      await harness.deliverNextUserMessage();
      const delivered = await sse.next();
      expect(delivered.type).toBe("session.inbox.delivered");

      await harness.agentStart();
      await harness.assistantMessage({ text: "Вижу файл" });
      await harness.agentSettled();
    } finally {
      sse.close();
    }

    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    const user = messages.json.data.find((message: any) => message.type === "user");
    expect(user.id).toBe("msg_upload_1");
    // The client gets the clean user text; the attachment path line stays at the end of Pi's message.
    expect(user.text).toBe("Посмотри файл");
    expect(user.metadata).toEqual(metadata);

    // Metadata survives a stop/start cycle (persisted by message ID).
    await harness.runCommand("stop");
    await harness.runCommand("local 0");
    const newBase = harness.service.runningInfo()!.bindUrl;
    const reloaded = await httpRequest(newBase, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    const reloadedUser = reloaded.json.data.find((message: any) => message.type === "user");
    expect(reloadedUser.id).toBe("msg_upload_1");
    expect(reloadedUser.text).toBe("Посмотри файл");
    expect(reloadedUser.metadata).toEqual(metadata);
  });

  it("appends attachment path lines at the end of Pi's message for metadata attachments too", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const target = join(harness.root, "tmp", "uploads", "11111111-1111-1111-1111-111111111111", "notes.txt");
    expect((await upload(baseUrl, token, target, Buffer.from("hello"))).status).toBe(200);
    const metadata = { attachments: [{ name: "notes.txt", mime: "text/plain", path: target }] };
    const response = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: { text: "Read it", metadata },
    });
    expect(response.status).toBe(200);
    expect(harness.submittedPrompts[0]!.content).toBe(`Read it\nAttached file: \`${target}\``);
    await harness.deliverNextUserMessage();
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    expect(messages.json.data[0].text).toBe("Read it");
    expect(messages.json.data[0].metadata).toEqual(metadata);
  });

  it("still accepts inline image data URLs (JPEG) in the prompt files[] array", async () => {
    const { harness, token, baseUrl } = await setup();
    const sessionID = harness.service.openCodeSessionId();
    const jpeg = Buffer.from("fake-jpeg-data").toString("base64");
    const response = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/prompt`, {
      token,
      body: {
        text: "Что на фото?",
        files: [{ uri: `data:image/jpeg;base64,${jpeg}`, name: "photo.jpg" }],
      },
    });
    expect(response.status).toBe(200);

    // Pi receives the text (with the attachment path at the very end), then the image block.
    const content = harness.submittedPrompts[0]!.content as Record<string, unknown>[];
    expect(Array.isArray(content)).toBe(true);
    const textBlock = content[0] as { type: string; text: string };
    expect(textBlock.type).toBe("text");
    expect(textBlock.text).toMatch(/^Что на фото\?\nAttached file: `.*uploads\/.*\/photo\.jpg`$/);
    const savedPath = /Attached file: `([^`]+)`/.exec(textBlock.text)![1]!;
    expect(existsSync(savedPath)).toBe(true);
    expect(readFileSync(savedPath).toString("base64")).toBe(jpeg);
    expect(content[1]).toMatchObject({ type: "image", data: jpeg, mimeType: "image/jpeg" });

    await harness.deliverNextUserMessage();
    const messages = await httpRequest(baseUrl, "GET", `/api/session/${sessionID}/message?order=asc`, { token });
    const user = messages.json.data[0];
    // On the client the original text and the image attachment remain visible.
    expect(user.text).toBe("Что на фото?");
    expect(user.files).toEqual([{ uri: `data:image/jpeg;base64,${jpeg}`, name: "photo.jpg", mime: "image/jpeg" }]);
  });
});
