import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import {
  classifyToolResultError,
  entryMessageIds,
  extractText,
  finishReason,
  mapToolResultContent,
  toOpenCodeTokens,
  toolDetailsToMetadata,
  usageCostTotal,
  userContentToOpenCode,
} from "./mapping.ts";
import {
  normalizeSubagentToolInput,
  readSessionHeader,
  scanSubagentSessions,
  subagentSessionRoot,
} from "./subagents.ts";
import { asNumber, asString, isRecord, makeTitle } from "./util.ts";

type EventSink = (type: string, data: Record<string, unknown>, directory: string) => void;

interface ToolCallRef {
  assistantMessageID: string;
  name: string;
  args: unknown;
}

interface ChildWatchState {
  path: string;
  rawId: string;
  sessionID: string;
  cwd: string;
  offset: number;
  entries: any[];
  toolCalls: Map<string, ToolCallRef>;
  active: boolean;
  title?: string;
  agent: string;
}

const POLL_INTERVAL_MS = 200;

function openCodeSessionId(rawId: string): string {
  return rawId.startsWith("ses_") ? rawId : `ses_${rawId}`;
}

function readChunk(path: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buffer = Buffer.alloc(length);
    const bytes = readSync(fd, buffer, 0, length, offset);
    return bytes > 0 ? buffer.subarray(0, bytes) : Buffer.alloc(0);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function parseLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A partial line is ignored; the next poll starts after the last newline.
    }
  }
  return out;
}

export class SubagentLiveWatcher {
  private readonly publishEvent: EventSink;
  private readonly now: () => number;
  private readonly states = new Map<string, ChildWatchState>();
  private parentSessionFile: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private started = false;

  constructor(publishEvent: EventSink, now: () => number = Date.now) {
    this.publishEvent = publishEvent;
    this.now = now;
  }

  setParentSession(sessionFile: string | undefined): void {
    const next = sessionFile ? sessionFile : undefined;
    if (this.parentSessionFile === next) return;
    this.parentSessionFile = next;
    if (this.started) this.tick();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.tick();
    this.timer = setInterval(() => this.tick(), POLL_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.states.clear();
  }

  private emit(type: string, data: Record<string, unknown>, cwd: string): void {
    this.publishEvent(type, data, cwd);
  }

  private indexToolCalls(entries: readonly any[]): Map<string, ToolCallRef> {
    const ids = entryMessageIds(entries as any[]);
    const map = new Map<string, ToolCallRef>();
    for (const entry of entries) {
      if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
      const assistantMessageID = ids.get(String(entry.id)) ?? `msg_${String(entry.id)}`;
      const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
      for (const block of blocks) {
        if (!isRecord(block) || block.type !== "toolCall" || typeof block.id !== "string") continue;
        const name = asString(block.name) ?? "tool";
        map.set(block.id, {
          assistantMessageID,
          name,
          args: normalizeSubagentToolInput(name, isRecord(block.arguments) ? block.arguments : {}),
        });
      }
    }
    return map;
  }

  private baseline(path: string, rawId: string, cwd: string): ChildWatchState | undefined {
    let size = 0;
    try {
      size = statSync(path).size;
    } catch {
      return undefined;
    }
    const buffer = readChunk(path, 0, size);
    const lastNewline = buffer.lastIndexOf(0x0a);
    const complete = lastNewline >= 0 ? buffer.subarray(0, lastNewline + 1).toString("utf8") : "";
    const parsed = parseLines(complete).filter((entry) => isRecord(entry) && entry.type !== "session") as any[];
    let active = false;
    let title: string | undefined;
    for (const entry of parsed) {
      if (entry.type === "session_info" && asString(entry.name)?.trim()) title = asString(entry.name)?.trim();
      if (entry.type === "message" && entry.message?.role === "assistant") {
        active = entry.message.stopReason === "toolUse";
      }
    }
    return {
      path,
      rawId,
      sessionID: openCodeSessionId(rawId),
      cwd,
      offset: lastNewline >= 0 ? lastNewline + 1 : 0,
      entries: parsed,
      toolCalls: this.indexToolCalls(parsed),
      active,
      ...(title ? { title } : {}),
      agent: title && /^[A-Za-z0-9._-]+:/.test(title) ? title.split(":")[0]! : "general",
    };
  }

  private tick(): void {
    if (!this.started) return;
    const parentFile = this.parentSessionFile;
    if (!parentFile || !existsSync(subagentSessionRoot(parentFile))) {
      this.states.clear();
      return;
    }
    let children;
    try {
      children = scanSubagentSessions(parentFile);
    } catch {
      return;
    }
    const seen = new Set<string>();
    for (const child of children) {
      const path = child.path;
      seen.add(path);
      const header = child.header;
      let state = this.states.get(path);
      if (!state) {
        state = this.baseline(path, header.id, header.cwd || this.cwdFallback(parentFile));
        if (state) this.states.set(path, state);
        continue;
      }
      let size = 0;
      try {
        size = statSync(path).size;
      } catch {
        this.states.delete(path);
        continue;
      }
      if (size < state.offset) {
        const reset = this.baseline(path, header.id, header.cwd || state.cwd);
        if (reset) this.states.set(path, reset);
        else this.states.delete(path);
        continue;
      }
      if (size === state.offset) continue;
      const chunk = readChunk(path, state.offset, size - state.offset);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) continue;
      state.offset += lastNewline + 1;
      const entries = parseLines(chunk.subarray(0, lastNewline + 1).toString("utf8"));
      for (const entry of entries) {
        if (!isRecord(entry) || entry.type === "session") continue;
        state.entries.push(entry);
        this.processEntry(state, entry);
      }
      state.toolCalls = this.indexToolCalls(state.entries);
    }
    for (const path of [...this.states.keys()]) {
      if (!seen.has(path)) this.states.delete(path);
    }
  }

  private cwdFallback(parentFile: string): string {
    return readSessionHeader(parentFile)?.cwd || process.cwd();
  }

  private processEntry(state: ChildWatchState, entry: any): void {
    const sessionID = state.sessionID;
    const directory = state.cwd;
    if (entry.type === "session_info") {
      const next = asString(entry.name)?.trim();
      if (next && next !== state.title) {
        state.title = next;
        this.emit("session.renamed", { sessionID, title: makeTitle(next) }, directory);
      }
      return;
    }
    if (entry.type !== "message" || !isRecord(entry.message)) return;
    const message = entry.message;
    const ids = entryMessageIds(state.entries as any[]);
    if (message.role === "user") {
      const id = ids.get(String(entry.id)) ?? `msg_${String(entry.id)}`;
      const ts = asNumber(message.timestamp) ?? (Date.parse(String(entry.timestamp)) || this.now());
      const { text, files } = userContentToOpenCode(message.content);
      const item: Record<string, unknown> = {
        id,
        sessionID,
        time: { created: ts },
        type: "user",
        delivery: "steer",
        payload: { text, ...(files.length > 0 ? { files } : {}) },
      };
      this.emit("session.inbox.enqueued", { sessionID, inboxID: id, item }, directory);
      this.emit("session.inbox.delivered", { sessionID, inboxID: id }, directory);
      return;
    }
    if (message.role === "assistant") {
      const assistantMessageID = ids.get(String(entry.id)) ?? `msg_${String(entry.id)}`;
      const ts = asNumber(message.timestamp) ?? (Date.parse(String(entry.timestamp)) || this.now());
      if (!state.active) {
        state.active = true;
        this.emit("session.execution.started", { sessionID }, directory);
      }
      const model = {
        id: asString(message.model) ?? "unknown",
        providerID: asString(message.provider) ?? "unknown",
      };
      this.emit(
        "session.step.started",
        {
          sessionID,
          assistantMessageID,
          agent: state.agent,
          model,
          started: ts,
          created: ts,
        },
        directory,
      );
      let textOrdinal = 0;
      let reasoningOrdinal = 0;
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") {
          this.emit(
            "session.text.ended",
            { sessionID, assistantMessageID, ordinal: textOrdinal, text: block.text },
            directory,
          );
          textOrdinal += 1;
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          this.emit(
            "session.reasoning.ended",
            { sessionID, assistantMessageID, ordinal: reasoningOrdinal, text: block.thinking },
            directory,
          );
          reasoningOrdinal += 1;
        } else if (block.type === "toolCall" && typeof block.id === "string") {
          const name = asString(block.name) ?? "tool";
          const input = normalizeSubagentToolInput(name, isRecord(block.arguments) ? block.arguments : {});
          state.toolCalls.set(block.id, { assistantMessageID, name, args: input });
          this.emit(
            "session.tool.input.started",
            { sessionID, assistantMessageID, id: block.id, name },
            directory,
          );
          this.emit(
            "session.tool.input.ended",
            { sessionID, assistantMessageID, id: block.id, text: JSON.stringify(input) },
            directory,
          );
          this.emit(
            "session.tool.called",
            { sessionID, assistantMessageID, id: block.id, name, input, executed: true },
            directory,
          );
        }
      }
      const stopReason = asString(message.stopReason);
      const tokens = toOpenCodeTokens(message.usage) ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      const cost = usageCostTotal(message.usage);
      if (stopReason === "error" || stopReason === "aborted") {
        const error =
          stopReason === "aborted"
            ? { type: "aborted", message: asString(message.errorMessage) ?? "Aborted" }
            : { type: "error", message: asString(message.errorMessage) ?? "Model request failed" };
        this.emit(
          "session.step.failed",
          { sessionID, assistantMessageID, error, ...(stopReason === "error" ? { finish: "error" } : {}), cost, tokens },
          directory,
        );
        this.emit(
          stopReason === "aborted" ? "session.execution.interrupted" : "session.execution.failed",
          stopReason === "aborted" ? { sessionID, reason: "user" } : { sessionID, error },
          directory,
        );
        state.active = false;
      } else {
        const finish = finishReason(stopReason) ?? "stop";
        this.emit("session.step.ended", { sessionID, assistantMessageID, finish, cost, tokens }, directory);
        if (stopReason !== "toolUse") {
          this.emit("session.execution.succeeded", { sessionID }, directory);
          state.active = false;
        }
      }
      return;
    }
    if (message.role === "toolResult") {
      const toolCallId = asString(message.toolCallId);
      if (!toolCallId) return;
      const call = state.toolCalls.get(toolCallId);
      if (!call) return;
      const assistantMessageID = call.assistantMessageID;
      const content = mapToolResultContent(message.content);
      const text = extractText(message.content);
      const metadata = toolDetailsToMetadata(call.name, call.args, message.details, state.cwd);
      if (message.isError === true) {
        const error = classifyToolResultError(call.name, text || `${call.name} failed`, true)!;
        this.emit(
          "session.tool.failed",
          {
            sessionID,
            assistantMessageID,
            id: toolCallId,
            error,
            ...(content.length > 0 ? { content } : {}),
            ...(metadata ? { metadata } : {}),
            executed: true,
          },
          directory,
        );
      } else {
        this.emit(
          "session.tool.success",
          {
            sessionID,
            assistantMessageID,
            id: toolCallId,
            content: content.length > 0 ? content : [{ type: "text", text: "" }],
            ...(metadata ? { metadata } : {}),
            executed: true,
          },
          directory,
        );
      }
    }
  }
}
