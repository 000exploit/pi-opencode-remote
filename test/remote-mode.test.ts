import { afterEach, describe, expect, it } from "vitest";
import { FakePiHarness, httpRequest, pairHarness } from "./helpers/fake-pi.ts";
import { buildPairingView, PairingOverlayComponent } from "../src/pairing-view.ts";
import { renderQrAscii } from "../src/qr.ts";
import type { ConnectTunnelOptions, TunnelHandle, TunnelState } from "../src/tunnel.ts";

const harnesses: FakePiHarness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) await harnesses.pop()!.dispose();
});

function fakeTunnel(url = "https://demo.opentunnel.xyz") {
  const calls: ConnectTunnelOptions[] = [];
  let closed = false;
  let state: TunnelState = { phase: "connected", url, hostname: "demo.opentunnel.xyz" };
  const connector = async (options: ConnectTunnelOptions): Promise<TunnelHandle> => {
    calls.push(options);
    return {
      state: () => state,
      async close() {
        closed = true;
        state = { phase: "stopped", url, hostname: "demo.opentunnel.xyz" };
      },
    };
  };
  return { connector, calls, isClosed: () => closed };
}

describe("LAN, local, and remote modes", () => {
  it("local mode binds loopback only and produces no phone-reachable QR URLs", async () => {
    const harness = new FakePiHarness({ auth: ["opencode-go"] });
    harnesses.push(harness);
    await harness.startRemote("local", 0);
    const running = harness.service.runningInfo()!;
    expect(running.mode).toBe("local");
    expect(running.host).toBe("127.0.0.1");
    expect(running.urls).toEqual([]);
    const created = harness.service.createPairing();
    expect(created.payload.urls).toEqual([]);
    expect(harness.notifications.some((entry) => entry.level === "warning" && /loopback/i.test(entry.message))).toBe(true);
    expect(harness.service.statusReport()).toContain("local mode is loopback only");
  });

  it("LAN mode advertises only discovered non-loopback origins and shows them in QR/info", async () => {
    const harness = new FakePiHarness({
      auth: ["opencode-go"],
      discoverOrigins: () => ["http://100.64.1.2:4321", "http://192.168.1.20:4321"],
    });
    harnesses.push(harness);
    await harness.start();
    await harness.runCommand("lan 0");
    expect(harness.service.isRunning()).toBe(true);
    const running = harness.service.runningInfo()!;
    expect(running.mode).toBe("lan");
    expect(running.host).toBe("0.0.0.0");
    expect(running.urls).toEqual(["http://100.64.1.2:4321", "http://192.168.1.20:4321"]);

    const created = harness.service.createPairing();
    expect(created.payload.urls).toEqual(running.urls);
    expect(JSON.stringify(created.payload)).not.toMatch(/127\.0\.0\.1|localhost|0\.0\.0\.0/);

    const { token, baseUrl } = await pairHarness(harness);
    const info = await httpRequest(baseUrl, "GET", "/api/info", { token });
    expect(info.json.urls).toEqual(running.urls);
    const report = harness.service.statusReport();
    expect(report).toContain("Mode: lan");
    expect(report).toContain("http://100.64.1.2:4321");
  });

  it("remote mode uses OpenTunnel, also listens on LAN/Tailscale, and closes everything on stop", async () => {
    const tunnel = fakeTunnel();
    const harness = new FakePiHarness({
      auth: ["opencode-go"],
      tunnelConnector: tunnel.connector,
      discoverOrigins: () => ["http://100.64.1.2:4321", "http://192.168.1.20:4321"],
    });
    harnesses.push(harness);
    await harness.start();
    // Direct subcommand without `start` and without dashes, as typed in Pi.
    await harness.runCommand("remote 0");
    expect(harness.service.isRunning()).toBe(true);
    const running = harness.service.runningInfo()!;
    expect(running.mode).toBe("remote");
    expect(running.host).toBe("0.0.0.0");
    expect(running.urls).toEqual([
      "http://100.64.1.2:4321",
      "http://192.168.1.20:4321",
      "https://demo.opentunnel.xyz",
    ]);
    expect(tunnel.calls).toHaveLength(1);
    expect(tunnel.calls[0]!.target).toBe(`127.0.0.1:${running.port}`);
    expect(tunnel.calls[0]!.signal).toBeInstanceOf(AbortSignal);

    const created = harness.service.createPairing();
    expect(created.payload.urls).toEqual(running.urls);
    expect(JSON.stringify(created.payload)).not.toMatch(/127\.0\.0\.1|localhost|0\.0\.0\.0/);
    expect(harness.service.statusReport()).toContain("Mode: remote");
    expect(harness.service.statusReport()).toContain("OpenTunnel: connected");
    expect(harness.service.statusReport()).toContain("https://demo.opentunnel.xyz");
    const warnings = harness.notifications.filter((entry) => entry.level === "warning").map((entry) => entry.message).join("\n");
    expect(warnings).toMatch(/control Pi/i);
    expect(warnings).toMatch(/LAN\/Tailscale/);

    const { token, baseUrl } = await pairHarness(harness);
    const info = await httpRequest(baseUrl, "GET", "/api/info", { token });
    expect(info.json.urls).toEqual(running.urls);
    expect((await httpRequest(baseUrl, "GET", "/api/info", { token })).status).toBe(200);

    await harness.runCommand("stop");
    expect(harness.service.isRunning()).toBe(false);
    expect(tunnel.isClosed()).toBe(true);
    await expect(fetch(`${baseUrl}/api/info`)).rejects.toThrow();
  });

  it("reports remote mode as blocked when the tunnel cannot be established, leaving no listener open", async () => {
    let attemptedTarget: string | undefined;
    const harness = new FakePiHarness({
      auth: ["opencode-go"],
      tunnelConnector: async (options) => {
        attemptedTarget = options.target;
        throw new Error("OpenTunnel SDK (@opentunnel/client) is unavailable in this Pi runtime");
      },
    });
    harnesses.push(harness);
    await harness.start();
    await harness.runCommand("remote 0");
    expect(harness.service.isRunning()).toBe(false);
    expect(harness.service.runningInfo()).toBeUndefined();
    const errors = harness.notifications.filter((entry) => entry.level === "error").map((entry) => entry.message).join("\n");
    expect(errors).toContain("Remote mode is unavailable");
    expect(errors).toContain("unavailable in this Pi runtime");
    expect(attemptedTarget).toMatch(/^127\.0\.0\.1:\d+$/);
    const port = Number(attemptedTarget!.split(":")[1]);
    await expect(fetch(`http://127.0.0.1:${port}/api/info`)).rejects.toThrow();
    await expect(harness.service.start({ mode: "remote", port: 0 })).rejects.toMatchObject({ status: 502 });
  });

  it("accepts `start remote` and legacy --lan/--remote spellings as aliases", async () => {
    const tunnel = fakeTunnel("https://both.opentunnel.xyz");
    const harness = new FakePiHarness({
      auth: ["opencode-go"],
      tunnelConnector: tunnel.connector,
      discoverOrigins: () => ["http://192.168.1.50:4321"],
    });
    harnesses.push(harness);
    await harness.start();
    await harness.runCommand("start --lan --remote --port 0");
    const running = harness.service.runningInfo()!;
    expect(running.mode).toBe("remote");
    expect(running.host).toBe("0.0.0.0");
    expect(running.urls).toEqual(["http://192.168.1.50:4321", "https://both.opentunnel.xyz"]);
    const created = harness.service.createPairing();
    expect(created.payload.urls).toEqual(running.urls);
    expect(tunnel.calls[0]!.target).toBe(`127.0.0.1:${running.port}`);

    await harness.runCommand("stop");
    await harness.runCommand("start remote port 0");
    expect(harness.service.runningInfo()!.mode).toBe("remote");
  });

  it("renders a scannable ASCII QR code for the JSON pairing payload", () => {
    const qr = renderQrAscii(JSON.stringify({ code: "A".repeat(22), urls: ["http://192.168.1.20:4096"] }));
    expect(qr.length).toBeGreaterThan(50);
    expect(qr).toMatch(/[█▀▄]/);
  });

  it("builds a complete, untruncated pairing overlay view and closes it only on real close keys", () => {
    const now = Date.now();
    const created = {
      code: "A".repeat(22),
      expires_in: 300,
      urls: ["http://192.168.88.82:4096", "https://zohswiad75vt.opentunnel.xyz"],
      payload: {
        code: "A".repeat(22),
        urls: ["http://192.168.88.82:4096", "https://zohswiad75vt.opentunnel.xyz"],
      },
      expiresAt: now + 300_000,
    };
    const view = buildPairingView(created);
    const qrLines = renderQrAscii(JSON.stringify(created.payload))
      .split("\n")
      .filter((line) => line.length > 0);
    expect(view.lines.length).toBe(view.height);
    expect(new Set(view.lines.map((line) => [...line].length)).size).toBe(1);
    expect([...view.lines[0]!].length).toBe(view.width);
    expect(view.height).toBeGreaterThanOrEqual(qrLines.length + 5);
    expect(view.width).toBeGreaterThanOrEqual(Math.max(...qrLines.map((line) => line.length)) + 4);
    const joined = view.lines.join("\n");
    expect(joined).not.toContain("widget truncated");
    for (const qrLine of qrLines) expect(joined).toContain(qrLine);
    expect(joined).toContain("Code: " + created.code);
    expect(joined).toContain("http://192.168.88.82:4096");
    expect(joined).toContain("https://zohswiad75vt.opentunnel.xyz");
    expect(joined).toContain("Press Enter or Esc to close");

    let closed = 0;
    const component = new PairingOverlayComponent(view, () => {
      closed += 1;
    });
    expect(component.render(80)).toEqual(view.lines);
    component.handleInput("\x1b[A"); // arrow key, not Escape
    component.handleInput("x");
    expect(closed).toBe(0);
    component.handleInput("\r");
    expect(closed).toBe(1);
    const component2 = new PairingOverlayComponent(view, () => {
      closed += 1;
    });
    component2.handleInput("\x1b");
    expect(closed).toBe(2);
  });

  it("shows the full QR in a TUI overlay instead of the height-limited widget", async () => {
    const tunnel = fakeTunnel("https://overlay.opentunnel.xyz");
    const harness = new FakePiHarness({
      auth: ["opencode-go"],
      tunnelConnector: tunnel.connector,
      discoverOrigins: () => ["http://192.168.88.82:4321"],
    });
    harnesses.push(harness);
    harness.hasUI = true;
    await harness.start();

    const pending = harness.runCommand("remote 0");
    for (let attempt = 0; attempt < 100 && !harness.customComponent; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(harness.customShown).toBe(1);
    expect(harness.customComponent).toBeDefined();
    const lines: string[] = harness.customComponent.render(80);
    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(20);
    expect(text).toContain("OpenCode Mobile pairing");
    expect(text).toContain("http://192.168.88.82:4321");
    expect(text).toContain("https://overlay.opentunnel.xyz");
    expect(text).not.toContain("widget truncated");
    expect(harness.widgets.get("opencode-remote")).toBeUndefined();

    // Arrow keys do not close the overlay; Enter does.
    harness.customComponent.handleInput("\x1b[A");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(harness.notifications.some((entry) => /Scan the QR/.test(entry.message))).toBe(false);
    harness.customComponent.handleInput("\r");
    await pending;
    expect(harness.notifications.some((entry) => /Scan the QR/.test(entry.message))).toBe(true);
  });

  it("rejects invalid start flags without opening a listener", async () => {
    const harness = new FakePiHarness({ auth: ["opencode-go"] });
    harnesses.push(harness);
    await harness.start();
    await harness.runCommand("start bogus");
    expect(harness.service.isRunning()).toBe(false);
    await harness.runCommand("start local lan");
    expect(harness.service.isRunning()).toBe(false);
    await harness.runCommand("lan 99999");
    expect(harness.service.isRunning()).toBe(false);
    expect(harness.notifications.filter((entry) => entry.level === "error").length).toBeGreaterThanOrEqual(3);
  });
});
