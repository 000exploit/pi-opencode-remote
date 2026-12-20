import { networkInterfaces } from "node:os";
import qrcode from "qrcode-terminal";

export interface PairingQrPayload {
  code: string;
  urls: string[];
}

export function normalizeOrigin(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    if (url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || host === "0.0.0.0" || host === "::" || host.startsWith("127.");
}

export function isLoopbackOrigin(origin: string): boolean {
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return true;
  }
}

export function isTailscaleAddress(ip: string): boolean {
  const address = ip.toLowerCase();
  if (address.startsWith("100.")) {
    const octets = address.split(".").map(Number);
    if (octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
      return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127;
    }
  }
  return address.startsWith("fd7a:115c:a1e0:");
}

function isPrivateIPv4(ip: string): boolean {
  const octets = ip.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  if (octets[0] === 10) return true;
  if (octets[0] === 192 && octets[1] === 168) return true;
  if (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31) return true;
  return false;
}

function isLinkLocal(ip: string): boolean {
  const address = ip.toLowerCase();
  return address.startsWith("169.254.") || address.startsWith("fe80:") || address.startsWith("::ffff:169.254.");
}

function stripZone(ip: string): string {
  const index = ip.indexOf("%");
  return index >= 0 ? ip.slice(0, index) : ip;
}

function formatOrigin(ip: string, port: number): string | undefined {
  const address = stripZone(ip);
  if (!address || isLoopbackHost(address) || isLinkLocal(address)) return undefined;
  if (address.includes(":")) return `http://[${address}]:${port}`;
  return `http://${address}:${port}`;
}

/**
 * Phone-reachable non-loopback origins for this machine, ordered so Tailscale wins,
 * then private LAN addresses, then everything else.
 */
export function discoverLanOrigins(
  port: number,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): string[] {
  const tailscale: string[] = [];
  const privateV4: string[] = [];
  const otherV4: string[] = [];
  const other: string[] = [];

  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      const origin = formatOrigin(entry.address, port);
      if (!origin) continue;
      const address = stripZone(entry.address);
      if (isTailscaleAddress(address)) tailscale.push(origin);
      else if (entry.family === "IPv4" && isPrivateIPv4(address)) privateV4.push(origin);
      else if (entry.family === "IPv4") otherV4.push(origin);
      else other.push(origin);
    }
  }

  return unique([...tailscale, ...privateV4, ...otherV4, ...other]);
}

export function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

/** Build the exact `{code, urls}` JSON payload understood by OpenCode Mobile's QR parser. */
export function buildQrPayload(code: string, urls: string[]): PairingQrPayload {
  const clean = unique(
    urls
      .map((raw) => normalizeOrigin(raw))
      .filter((origin): origin is string => Boolean(origin) && !isLoopbackOrigin(origin!)),
  );
  return { code, urls: clean };
}

export function renderQrAscii(text: string): string {
  let rendered = "";
  qrcode.generate(text, { small: true }, (qr) => {
    rendered = qr;
  });
  return rendered;
}
