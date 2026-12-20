import type { Component } from "@earendil-works/pi-tui";
import { renderQrAscii } from "./qr.ts";

export interface PairingPresentation {
  code: string;
  expires_in: number;
  urls: string[];
  payload: { code: string; urls: string[] };
  expiresAt: number;
}

export interface PairingView {
  /** Full boxed lines ready to render in a TUI overlay. */
  lines: string[];
  /** Plain unboxed text (QR + code + URLs) for notifications / RPC clients. */
  text: string;
  width: number;
  height: number;
}

function displayWidth(value: string): number {
  // QR block characters and our labels are all single-column; ANSI escapes are not used here.
  return [...value].length;
}

function padTo(value: string, width: number): string {
  const diff = width - displayWidth(value);
  return diff > 0 ? value + " ".repeat(diff) : value;
}

function boxLine(content: string, innerWidth: number): string {
  return `│ ${padTo(content, innerWidth)} │`;
}

/** Build the full, non-truncated pairing view (QR + code + reachable URLs + expiry). */
export function buildPairingView(created: PairingPresentation): PairingView {
  const payloadText = JSON.stringify(created.payload);
  const qrLines = renderQrAscii(payloadText)
    .split("\n")
    .filter((line) => line.length > 0);
  const qrWidth = Math.max(0, ...qrLines.map(displayWidth));

  const infoLines: string[] = [`Code: ${created.code}`];
  created.urls.forEach((url, index) => {
    infoLines.push(`${index === 0 ? "URL: " : "     "}${url}`);
  });
  infoLines.push(`Expires ${new Date(created.expiresAt).toLocaleTimeString()} (one-time, 5 minutes)`);
  infoLines.push("Press Enter or Esc to close");

  const contentWidth = Math.max(qrWidth, ...infoLines.map(displayWidth));
  const innerWidth = contentWidth + 2;
  const title = " OpenCode Mobile pairing ";
  const topInner = innerWidth + 2;
  const topFill = Math.max(0, topInner - title.length);
  const topLeft = Math.floor(topFill / 2);
  const topRight = topFill - topLeft;
  const border = "─".repeat(topInner);

  const lines: string[] = [];
  lines.push(`╭${"─".repeat(topLeft)}${title}${"─".repeat(topRight)}╮`);
  for (const qrLine of qrLines) lines.push(boxLine(padTo(qrLine, qrWidth), innerWidth));
  lines.push(boxLine("", innerWidth));
  for (const info of infoLines) lines.push(boxLine(info, innerWidth));
  lines.push(`╰${border}╯`);

  const text = [
    "Scan with OpenCode Mobile:",
    "",
    ...qrLines,
    "",
    ...infoLines.slice(0, -1),
  ].join("\n");

  return {
    lines,
    text,
    width: innerWidth + 4,
    height: lines.length,
  };
}

/** Modal TUI component that shows the complete QR and closes on Enter/Esc/q. */
export class PairingOverlayComponent implements Component {
  private readonly view: PairingView;
  private readonly done: () => void;

  constructor(view: PairingView, done: () => void) {
    this.view = view;
    this.done = done;
  }

  render(_width: number): string[] {
    return this.view.lines;
  }

  handleInput(data: string): void {
    if (data === "\x1b" || data === "\r" || data === "\n" || data === "\x03" || data === "q" || data === "Q" || data === " ") {
      this.done();
    }
  }

  invalidate(): void {
    // Static content.
  }

  dispose(): void {
    // Nothing to release.
  }
}
