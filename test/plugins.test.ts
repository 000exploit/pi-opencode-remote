import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

describe("plugins API", () => {
  it("returns OpenCode Plugin.Info entries for Pi builtins, local extensions and packages", async () => {
    const { harness, token, baseUrl } = await setup();
    const localDir = join(harness.cwd, "plugins", "my-extension");
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, "package.json"), JSON.stringify({ name: "my-extension", version: "1.0.0" }));
    writeFileSync(join(localDir, "index.ts"), "export default function () {}\n");

    const npmDir = join(harness.agentDir, "npm", "node_modules", "pi-example");
    mkdirSync(npmDir, { recursive: true });
    writeFileSync(join(npmDir, "package.json"), JSON.stringify({ name: "pi-example", version: "2.3.4" }));

    const scopedDir = join(harness.agentDir, "npm", "node_modules", "@scope", "pi-scoped");
    mkdirSync(scopedDir, { recursive: true });
    writeFileSync(join(scopedDir, "package.json"), JSON.stringify({ name: "@scope/pi-scoped", version: "0.9.0" }));

    harness.settings = {
      extensions: ["builtin:mcp", "-builtin:other", "!plugins/my-extension", "builtin:"],
      packages: [
        "npm:pi-example",
        "npm:@scope/pi-scoped@0.9.0",
        { source: "npm:pi-example", autoload: false },
        "./plugins/my-extension",
      ],
    };

    const response = await httpRequest(baseUrl, "GET", "/api/plugin", { token });
    expect(response.status).toBe(200);
    expect(response.json.location).toEqual({ directory: harness.cwd });
    expect(response.json.data).toEqual([
      {
        id: "mcp",
        source: { type: "builtin" },
        features: { server: true },
        state: { status: "active" },
      },
      {
        id: "pi-example",
        source: { type: "package", target: "npm:pi-example", version: "2.3.4" },
        features: { server: true },
        state: { status: "active" },
      },
      {
        id: "@scope/pi-scoped",
        source: { type: "package", target: "npm:@scope/pi-scoped@0.9.0", version: "0.9.0" },
        features: { server: true },
        state: { status: "active" },
      },
      {
        id: "my-extension",
        source: { type: "local", path: localDir },
        features: { server: true },
        state: { status: "active" },
      },
    ]);
  });

  it("derives ids for local extension files and git packages without installed manifests", async () => {
    const { harness, token, baseUrl } = await setup();
    const file = join(harness.cwd, ".pi", "extensions", "local-tools.ts");
    mkdirSync(join(harness.cwd, ".pi", "extensions"), { recursive: true });
    writeFileSync(file, "export default function () {}\n");
    harness.settings = {
      extensions: [".pi/extensions/local-tools.ts"],
      packages: ["github:example/pi-git-plugin"],
    };

    const response = await httpRequest(baseUrl, "GET", "/api/plugin", { token });
    expect(response.status).toBe(200);
    expect(response.json.data).toEqual([
      {
        id: "local-tools",
        source: { type: "local", path: file },
        features: { server: true },
        state: { status: "active" },
      },
      {
        id: "pi-git-plugin",
        source: { type: "package", target: "github:example/pi-git-plugin" },
        features: { server: true },
        state: { status: "active" },
      },
    ]);
  });

  it("is read-only: mutation and GUI routes stay undeclared and unsupported", async () => {
    const { token, baseUrl } = await setup();
    const openapiResponse = await httpRequest(baseUrl, "GET", "/openapi.json", { token });
    expect(openapiResponse.status).toBe(200);
    const doc = openapiResponse.json;
    expect(doc.paths["/api/plugin"].post).toBeUndefined();
    expect(doc.paths["/api/plugin/gui"]).toBeUndefined();
    expect(doc.paths["/api/plugin/check"]).toBeUndefined();
    expect(doc.paths["/api/plugin/update"]).toBeUndefined();
    expect(doc.paths["/api/plugin"].get.responses["200"].content["application/json"].schema).toEqual({
      $ref: "#/components/schemas/LocatedPluginList",
    });
    expect(doc.components.schemas.PluginInfo.required).toEqual(["source", "features", "state"]);
    expect(doc.components.schemas.PluginInfo.additionalProperties).toBe(false);
    expect(doc.components.schemas.PluginSource.anyOf.map((entry: any) => entry.properties.type.enum)).toEqual([
      ["builtin"],
      ["package"],
      ["local"],
      ["sdk"],
    ]);

    expect((await httpRequest(baseUrl, "POST", "/api/plugin/check", { token, body: {} })).status).toBe(404);
    expect((await httpRequest(baseUrl, "POST", "/api/plugin/update", { token, body: { targets: [] } })).status).toBe(404);
    expect((await httpRequest(baseUrl, "GET", "/api/plugin/gui?id=x", { token })).status).toBe(404);
  });
});
