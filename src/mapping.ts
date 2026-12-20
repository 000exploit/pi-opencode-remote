import { basename, isAbsolute, resolve } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { StoredPromptDisplay } from "./store.ts";
import { asNumber, asString, isRecord, makeTitle, toJsonValue } from "./util.ts";
import { isSubagentToolName, normalizeSubagentToolInput, subagentToolMetadata } from "./subagents.ts";
import { DEFAULT_AGENT_ID, agentInfo } from "./agents.ts";

export const ADAPTER_VERSION = "pi-opencode-adapter/1.0.0";
export { DEFAULT_AGENT_ID } from "./agents.ts";

export interface ModelLike {
  id: string;
  name?: string;
  provider: string;
  reasoning?: boolean;
  input?: string[];
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  contextWindow?: number;
  maxTokens?: number;
  thinkingLevelMap?: Record<string, string | null>;
}

export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface OpenCodeMessage {
  id: string;
  type: string;
  [key: string]: unknown;
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function messageKey(role: "user" | "assistant", timestamp: number, occurrence = 0): string {
  const code = role === "user" ? "u" : "a";
  return `${code}:${timestamp}${occurrence > 0 ? `#${occurrence}` : ""}`;
}

export function deriveMessageId(role: "user" | "assistant", timestamp: number, occurrence = 0): string {
  const code = role === "user" ? "u" : "a";
  return `msg_${timestamp.toString(36)}${code}${occurrence > 0 ? `_${occurrence}` : ""}`;
}

export function messageIdFor(
  role: "user" | "assistant",
  timestamp: number,
  occurrence: number,
  overrides?: Record<string, string>,
): string {
  if (occurrence === 0 && overrides) {
    const override = overrides[messageKey(role, timestamp, 0)];
    if (override) return override;
  }
  return deriveMessageId(role, timestamp, occurrence);
}

export function modelVariants(model: ModelLike): { id: string }[] {
  if (!model.reasoning) return [];
  const map = model.thinkingLevelMap;
  if (map && typeof map === "object") {
    const variants: { id: string }[] = [];
    for (const level of THINKING_LEVELS) {
      if (level === "off") continue;
      if (Object.prototype.hasOwnProperty.call(map, level) && map[level] === null) continue;
      if (Object.prototype.hasOwnProperty.call(map, level) || level === "low" || level === "medium" || level === "high") {
        variants.push({ id: level });
      }
    }
    if (variants.length > 0) return variants;
  }
  return [{ id: "low" }, { id: "medium" }, { id: "high" }];
}

export function toModelRef(model: ModelLike, variant?: string): ModelRef {
  const ref: ModelRef = { id: model.id, providerID: model.provider };
  if (variant && variant !== "off") ref.variant = variant;
  return ref;
}

export function toModelInfo(model: ModelLike): Record<string, unknown> {
  const cost = model.cost ?? {};
  return {
    id: model.id,
    modelID: model.id,
    providerID: model.provider,
    type: "chat",
    name: model.name ?? model.id,
    capabilities: {
      tools: true,
      input: model.input ?? ["text"],
      output: ["text"],
    },
    variants: modelVariants(model),
    time: { released: 0 },
    cost: [
      {
        input: cost.input ?? 0,
        output: cost.output ?? 0,
        cache: { read: cost.cacheRead ?? 0, write: cost.cacheWrite ?? 0 },
      },
    ],
    status: "active",
    enabled: true,
    limit: {
      context: model.contextWindow ?? 0,
      output: model.maxTokens ?? 0,
    },
  };
}

export function toProviderInfo(providerID: string, name: string): Record<string, unknown> {
  return {
    id: providerID,
    name,
    activation: "enabled",
    disabled: false,
  };
}

export function toAgentInfo(providerName: string, currentModel?: ModelRef): Record<string, unknown> {
  return { ...agentInfo(DEFAULT_AGENT_ID, currentModel), provider: providerName };
}

export function thinkingLevelToVariant(level: string | undefined): string | undefined {
  if (!level || level === "off") return undefined;
  return (THINKING_LEVELS as readonly string[]).includes(level) ? level : undefined;
}

export function normalizeVariant(variant: string | undefined): string | undefined {
  if (!variant) return undefined;
  const lowered = variant.toLowerCase();
  return (THINKING_LEVELS as readonly string[]).includes(lowered) ? lowered : undefined;
}

export function finishReason(stopReason: string | undefined): string | undefined {
  switch (stopReason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "toolUse":
      return "tool-calls";
    case "error":
    case "aborted":
      return "error";
    case "deferred":
      return "unknown";
    default:
      return undefined;
  }
}

export function toOpenCodeTokens(usage: unknown): Record<string, unknown> | undefined {
  if (!isRecord(usage)) return undefined;
  const cache = isRecord(usage.cache) ? usage.cache : undefined;
  const input = asNumber(usage.input) ?? 0;
  const output = asNumber(usage.output) ?? 0;
  const reasoning = asNumber(usage.reasoning) ?? 0;
  const cacheRead = asNumber(usage.cacheRead) ?? asNumber(cache?.read) ?? 0;
  const cacheWrite = asNumber(usage.cacheWrite) ?? asNumber(cache?.write) ?? 0;
  return {
    input,
    output,
    reasoning,
    cache: { read: cacheRead, write: cacheWrite },
  };
}

export function usageCostTotal(usage: unknown): number {
  if (!isRecord(usage)) return 0;
  const cost = isRecord(usage.cost) ? usage.cost : undefined;
  return asNumber(cost?.total) ?? 0;
}

export interface OpenCodeUserContent {
  text: string;
  files: Record<string, unknown>[];
}

export function userContentToOpenCode(content: unknown): OpenCodeUserContent {
  if (typeof content === "string") return { text: content, files: [] };
  const texts: string[] = [];
  const files: Record<string, unknown>[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
      } else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
        files.push({
          uri: `data:${block.mimeType};base64,${block.data}`,
          mime: block.mimeType,
        });
      } else if (block.type === "file" && typeof block.uri === "string") {
        const file: Record<string, unknown> = { uri: block.uri };
        if (typeof block.mime === "string") file.mime = block.mime;
        if (typeof block.name === "string") file.name = block.name;
        files.push(file);
      }
    }
  }
  return { text: texts.join("\n"), files };
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts.join("");
}

export function mapToolResultContent(content: unknown): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  if (typeof content === "string") {
    if (content.length > 0) result.push({ type: "text", text: content });
    return result;
  }
  if (!Array.isArray(content)) return result;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      result.push({ type: "text", text: block.text });
    } else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      result.push({
        type: "file",
        uri: `data:${block.mimeType};base64,${block.data}`,
        mime: block.mimeType,
      });
    }
  }
  return result;
}

function countPatchStats(patch: string | undefined): { additions: number; deletions: number } {
  if (!patch) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function inputPath(input: Record<string, unknown>): string | undefined {
  return asString(input.path) ?? asString(input.file_path) ?? asString(input.filePath);
}

function resolveDisplayPath(cwd: string | undefined, path: string | undefined): string | undefined {
  if (!path) return undefined;
  if (!cwd || isAbsolute(path)) return path;
  return resolve(cwd, path);
}

/** Translate Pi tool details into the metadata object the mobile client understands. */
export function toolDetailsToMetadata(
  toolName: string,
  input: unknown,
  details: unknown,
  cwd?: string,
): Record<string, unknown> | undefined {
  const args = isRecord(input) ? input : {};
  const metadata: Record<string, unknown> = {};

  if (isSubagentToolName(toolName)) {
    return subagentToolMetadata(toolName, args, details, cwd);
  }

  if (isRecord(details)) {
    if (toolName === "edit") {
      const patch = asString(details.patch) ?? asString(details.diff);
      const stats = countPatchStats(patch);
      const path = inputPath(args);
      if (path || patch) {
        const file: Record<string, unknown> = {
          file: resolveDisplayPath(cwd, path) ?? path ?? "unknown",
          status: "modified",
          additions: stats.additions,
          deletions: stats.deletions,
        };
        if (patch) file.patch = patch;
        metadata.files = [file];
      }
      if (typeof details.diff === "string") metadata.diff = details.diff;
      if (typeof details.patch === "string") metadata.patch = details.patch;
    } else if (toolName === "write") {
      const path = inputPath(args);
      const content = asString(args.content) ?? "";
      if (path) {
        metadata.files = [
          {
            file: resolveDisplayPath(cwd, path) ?? path,
            status: "modified",
            additions: content ? content.split("\n").length : 0,
            deletions: 0,
          },
        ];
      }
    } else if (toolName === "bash" || toolName === "powershell") {
      const exitCode = asNumber(details.exitCode) ?? asNumber(details.exit);
      if (exitCode !== undefined) metadata.exit = exitCode;
      const shellID = asString(details.shellID);
      if (shellID) metadata.shellID = shellID;
      if (details.background === true) metadata.background = true;
      if (asString(details.status)) metadata.status = asString(details.status);
    }
  }

  if (Object.keys(metadata).length === 0) {
    const safe = toJsonValue(details);
    if (isRecord(safe) && Object.keys(safe).length > 0) return safe;
    return undefined;
  }
  return metadata;
}

export function actionForTool(toolName: string): string {
  if (toolName === "bash" || toolName === "powershell") return "shell";
  if (toolName === "edit" || toolName === "write") return "edit";
  return toolName;
}

export function permissionRequestForToolCall(
  toolName: string,
  input: unknown,
  cwd?: string,
): { action: string; resources: string[]; save: string[]; metadata: Record<string, unknown> } {
  const args = isRecord(input) ? input : {};
  const action = actionForTool(toolName);
  let resources: string[] = [];
  const metadata: Record<string, unknown> = {};

  if (action === "shell") {
    const command = asString(args.command) ?? "";
    resources = command ? [command] : ["shell"];
    metadata.command = command;
  } else if (action === "edit") {
    const path = inputPath(args);
    if (path) {
      const file = resolveDisplayPath(cwd, path) ?? path;
      resources = [file];
      const status = toolName === "write" ? "modified" : "modified";
      metadata.files = [{ file, status }];
      metadata.path = file;
    } else {
      resources = [toolName];
    }
  } else if (toolName === "read") {
    const path = inputPath(args);
    resources = path ? [resolveDisplayPath(cwd, path) ?? path] : ["read"];
    if (path) metadata.path = resolveDisplayPath(cwd, path) ?? path;
  } else if (toolName === "webfetch" || toolName === "web_fetch") {
    const url = asString(args.url) ?? "";
    resources = url ? [url] : ["webfetch"];
    if (url) metadata.url = url;
  } else {
    const candidate =
      inputPath(args) ?? asString(args.command) ?? asString(args.url) ?? asString(args.query) ?? asString(args.pattern);
    resources = candidate ? [candidate] : [toolName];
  }

  return { action, resources, save: ["*"], metadata };
}

export function classifyToolResultError(toolName: string, text: string, isError: boolean): Record<string, unknown> | undefined {
  if (!isError) return undefined;
  const trimmed = text.trim();
  if (/^the user rejected permission/i.test(trimmed)) {
    const marker = /with the following feedback:\s*/i.exec(trimmed);
    const note = marker ? trimmed.slice(marker.index + marker[0].length).trim() : "";
    return { type: "permission.rejected", message: note || "Rejected by user" };
  }
  if (/aborted|interrupted|cancelled|canceled/i.test(trimmed)) {
    return { type: "aborted", message: trimmed || "Tool execution aborted" };
  }
  return { type: "tool.execution", message: trimmed || `${toolName} failed` };
}

/** Map Pi session-entry IDs to the OpenCode message IDs buildTranscript assigns them. */
export function entryMessageIds(entries: readonly SessionEntry[], overrides?: Record<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  const counts = new Map<string, number>();
  const nextOccurrence = (role: "user" | "assistant", timestamp: number): number => {
    const base = `${role}:${timestamp}`;
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    return count;
  };
  for (const entry of entries as any[]) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "compaction") {
      out.set(String(entry.id), overrides?.[`compaction:${String(entry.id)}`] ?? `msg_${String(entry.id)}`);
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    const role = entry.message.role;
    if (role !== "user" && role !== "assistant") continue;
    const ts = asNumber(entry.message.timestamp) ?? (Date.parse(entry.timestamp) || 0);
    const occurrence = nextOccurrence(role, ts);
    out.set(String(entry.id), messageIdFor(role, ts, occurrence, overrides));
  }
  return out;
}

export function findEntryIdForMessageId(
  entries: readonly SessionEntry[],
  messageID: string,
  overrides?: Record<string, string>,
): string | undefined {
  for (const [entryId, id] of entryMessageIds(entries, overrides)) {
    if (id === messageID) return entryId;
  }
  return undefined;
}

export interface TranscriptOptions {
  /** OpenCode session ID (`ses_...`). */
  sessionID: string;
  /** Persistent message ID overrides keyed by `messageKey(...)`. */
  overrides?: Record<string, string>;
  /** Persistent client metadata (e.g. uploaded attachments) keyed by OpenCode message ID. */
  metadataByMessageId?: Record<string, Record<string, unknown>>;
  /** Client-facing text/files overrides for prompts whose Pi text has appended attachment lines. */
  displayByMessageId?: Record<string, StoredPromptDisplay>;
  agentId?: string;
  cwd?: string;
  /** When true, tool calls without a matching result become aborted errors. */
  markDanglingToolsAsError?: boolean;
}

interface ToolItemRef {
  item: Record<string, unknown>;
  state: Record<string, unknown>;
}

/**
 * Convert the active branch of a Pi session into OpenCode v2 transcript messages.
 * User messages and assistant messages keep their identity; Pi `toolResult` messages
 * are folded into the assistant message that issued the tool call.
 */
export function buildTranscript(entries: readonly SessionEntry[], options: TranscriptOptions): OpenCodeMessage[] {
  const out: OpenCodeMessage[] = [];
  const counts = new Map<string, number>();
  const toolItems = new Map<string, ToolItemRef>();
  let agentId = options.agentId ?? DEFAULT_AGENT_ID;

  const nextOccurrence = (role: "user" | "assistant", timestamp: number): number => {
    const base = `${role}:${timestamp}`;
    const count = counts.get(base) ?? 0;
    counts.set(base, count + 1);
    return count;
  };

  for (const entry of entries as any[]) {
    if (!entry || typeof entry !== "object") continue;

    if (entry.type === "model_change") {
      const ts = Date.parse(entry.timestamp) || 0;
      out.push({
        id: `msg_${String(entry.id ?? ts)}`,
        type: "model-switched",
        model: { id: String(entry.modelId ?? ""), providerID: String(entry.provider ?? "") },
        time: { created: ts },
      });
      continue;
    }

    if (entry.type === "compaction") {
      const ts = Date.parse(entry.timestamp) || 0;
      const entryId = String(entry.id ?? ts);
      const id = options.overrides?.[`compaction:${entryId}`] ?? `msg_${entryId}`;
      const meta = options.metadataByMessageId?.[id];
      const reason = asString(meta?.reason) === "auto" ? "auto" : "manual";
      const compaction: OpenCodeMessage = {
        id,
        type: "compaction",
        status: "completed",
        reason,
        time: { created: ts, completed: ts },
        summary: typeof entry.summary === "string" ? entry.summary : "",
      };
      if (entry.usage) {
        compaction.cost = usageCostTotal(entry.usage);
        const tokens = toOpenCodeTokens(entry.usage);
        if (tokens) compaction.tokens = tokens;
      }
      out.push(compaction);
      continue;
    }

    if (entry.type === "custom_message" && entry.customType === "opencode-synthetic") {
      const ts = Date.parse(entry.timestamp) || 0;
      const details = isRecord(entry.details) ? entry.details : {};
      const id = asString(details.id) ?? `msg_${String(entry.id ?? ts)}`;
      const text = typeof entry.content === "string" ? entry.content : extractText(entry.content);
      const synthetic: OpenCodeMessage = {
        id,
        type: "synthetic",
        text,
        time: { created: ts },
      };
      const description = asString(details.description);
      if (description) synthetic.description = description;
      if (isRecord(details.metadata)) synthetic.metadata = details.metadata;
      out.push(synthetic);
      continue;
    }

    if (entry.type === "custom" && entry.customType === "opencode-agent-switched" && isRecord(entry.data)) {
      const data = entry.data;
      const nextAgent = asString(data.agent);
      if (nextAgent) agentId = nextAgent;
      if (data.initial === true) continue;
      const ts = asNumber(data.timestamp) ?? (Date.parse(entry.timestamp) || 0);
      const switched: OpenCodeMessage = {
        id: asString(data.id) ?? `msg_${String(entry.id ?? ts)}`,
        type: "agent-switched",
        agent: nextAgent ?? DEFAULT_AGENT_ID,
        time: { created: ts },
      };
      if (asString(data.previous)) switched.previous = asString(data.previous);
      out.push(switched);
      continue;
    }

    if (entry.type === "custom" && entry.customType === "opencode-shell" && isRecord(entry.data)) {
      const data = entry.data;
      const ts = asNumber(data.started) ?? (Date.parse(entry.timestamp) || 0);
      const id = asString(data.id) ?? `msg_${String(entry.id ?? ts)}`;
      const shell: OpenCodeMessage = {
        id,
        type: "shell",
        shellID: asString(data.shellID) ?? "",
        command: asString(data.command) ?? "",
        status: asString(data.status) ?? "exited",
        time: {
          created: ts,
          ...(asNumber(data.completed) !== undefined ? { completed: asNumber(data.completed) } : {}),
        },
      };
      if (asNumber(data.exit) !== undefined) shell.exit = asNumber(data.exit);
      if (typeof data.output === "string") shell.output = data.output;
      if (isRecord(data.metadata)) shell.metadata = data.metadata;
      out.push(shell);
      continue;
    }

    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message as Record<string, unknown>;
    const role = message.role;

    if (role === "user") {
      const ts = asNumber(message.timestamp) ?? (Date.parse(entry.timestamp) || 0);
      const occurrence = nextOccurrence("user", ts);
      const id = messageIdFor("user", ts, occurrence, options.overrides);
      const parsed = userContentToOpenCode(message.content);
      const display = options.displayByMessageId?.[id];
      const text = display ? display.text : parsed.text;
      const files = display ? (display.files ?? []) : parsed.files;
      const item: OpenCodeMessage = {
        id,
        type: "user",
        text,
        agents: [],
        skills: [],
        time: { created: ts },
      };
      if (files.length > 0) item.files = files;
      const storedMetadata = options.metadataByMessageId?.[id];
      if (storedMetadata) item.metadata = storedMetadata;
      else if (isRecord(message.metadata)) item.metadata = message.metadata;
      out.push(item);
      continue;
    }

    if (role === "assistant") {
      const ts = asNumber(message.timestamp) ?? (Date.parse(entry.timestamp) || 0);
      const occurrence = nextOccurrence("assistant", ts);
      const id = messageIdFor("assistant", ts, occurrence, options.overrides);
      const content: Record<string, unknown>[] = [];
      const blocks = Array.isArray(message.content) ? message.content : [];

      for (const block of blocks) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") {
          content.push({ type: "text", text: block.text });
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          content.push({ type: "reasoning", text: block.thinking });
        } else if (block.type === "toolCall" && typeof block.id === "string") {
          const toolName = typeof block.name === "string" ? block.name : "tool";
          const toolItem: Record<string, unknown> = {
            type: "tool",
            id: block.id,
            name: toolName,
            executed: true,
            state: {
              status: "running",
              input: normalizeSubagentToolInput(toolName, isRecord(block.arguments) ? block.arguments : {}),
            },
            time: { created: ts },
          };
          content.push(toolItem);
          toolItems.set(block.id, { item: toolItem, state: toolItem.state as Record<string, unknown> });
        }
      }

      const assistant: OpenCodeMessage = {
        id,
        type: "assistant",
        agent: agentId,
        model: {
          id: typeof message.model === "string" ? message.model : "unknown",
          providerID: typeof message.provider === "string" ? message.provider : "unknown",
        },
        content,
        time: { created: ts, completed: ts },
      };

      const finish = finishReason(typeof message.stopReason === "string" ? message.stopReason : undefined);
      if (finish) assistant.finish = finish;
      if (message.usage) {
        assistant.cost = usageCostTotal(message.usage);
        const tokens = toOpenCodeTokens(message.usage);
        if (tokens) assistant.tokens = tokens;
      }
      if (message.stopReason === "error") {
        assistant.error = {
          type: "error",
          message: asString(message.errorMessage) ?? "Model request failed",
        };
      } else if (message.stopReason === "aborted") {
        assistant.error = {
          type: "aborted",
          message: asString(message.errorMessage) ?? "Aborted",
        };
      }
      out.push(assistant);
      continue;
    }

    if (role === "toolResult") {
      const toolCallId = asString(message.toolCallId);
      if (!toolCallId) continue;
      const ref = toolItems.get(toolCallId);
      if (!ref) continue;
      const ts = asNumber(message.timestamp) ?? (Date.parse(entry.timestamp) || 0);
      const isError = message.isError === true;
      const toolName = asString(message.toolName) ?? "tool";
      const content = mapToolResultContent(message.content);
      const text = extractText(message.content);

      ref.state.status = isError ? "error" : "completed";
      ref.state.executed = true;
      ref.state.content = content.length > 0 ? content : [{ type: "text", text: "" }];
      const metadata = toolDetailsToMetadata(toolName, ref.state.input, message.details, options.cwd);
      if (metadata) ref.state.metadata = metadata;
      if (isError) {
        const error = classifyToolResultError(toolName, text, true);
        if (error) ref.state.error = error;
      }
      const time = (ref.item.time as Record<string, unknown>) ?? {};
      time.created = time.created ?? ts;
      time.completed = ts;
      ref.item.time = time;
    }
  }

  if (options.markDanglingToolsAsError) {
    for (const ref of toolItems.values()) {
      if (ref.state.status !== "running") continue;
      ref.state.status = "error";
      ref.state.error = { type: "aborted", message: "Tool execution was interrupted" };
    }
  }

  return out;
}

/** Last run outcome recorded in the transcript (for `Session.Info.outcome`). */
export function lastAssistantOutcome(entries: readonly SessionEntry[]): "succeeded" | "failed" | "interrupted" | undefined {
  let outcome: "succeeded" | "failed" | "interrupted" | undefined;
  for (const entry of entries as any[]) {
    if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
    if (entry.message.stopReason === "error") outcome = "failed";
    else if (entry.message.stopReason === "aborted") outcome = "interrupted";
    else if (entry.message.stopReason === "stop" || entry.message.stopReason === "length" || entry.message.stopReason === "toolUse") {
      outcome = "succeeded";
    }
  }
  return outcome;
}

export interface SessionStats {
  cost: number;
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
  created?: number;
  updated?: number;
}

export function sessionStats(entries: readonly SessionEntry[]): SessionStats {
  const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
  let cost = 0;
  let created: number | undefined;
  let updated: number | undefined;
  for (const entry of entries as any[]) {
    const entryTs = Date.parse(entry?.timestamp) || 0;
    if (entryTs) {
      if (created === undefined || entryTs < created) created = entryTs;
      if (updated === undefined || entryTs > updated) updated = entryTs;
    }
    const addUsage = (usage: unknown) => {
      if (!isRecord(usage)) return;
      tokens.input += asNumber(usage.input) ?? 0;
      tokens.output += asNumber(usage.output) ?? 0;
      tokens.reasoning += asNumber(usage.reasoning) ?? 0;
      tokens.cache.read += asNumber(usage.cacheRead) ?? 0;
      tokens.cache.write += asNumber(usage.cacheWrite) ?? 0;
      cost += usageCostTotal(usage);
    };
    if (entry?.type === "usage") {
      addUsage(entry.usage);
      continue;
    }
    if (entry?.type === "compaction" || entry?.type === "branch_summary") {
      if (entry.usage) addUsage(entry.usage);
      continue;
    }
    if (entry?.type === "message" && entry.message?.role === "assistant") {
      const usage = entry.message.usage;
      if (isRecord(usage)) addUsage(usage);
      const messageTs = asNumber(entry.message.timestamp);
      if (messageTs) {
        if (created === undefined || messageTs < created) created = messageTs;
        if (updated === undefined || messageTs > updated) updated = messageTs;
      }
    }
  }
  return { cost, tokens, created, updated };
}

export function sessionTitleFromEntries(entries: readonly SessionEntry[], name?: string): string {
  if (name && name.trim()) return makeTitle(name);
  for (const entry of entries as any[]) {
    if (entry?.type === "message" && entry.message?.role === "user") {
      const { text } = userContentToOpenCode(entry.message.content);
      if (text.trim()) return makeTitle(text);
    }
  }
  return "New session";
}

export function findAssistantMessageIdForToolCall(
  entries: readonly SessionEntry[],
  toolCallId: string,
  options: { overrides?: Record<string, string> },
): string | undefined {
  const counts = new Map<string, number>();
  for (const entry of entries as any[]) {
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message?.role === "user") {
      const ts = asNumber(message.timestamp) ?? 0;
      const base = `user:${ts}`;
      counts.set(base, (counts.get(base) ?? 0) + 1);
      continue;
    }
    if (message?.role !== "assistant") continue;
    const ts = asNumber(message.timestamp) ?? 0;
    const base = `assistant:${ts}`;
    const occurrence = counts.get(base) ?? 0;
    counts.set(base, occurrence + 1);
    const blocks = Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (isRecord(block) && block.type === "toolCall" && block.id === toolCallId) {
        return messageIdFor("assistant", ts, occurrence, options.overrides);
      }
    }
  }
  return undefined;
}

export function sanitizeAttachmentName(uri: string, name?: string): string {
  if (name && name.trim()) return name.trim();
  if (uri.startsWith("data:")) return "attachment";
  const last = uri.split(/[\\/]/).pop() ?? "attachment";
  return basename(last) || "attachment";
}
