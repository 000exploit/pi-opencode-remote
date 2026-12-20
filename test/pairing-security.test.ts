import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";
import { PairingService } from "../src/auth.ts";
import { AuthStore, TOKEN_TTL_MS } from "../src/store.ts";
import { buildQrPayload, discoverLanOrigins, isLoopbackOrigin } from "../src/qr.ts";

const harnesses: FakePiHarness[] = [];

function makeHarness(auth: string[] = ["opencode-go"]): FakePiHarness {
  const harness = new FakePiHarness({ auth });
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop()!;
    await harness.dispose();
  }
});

describe("pairing and security", () => {
  it("POST /api/pair returns a 22-character base64url code with expires_in 300", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    const response = await httpRequest(baseUrl, "POST", "/api/pair", { token });
    expect(response.status).toBe(200);
    expect(response.json.expires_in).toBe(300);
    expect(response.json.code).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("redeems a code once into a 30-day token usable as Basic password for opencode", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const created = harness.service.createPairing();
    const baseUrl = harness.service.runningInfo()!.bindUrl;

    const first = await httpRequest(baseUrl, "GET", `/auth/connect/${created.code}`, {
      headers: { Accept: "application/json" },
    });
    expect(first.status).toBe(200);
    expect(typeof first.json.token).toBe("string");
    expect(first.json.token.length).toBeGreaterThan(20);
    expect(first.headers.get("content-type")).toContain("application/json");

    // The token works as the Basic password with username `opencode`.
    const info = await httpRequest(baseUrl, "GET", "/api/info", { token: first.json.token });
    expect(info.status).toBe(200);

    // Wrong username fails even with the right token.
    const wrongUser = await httpRequest(baseUrl, "GET", "/api/info", {
      headers: { Authorization: `Basic ${Buffer.from(`pi:${first.json.token}`).toString("base64")}` },
    });
    expect(wrongUser.status).toBe(401);

    // Second redemption of the same code fails.
    const second = await httpRequest(baseUrl, "GET", `/auth/connect/${created.code}`, {
      headers: { Accept: "application/json" },
    });
    expect([401, 403]).toContain(second.status);

    // 30-day lifetime in the persistent store.
    const store = new AuthStore(harness.stateDir);
    const authFile = JSON.parse(readFileSync(store.file, "utf8"));
    expect(authFile.tokens).toHaveLength(1);
    expect(authFile.tokens[0].expiresAt - authFile.tokens[0].createdAt).toBe(TOKEN_TTL_MS);
    expect(authFile.tokens[0].hash).not.toBe(first.json.token);
    expect(JSON.stringify(authFile)).not.toContain(first.json.token);
  });

  it("rejects invalid, malformed, and expired pairing codes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-oc-auth-"));
    try {
      let now = 1_000_000;
      const store = new AuthStore(dir);
      const pairing = new PairingService(store, { now: () => now });
      const created = pairing.create("scope");
      expect(created.code).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(pairing.redeem("not-a-code", "scope")).toBeNull();
      expect(pairing.redeem("A".repeat(22), "scope")).toBeNull();
      // Wrong scope does not redeem (and burns the code).
      expect(pairing.redeem(created.code, "other")).toBeNull();
      expect(pairing.redeem(created.code, "scope")).toBeNull();

      const second = pairing.create("scope");
      now += 300_001;
      expect(pairing.redeem(second.code, "scope")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tokens expire after 30 days and can be revoked by rotation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-oc-auth-"));
    try {
      const store = new AuthStore(dir);
      const token = "tok_test_1234567890";
      store.addToken(token, "scope", TOKEN_TTL_MS, 5_000);
      expect(store.verifyToken(token, "scope", 5_000)).toBe(true);
      expect(store.verifyToken(token, "scope", 5_000 + TOKEN_TTL_MS - 1)).toBe(true);
      expect(store.verifyToken(token, "scope", 5_000 + TOKEN_TTL_MS + 1)).toBe(false);
      expect(store.verifyToken(token, "other-scope", 5_000)).toBe(false);
      store.rotate();
      expect(store.verifyToken(token, "scope", 5_000)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps tokens valid across stop/start and invalidates them on rotate", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    await harness.runCommand("stop");
    expect(harness.service.isRunning()).toBe(false);
    await harness.runCommand("local 0");
    const newBase = harness.service.runningInfo()!.bindUrl;
    expect(newBase).not.toBe(baseUrl);

    const stillValid = await httpRequest(newBase, "GET", "/api/info", { token });
    expect(stillValid.status).toBe(200);

    await harness.runCommand("rotate");
    const afterRotate = await httpRequest(newBase, "GET", "/api/info", { token });
    expect(afterRotate.status).toBe(401);
  });

  it("QR payload contains only {code, urls}, excludes loopback, and never contains provider secrets", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const created = harness.service.createPairing();
    expect(Object.keys(created.payload).sort()).toEqual(["code", "urls"]);
    expect(created.urls).toEqual([]);
    const serialized = JSON.stringify(created.payload);
    expect(serialized).not.toContain("sk-test-secret");
    expect(serialized).not.toContain("password");

    const payload = buildQrPayload("A".repeat(22), [
      "http://127.0.0.1:4096",
      "http://localhost:4096",
      "http://[::1]:4096",
      "http://0.0.0.0:4096",
      "http://192.168.1.20:4096",
      "http://100.64.1.2:4096",
      "https://demo.opentunnel.xyz",
      "http://192.168.1.20:4096",
    ]);
    expect(payload.urls).toEqual([
      "http://192.168.1.20:4096",
      "http://100.64.1.2:4096",
      "https://demo.opentunnel.xyz",
    ]);
    expect(payload.urls.some(isLoopbackOrigin)).toBe(false);

    // LAN discovery never advertises loopback or link-local addresses.
    const origins = discoverLanOrigins(4096, {
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true } as any],
      eth0: [
        { address: "192.168.1.20", family: "IPv4", internal: false } as any,
        { address: "169.254.1.2", family: "IPv4", internal: false } as any,
      ],
      tailscale0: [{ address: "100.64.1.2", family: "IPv4", internal: false } as any],
    });
    expect(origins).toEqual(["http://100.64.1.2:4096", "http://192.168.1.20:4096"]);
  });

  it("returns JSON 401 for missing/invalid credentials and never an HTML fallback", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const baseUrl = harness.service.runningInfo()!.bindUrl;

    for (const path of ["/api/info", "/api/session", "/api/event", "/openapi.json"]) {
      const response = await httpRequest(baseUrl, "GET", path);
      expect(response.status).toBe(401);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.json.name).toBe("UnauthorizedError");
      expect(response.text.toLowerCase()).not.toContain("<html");
    }

    const bad = await httpRequest(baseUrl, "GET", "/api/info", { token: "wrong-token" });
    expect(bad.status).toBe(401);
    expect(bad.text.toLowerCase()).not.toContain("<html");
  });

  it("rate-limits pairing code generation and redemption", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const { token, baseUrl } = await pairHarness(harness);

    let sawLimit = false;
    for (let index = 0; index < 12; index += 1) {
      const response = await httpRequest(baseUrl, "POST", "/api/pair", { token });
      if (response.status === 429) {
        sawLimit = true;
        expect(response.headers.get("retry-after")).toBeTruthy();
        break;
      }
      expect(response.status).toBe(200);
    }
    expect(sawLimit).toBe(true);

    let redeemLimit = false;
    for (let index = 0; index < 25; index += 1) {
      const response = await httpRequest(baseUrl, "GET", `/auth/connect/${"B".repeat(22)}`, {
        headers: { Accept: "application/json" },
      });
      if (response.status === 429) {
        redeemLimit = true;
        break;
      }
      expect(response.status).toBe(401);
    }
    expect(redeemLimit).toBe(true);
  });

  it("does not leak tokens or provider keys into notifications or status output", async () => {
    const harness = makeHarness();
    await harness.startRemote("lan", 0);
    const { token } = await pairHarness(harness);
    await harness.runCommand("status");
    const text = harness.notifications.map((entry) => entry.message).join("\n");
    expect(text).not.toContain(token);
    expect(text).not.toContain("sk-test-secret");
    expect(harness.service.statusReport()).not.toContain(token);
    expect(harness.service.statusReport()).not.toContain("sk-test-secret");
  });

  it("discards outstanding pairing codes when the service stops", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const created = harness.service.createPairing();
    await harness.runCommand("stop");
    await harness.runCommand("local 0");
    const baseUrl = harness.service.runningInfo()!.bindUrl;
    const redeemed = await httpRequest(baseUrl, "GET", `/auth/connect/${created.code}`, {
      headers: { Accept: "application/json" },
    });
    expect(redeemed.status).toBe(401);
  });

  it("browser pairing sets a session cookie instead of returning JSON", async () => {
    const harness = makeHarness();
    await harness.startRemote("local", 0);
    const created = harness.service.createPairing();
    const baseUrl = harness.service.runningInfo()!.bindUrl;
    const response = await fetch(`${baseUrl}/auth/connect/${created.code}`, { headers: { Accept: "text/html" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("opencode_session=");
    const cookieValue = /opencode_session=([^;]+)/.exec(cookie)![1]!;
    const info = await fetch(`${baseUrl}/api/info`, { headers: { Cookie: `opencode_session=${cookieValue}` } });
    expect(info.status).toBe(200);
  });
});
