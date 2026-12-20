import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";

const harnesses: FakePiHarness[] = [];

function makeHarness(auth: string[]): FakePiHarness {
  const harness = new FakePiHarness({ auth });
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
});

describe("provider gate", () => {
  it("refuses to start without an OpenCode provider credential and leaves no listener", async () => {
    const harness = makeHarness([]);
    await harness.start();
    await harness.runCommand("local 0");
    expect(harness.service.isRunning()).toBe(false);
    const errors = harness.notifications.filter((entry) => entry.level === "error").map((entry) => entry.message);
    expect(errors.join("\n")).toMatch(/\/login opencode/);
    expect(errors.join("\n")).toMatch(/OPENCODE_API_KEY|\/login opencode-go/);

    await expect(harness.service.start({ mode: "local", port: 0 })).rejects.toMatchObject({ status: 403 });
    expect(harness.service.isRunning()).toBe(false);
  });

  it("advertises only opencode-go models when only opencode-go is configured", async () => {
    const harness = makeHarness(["opencode-go"]);
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const providers = await httpRequest(baseUrl, "GET", "/api/provider", { token });
    expect(providers.status).toBe(200);
    expect(providers.json.data.map((provider: any) => provider.id)).toEqual(["opencode-go"]);
    expect(providers.json.location.directory).toBe(harness.cwd);

    const models = await httpRequest(baseUrl, "GET", "/api/model", { token });
    expect(models.status).toBe(200);
    expect(models.json.data.map((model: any) => `${model.providerID}/${model.id}`)).toEqual([
      "opencode-go/kimi-k3",
      "opencode-go/deepseek-v4",
    ]);
    const kimi = models.json.data[0];
    expect(kimi.name).toBe("Kimi K3");
    expect(kimi.capabilities.input).toEqual(["text", "image"]);
    expect(kimi.limit).toEqual({ context: 200_000, output: 16_384 });
    expect(kimi.variants.length).toBeGreaterThan(0);
    expect(kimi.cost[0].input).toBe(1);

    const defaultModel = await httpRequest(baseUrl, "GET", "/api/model/default", { token });
    expect(defaultModel.status).toBe(200);
    expect(defaultModel.json.data.id).toBe("kimi-k3");
    expect(defaultModel.json.data.providerID).toBe("opencode-go");
  });

  it("advertises only opencode models when only opencode is configured", async () => {
    const harness = makeHarness(["opencode"]);
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const providers = await httpRequest(baseUrl, "GET", "/api/provider", { token });
    expect(providers.json.data.map((provider: any) => provider.id)).toEqual(["opencode"]);
    const models = await httpRequest(baseUrl, "GET", "/api/model", { token });
    expect(models.json.data.map((model: any) => `${model.providerID}/${model.id}`)).toEqual(["opencode/console-model"]);
  });

  it("advertises both providers when both are configured", async () => {
    const harness = makeHarness(["opencode", "opencode-go"]);
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const providers = await httpRequest(baseUrl, "GET", "/api/provider", { token });
    expect(providers.json.data.map((provider: any) => provider.id).sort()).toEqual(["opencode", "opencode-go"]);
    const models = await httpRequest(baseUrl, "GET", "/api/model", { token });
    expect(models.json.data.map((model: any) => `${model.providerID}/${model.id}`).sort()).toEqual([
      "opencode-go/deepseek-v4",
      "opencode-go/kimi-k3",
      "opencode/console-model",
    ]);
  });

  it("never exposes provider credentials in catalog, info, status, notifications, or QR", async () => {
    const harness = makeHarness(["opencode", "opencode-go"]);
    await harness.startRemote("lan", 0);
    const { token, baseUrl } = await pairHarness(harness);
    const responses = await Promise.all([
      httpRequest(baseUrl, "GET", "/api/provider", { token }),
      httpRequest(baseUrl, "GET", "/api/model", { token }),
      httpRequest(baseUrl, "GET", "/api/model/default", { token }),
      httpRequest(baseUrl, "GET", "/api/info", { token }),
      httpRequest(baseUrl, "GET", "/api/agent", { token }),
      httpRequest(baseUrl, "GET", "/openapi.json", { token }),
    ]);
    for (const response of responses) {
      expect(response.text).not.toContain("sk-test-secret");
      expect(response.text).not.toContain("apiKey");
    }
    const created = harness.service.createPairing();
    expect(JSON.stringify(created.payload)).not.toContain("sk-test-secret");
    expect(harness.notifications.map((entry) => entry.message).join("\n")).not.toContain("sk-test-secret");
    expect(harness.service.statusReport()).not.toContain("sk-test-secret");
  });

  it("advertises every model available in Pi by default and switches between providers", async () => {
    const harness = makeHarness(["opencode-go"]);
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);
    const sessionID = harness.service.openCodeSessionId();

    const before = await httpRequest(baseUrl, "GET", "/api/model", { token });
    expect(before.json.data.map((model: any) => `${model.providerID}/${model.id}`).sort()).toEqual([
      "opencode-go/deepseek-v4",
      "opencode-go/kimi-k3",
    ]);
    expect(harness.service.statusReport()).toContain("Models: all available Pi models");

    // Once Pi has another provider configured, its models appear without any extra command.
    harness.auth.add("openai-codex");
    const after = await httpRequest(baseUrl, "GET", "/api/model", { token });
    const ids = after.json.data.map((model: any) => `${model.providerID}/${model.id}`);
    expect(ids).toContain("openai-codex/gpt-x");
    expect(ids).toContain("opencode-go/kimi-k3");
    const providers = await httpRequest(baseUrl, "GET", "/api/provider", { token });
    expect(providers.json.data.map((provider: any) => provider.id).sort()).toEqual(["openai-codex", "opencode-go"]);

    const switched = await httpRequest(baseUrl, "POST", `/api/session/${sessionID}/model`, {
      token,
      body: { model: { providerID: "openai-codex", id: "gpt-x" } },
    });
    expect(switched.status).toBe(204);
    expect(harness.current.model?.id).toBe("gpt-x");
  });

  it("exposes Connections (integration/credential) and connects/disconnects key providers via Pi auth.json", async () => {
    const harness = makeHarness(["opencode-go"]);
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const integrations = await httpRequest(baseUrl, "GET", "/api/integration", { token });
    expect(integrations.status).toBe(200);
    expect(integrations.json.location.directory).toBe(harness.cwd);
    expect(integrations.json.data).toEqual([
      {
        id: "opencode-go",
        name: "OpenCode Go",
        methods: [{ type: "key", label: "API key" }],
        connections: [{ type: "credential", id: "cred_opencode-go", label: "test", method: "key" }],
      },
    ]);
    expect(integrations.text).not.toContain("sk-test-secret");

    const one = await httpRequest(baseUrl, "GET", "/api/integration/opencode-go", { token });
    expect(one.status).toBe(200);
    expect(one.json.data.id).toBe("opencode-go");
    expect((await httpRequest(baseUrl, "GET", "/api/integration/nope", { token })).status).toBe(404);

    const credentials = await httpRequest(baseUrl, "GET", "/api/credential", { token });
    expect(credentials.status).toBe(200);
    expect(credentials.json.data).toEqual([
      {
        id: "cred_opencode-go",
        integrationID: "opencode-go",
        label: "test",
        active: true,
        value: { type: "external", methodID: "pi", metadata: { providerID: "opencode-go", credentialType: "none" } },
      },
    ]);
    expect(credentials.text).not.toContain("sk-test-secret");

    const provider = await httpRequest(baseUrl, "GET", "/api/provider/opencode-go", { token });
    expect(provider.status).toBe(200);
    expect(provider.json.data.id).toBe("opencode-go");
    expect((await httpRequest(baseUrl, "GET", "/api/provider/opencode", { token })).status).toBe(404);

    // Connect a new key-based provider from the client; the key is written to Pi auth.json.
    expect(
      (await httpRequest(baseUrl, "POST", "/api/integration/deepseek/connect/key", { token, body: {} })).status,
    ).toBe(400);
    expect(
      (await httpRequest(baseUrl, "POST", "/api/integration/nope/connect/key", { token, body: { key: "k" } })).status,
    ).toBe(404);
    expect(
      (await httpRequest(baseUrl, "POST", "/api/integration/opencode-go/connect/oauth", { token, body: {} })).status,
    ).toBe(501);

    const connect = await httpRequest(baseUrl, "POST", "/api/integration/deepseek/connect/key", {
      token,
      body: { key: "sk-deepseek-secret" },
    });
    expect(connect.status).toBe(204);
    const stored = JSON.parse(readFileSync(join(harness.agentDir, "auth.json"), "utf8"));
    expect(stored.deepseek).toEqual({ type: "api_key", key: "sk-deepseek-secret" });

    const modelsAfter = await httpRequest(baseUrl, "GET", "/api/model", { token });
    expect(modelsAfter.json.data.map((model: any) => `${model.providerID}/${model.id}`)).toContain("deepseek/deepseek-chat");
    expect(modelsAfter.text).not.toContain("sk-deepseek-secret");
    const integrationsAfter = await httpRequest(baseUrl, "GET", "/api/integration", { token });
    expect(integrationsAfter.json.data.map((item: any) => item.id).sort()).toEqual(["deepseek", "opencode-go"]);
    expect(integrationsAfter.text).not.toContain("sk-deepseek-secret");
    const credentialsAfter = await httpRequest(baseUrl, "GET", "/api/credential", { token });
    const deepseekCredential = credentialsAfter.json.data.find((item: any) => item.integrationID === "deepseek");
    expect(deepseekCredential).toMatchObject({
      id: "cred_deepseek",
      value: { type: "external", metadata: { providerID: "deepseek", credentialType: "key" } },
    });
    expect(credentialsAfter.text).not.toContain("sk-deepseek-secret");

    // Sign out removes the credential from Pi's auth.json and the model disappears.
    const remove = await httpRequest(baseUrl, "DELETE", "/api/credential/cred_deepseek", { token });
    expect(remove.status).toBe(204);
    expect(JSON.parse(readFileSync(join(harness.agentDir, "auth.json"), "utf8")).deepseek).toBeUndefined();
    const modelsFinal = await httpRequest(baseUrl, "GET", "/api/model", { token });
    expect(modelsFinal.json.data.map((model: any) => model.providerID)).not.toContain("deepseek");
    expect((await httpRequest(baseUrl, "DELETE", "/api/credential/cred_deepseek", { token })).status).toBe(404);
  });

  it("default model reflects the current Pi model when it is selectable", async () => {
    const harness = makeHarness(["opencode-go"]);
    harness.current.model = harness.models.find((model) => model.id === "deepseek-v4");
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);
    const response = await httpRequest(baseUrl, "GET", "/api/model/default", { token });
    expect(response.json.data.id).toBe("deepseek-v4");
    expect(response.json.data.variants).toEqual([]);
  });
});
