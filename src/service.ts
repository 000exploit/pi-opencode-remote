import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { homedir, hostname as osHostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import lockfile from "proper-lockfile";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PairingService, RateLimiter, scopeForDirectory } from "./auth.ts";
import { EventHub } from "./events.ts";
import { buildQrPayload, discoverLanOrigins, type PairingQrPayload } from "./qr.ts";
import { AuthStore, InstructionStore, MessageDisplayStore, MessageIdStore, MessageMetadataStore, TOKEN_TTL_MS, type StoredPromptDisplay } from "./store.ts";
import { connectOpenTunnel, type ConnectTunnelOptions, type TunnelHandle, type TunnelState } from "./tunnel.ts";
import {
  ADAPTER_VERSION,
  DEFAULT_AGENT_ID,
  buildTranscript,
  classifyToolResultError,
  entryMessageIds,
  extractText,
  findAssistantMessageIdForToolCall,
  findEntryIdForMessageId,
  finishReason,
  lastAssistantOutcome,
  mapToolResultContent,
  messageIdFor,
  messageKey,
  normalizeVariant,
  permissionRequestForToolCall,
  sessionStats,
  sessionTitleFromEntries,
  thinkingLevelToVariant,
  toModelInfo,
  toModelRef,
  toOpenCodeTokens,
  toProviderInfo,
  toolDetailsToMetadata,
  usageCostTotal,
  userContentToOpenCode,
  type ModelLike,
  type ModelRef,
  type OpenCodeMessage,
} from "./mapping.ts";
import { HttpError, asNumber, asString, base64UrlDecode, base64UrlEncode, errorMessage, isRecord, makeTitle, randomBase64Url, sha256Hex } from "./util.ts";
import { readFile, stat } from "node:fs/promises";
import { contentTypeForPath, isStoredUpload, resolveWithinRoot, writeUploadFile } from "./files.ts";
import { PushService } from "./push.ts";
import { McpResourceManager } from "./mcp-resources.ts";
import { PtyManager, type PtyAttachment, type PtyCreateInput, type PtyInfo, type PtyUpdateInput } from "./pty.ts";
import {
  PersistentPtyManager,
  type PersistentPtyAttachment,
  type PersistentPtyCreateInput,
  type PersistentPtySnapshot,
  type PersistentPtyStreamEvent,
  type PersistentPtyUpdateInput,
} from "./persistent-pty.ts";
import { WorktreeManager, projectNotFoundError, type WorktreeCreateInput } from "./worktrees.ts";
import { SnapshotManager } from "./snapshots.ts";
import { SubagentLiveWatcher } from "./subagent-live.ts";
import {
  collectSubagentLinks,
  isSubagentToolName,
  lookupSubagentLink,
  normalizeSubagentToolInput,
  readSessionHeader,
  readSubagentSessionName,
  scanSubagentSessions,
  subagentSessionRoot,
  type SubagentLink,
} from "./subagents.ts";
import { AdapterConfigStore, parseConfiguredModel } from "./config.ts";
import { GoalProviderRegistry, createDefaultGoalProviders, type GoalState } from "./goals.ts";
import {
  PLAN_AGENT_ID,
  PLAN_DIRECTORY,
  PLAN_INSTRUCTIONS,
  agentInfo,
  evaluatePermission,
  normalizeAgentId,
  type AgentId,
} from "./agents.ts";
import {
  QuestionProviderRegistry,
  createDefaultQuestionProviders,
  type QuestionProvider,
  type QuestionProviderHost,
  type QuestionProviderPrompt,
  type QuestionSpec,
  type QuestionVerdict,
} from "./questions.ts";

export const COMMAND_NAME = "opencode-remote";
export const INTERNAL_PREFIX = "__internal";

const DEFAULT_GRACE_MS = 10_000;
const DEFAULT_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_TUNNEL_TIMEOUT_MS = 90_000;
const MAX_PROMPT_FILES = 20;
const MAX_INLINE_FILE_BYTES = 20 * 1024 * 1024;
const BACKGROUND_SHELL_INSTRUCTION =
  "You will be notified automatically when the command finishes. The notification will include the command's output. Unless the user explicitly asks otherwise, DO NOT poll for completion, even if you need the final result to continue. Repeatedly sleeping and reading or searching the output file is polling, not useful work. You may read the current output if it lets you do useful work now, but do not repeatedly check it while waiting for the command to finish. Keep working on anything that does not depend on the result. If you have nothing else to do, end your response; you will be resumed automatically when the command finishes.";

function escapeXmlAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function backgroundShellResultText(shell: { id: string; file: string }, timeoutMs?: number): string {
  const lines = [
    `Command moved to the background (shell ID: ${shell.id}).`,
    `Output is streaming to: ${shell.file}`,
  ];
  if (timeoutMs !== undefined) {
    lines.push(
      "",
      `The command did not finish within its timeout of ${timeoutMs / 1000} seconds and was moved to the background. Do not start another copy while it is running.`,
    );
  }
  lines.push("", BACKGROUND_SHELL_INSTRUCTION);
  return lines.join("\n");
}

export type RemoteMode = "local" | "lan" | "remote";

export interface StartOptions {
  mode: RemoteMode;
  port?: number;
}

export interface RunningInfo {
  mode: RemoteMode;
  host: string;
  port: number;
  startedAt: number;
  bindUrl: string;
  /** Phone-reachable advertised origins (LAN/Tailscale and/or OpenTunnel). Never loopback. */
  urls: string[];
}

export interface ServiceStatus {
  running: boolean;
  mode?: RemoteMode;
  port?: number;
  host?: string;
  bindUrl?: string;
  urls: string[];
  cwd?: string;
  sessionID?: string;
  pairedClients: number;
  subscribers: number;
  pendingPermissions: number;
  tunnel?: TunnelState;
}

export interface PiBinding {
  instanceId: number;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  cwd: string;
  sessionId: string;
  sessionFile?: string;
}

export interface RemoteServiceOptions {
  stateDir: string;
  pid?: number;
  hostname?: string;
  tmpDir?: string;
  now?: () => number;
  discoverOrigins?: (port: number) => string[];
  tunnelConnector?: (options: ConnectTunnelOptions) => Promise<TunnelHandle>;
  graceMs?: number;
  permissionTimeoutMs?: number;
  tunnelTimeoutMs?: number;
  pushFetch?: typeof fetch;
  pushRetryDelayMs?: number;
}

export interface PromptFile {
  uri: string;
  name?: string;
  mime?: string;
}

interface PendingPrompt {
  id: string;
  text: string;
  filesKey: string;
  createdAt: number;
  metadata?: Record<string, unknown>;
  content: string | Record<string, unknown>[];
  delivery: "steer" | "queue";
  sent: boolean;
}

interface StagedRevert {
  messageID: string;
  partID?: string;
}

interface ProjectMetadata {
  name?: string;
  icon?: { url?: string; override?: string; color?: string };
  commands?: { start?: string };
  created?: number;
  updated?: number;
  active?: number;
}

interface PendingFormRecord {
  id: string;
  sessionID: string;
  rawSessionId: string;
  cwd: string;
  title: string;
  metadata: Record<string, unknown>;
  fields: Record<string, unknown>[];
  questions: QuestionSpec[];
  providerId: string;
  providerInstanceId: number;
  toolCallId?: string;
  assistantMessageID?: string;
  createdAt: number;
}

interface SettledFormRecord {
  sessionID: string;
  detail: Record<string, unknown>;
}

interface ShellRecord {
  id: string;
  status: "running" | "exited" | "timeout" | "killed";
  command: string;
  cwd: string;
  shell: string;
  file: string;
  pid?: number;
  exit?: number;
  signal?: string;
  metadata: Record<string, unknown>;
  started: number;
  completed?: number;
  output: string;
  child?: ChildProcess;
  timeoutTimer?: NodeJS.Timeout;
  projectCwd: string;
  toolCallId?: string;
  messageID?: string;
  sessionID?: string;
  /** Bash tool shell moved to the background; completion sends a synthetic background-result. */
  background?: boolean;
  /** Raw output is streamed by the background-capable bash tool; progress snapshots must not overwrite it. */
  rawOutput?: boolean;
  /** Abort controller for a background-capable bash tool call (kills the process tree). */
  abort?: AbortController;
  /** Called by POST /api/session/{id}/background to promote a foreground bash tool call. */
  promote?: (reason: "user" | "timeout" | "background") => void;
  /** Completion notification already sent (e.g. shell stopped and removed). */
  notified?: boolean;
}

interface PromptHistoryEntry {
  sessionID: string;
  text: string;
  filesKey: string;
  item: Record<string, unknown>;
}

interface LiveAssistant {
  rawSessionId: string;
  sessionID: string;
  messageID: string;
  timestamp: number;
  started: boolean;
  sawUpdate: boolean;
  textOrdinals: Map<number, number>;
  textCount: number;
  reasoningOrdinals: Map<number, number>;
  reasoningCount: number;
  reasoningTexts: Map<number, string>;
  reasoningEnded: Set<number>;
  toolIds: Map<number, { id: string; name: string }>;
}

interface ToolCallContext {
  rawSessionId: string;
  sessionID: string;
  assistantMessageID: string;
  name: string;
  args?: unknown;
}

interface ToolExecInfo extends ToolCallContext {
  toolName: string;
  metadata?: Record<string, unknown>;
}

type PermissionDecision = "once" | "always" | "reject" | "abort" | "timeout";

interface PendingPermission {
  request: Record<string, unknown>;
  sessionID: string;
  rawSessionId: string;
  toolCallId: string;
  action: string;
  createdAt: number;
  settled: boolean;
  resolve: (outcome: { decision: PermissionDecision; message?: string }) => void;
  timer: NodeJS.Timeout;
  cancelDialog?: () => void;
  abortCleanup?: () => void;
}

interface PendingOp {
  operation: "new-session" | "switch-session" | "fork-session" | "navigate-tree";
  payload: Record<string, unknown>;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface StoredSessionRecord {
  active: false;
  path: string;
  info: {
    id: string;
    path: string;
    cwd: string;
    name?: string;
    parentSessionPath?: string;
    created: Date;
    modified: Date;
    messageCount: number;
    firstMessage: string;
    allMessagesText: string;
    parentID?: string;
    isSubagentChild?: boolean;
    agentOverride?: string;
  };
}

export function toOpenCodeSessionId(piSessionId: string): string {
  return piSessionId.startsWith("ses_") ? piSessionId : `ses_${piSessionId}`;
}

export function toPiSessionId(openCodeSessionId: string): string {
  return openCodeSessionId.startsWith("ses_") ? openCodeSessionId.slice(4) : openCodeSessionId;
}

export function sessionIdFromPath(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const match = /_([0-9a-f-]{36})\.jsonl$/i.exec(basename(path));
  return match?.[1];
}

function parseJsonCursor(cursor: string): Record<string, unknown> | undefined {
  const decoded = base64UrlDecode(cursor);
  if (!decoded) return undefined;
  try {
    const parsed = JSON.parse(decoded) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function encodeCursor(value: Record<string, unknown>): string {
  return base64UrlEncode(JSON.stringify(value));
}

function sameDirectory(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

function filesKeyOf(files: unknown[]): string {
  return JSON.stringify(files);
}

function attachmentLine(path: string): string {
  return `Attached file: \`${path}\``;
}

function attachmentLines(paths: string[]): Set<string> {
  return new Set(paths.map((path) => attachmentLine(path).trim()));
}

/** Strip `Attached file: \`path\`` lines for known attachments from client-facing text. */
function stripAttachmentLines(text: string, paths: string[]): string {
  if (paths.length === 0) return text;
  const lines = attachmentLines(paths);
  return text
    .split("\n")
    .filter((line) => !lines.has(line.trim()))
    .join("\n")
    .replace(/[\s\n]+$/g, "");
}

function safeAttachmentName(name: string | undefined, mime: string): string {
  const raw = name?.trim();
  const fallbackExt =
    mime === "image/png"
      ? ".png"
      : mime === "image/jpeg"
        ? ".jpg"
        : mime === "image/webp"
          ? ".webp"
          : mime === "image/gif"
            ? ".gif"
            : "";
  const base = raw && raw.length > 0 ? raw : `attachment${fallbackExt}`;
  const cleaned = base
    .replace(/[\\/]/g, "_")
    .replace(/[\u0000-\u001f\u007f]/g, "_")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return `attachment${fallbackExt}`;
  return cleaned.slice(0, 120);
}

function tokenEstimate(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

interface ContentStats {
  chars: number;
  text: string;
  images: number;
  imageBytes: number;
  reasoningChars: number;
  toolChars: number;
}

function contentStats(content: unknown): ContentStats {
  const stats: ContentStats = { chars: 0, text: "", images: 0, imageBytes: 0, reasoningChars: 0, toolChars: 0 };
  if (typeof content === "string") {
    stats.chars = content.length;
    stats.text = content;
    return stats;
  }
  if (!Array.isArray(content)) return stats;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      stats.chars += block.text.length;
      stats.text += block.text;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      stats.chars += block.thinking.length;
      stats.reasoningChars += block.thinking.length;
    } else if (block.type === "toolCall") {
      const serialized = JSON.stringify(block.arguments ?? {});
      const chars = serialized.length + String(block.name ?? "").length;
      stats.chars += chars;
      stats.toolChars += chars;
    } else if (block.type === "image") {
      stats.images += 1;
      if (typeof block.data === "string") stats.imageBytes += Math.floor((block.data.length * 3) / 4);
    } else if (block.type === "file") {
      stats.images += 1;
      const uri = asString(block.uri) ?? "";
      const comma = uri.indexOf(",");
      if (uri.startsWith("data:") && comma >= 0) stats.imageBytes += Math.floor((uri.slice(comma + 1).length * 3) / 4);
    }
  }
  return stats;
}

function projectionToLlmMessages(messages: readonly unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const raw of messages) {
    if (!isRecord(raw)) continue;
    switch (raw.role) {
      case "user":
      case "assistant":
      case "toolResult":
      case "system":
        out.push(raw);
        break;
      case "compactionSummary":
        out.push({
          role: "user",
          content: `[Compaction summary]\n${asString(raw.summary) ?? ""}`,
          timestamp: asNumber(raw.timestamp) ?? 0,
        });
        break;
      case "branchSummary":
        out.push({
          role: "user",
          content: `[Branch summary]\n${asString(raw.summary) ?? ""}`,
          timestamp: asNumber(raw.timestamp) ?? 0,
        });
        break;
      case "custom":
        out.push({
          role: "user",
          content: typeof raw.content === "string" ? raw.content : (raw.content ?? ""),
          timestamp: asNumber(raw.timestamp) ?? 0,
        });
        break;
      case "bashExecution": {
        const command = asString(raw.command) ?? "";
        const output = asString(raw.output) ?? "";
        out.push({
          role: "user",
          content: `$ ${command}${output ? `\n${output}` : ""}`,
          timestamp: asNumber(raw.timestamp) ?? 0,
        });
        break;
      }
      default:
        break;
    }
  }
  return out;
}

function sessionMatchesDirectory(info: { cwd: string }, directory: string): boolean {
  return !info.cwd || sameDirectory(info.cwd, directory);
}

function readJsonObjectFile(file: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(file)) return undefined;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function pluginManifestForPath(path: string): Record<string, unknown> | undefined {
  try {
    const info = statSync(path);
    if (info.isDirectory()) return readJsonObjectFile(join(path, "package.json"));
    if (info.isFile()) return readJsonObjectFile(join(dirname(path), "package.json"));
  } catch {
    // Missing or inaccessible plugin path.
  }
  return undefined;
}

function pluginIdFromLocalPath(path: string): string {
  const name = asString(pluginManifestForPath(path)?.name)?.trim();
  if (name) return name;
  try {
    if (statSync(path).isFile()) {
      const file = basename(path);
      return file.replace(/\.(?:[cm]?[jt]sx?)$/i, "") || file;
    }
  } catch {
    // Fall through to the basename.
  }
  return basename(path) || path;
}

function expandHomePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function resolveLocalPluginPath(value: string, cwd: string, agentDir: string): string {
  const expanded = expandHomePath(value);
  if (isAbsolute(expanded)) return resolve(expanded);
  const candidates = [join(cwd, ".pi", expanded), join(agentDir, expanded), resolve(cwd, expanded)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate);
  }
  return resolve(cwd, expanded);
}

const PACKAGE_SOURCE_PREFIXES = ["npm:", "git:", "github:", "http:", "https:", "ssh:"];

function isPiPackageSource(value: string): boolean {
  return PACKAGE_SOURCE_PREFIXES.some((prefix) => value.startsWith(prefix));
}

function npmPackageName(target: string): string | undefined {
  if (!target.startsWith("npm:")) return undefined;
  const spec = target.slice("npm:".length).trim();
  const match = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
  return match?.[1] ?? spec;
}

function packageIdFromTarget(target: string): string {
  const npmName = npmPackageName(target);
  if (npmName) return npmName;
  const cleaned = target
    .replace(/^(?:git\+|github:)/, "")
    .replace(/\.git(?:\/)?$/, "")
    .replace(/\/+$/, "");
  const segment = cleaned.split(/[\/:]/).filter(Boolean).pop();
  return segment || target;
}

function installedPackageDir(target: string, cwd: string, agentDir: string): string | undefined {
  const npmName = npmPackageName(target);
  if (!npmName) return undefined;
  for (const candidate of [
    join(cwd, ".pi", "npm", "node_modules", npmName),
    join(agentDir, "npm", "node_modules", npmName),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export class RemoteService {
  readonly stateDir: string;
  readonly auth: AuthStore;
  readonly messageIds: MessageIdStore;
  readonly messageMetadata: MessageMetadataStore;
  readonly messageDisplay: MessageDisplayStore;
  readonly instructions: InstructionStore;
  readonly pairing: PairingService;
  readonly rateLimiter: RateLimiter;
  readonly events: EventHub;
  readonly push: PushService;
  readonly configStore: AdapterConfigStore;
  private readonly mcpResourceManager = new McpResourceManager();
  private readonly ptyManager: PtyManager;
  private readonly persistentPtyManager: PersistentPtyManager;
  private readonly worktreeManager: WorktreeManager;
  private readonly snapshots: SnapshotManager;
  private readonly subagentLive: SubagentLiveWatcher;
  readonly pid: number;
  readonly hostname: string;
  readonly tmpDir: string;
  readonly version = ADAPTER_VERSION;

  private readonly now: () => number;
  private readonly discoverOrigins: (port: number) => string[];
  private readonly tunnelConnector: (options: ConnectTunnelOptions) => Promise<TunnelHandle>;
  private readonly graceMs: number;
  private readonly permissionTimeoutMs: number;
  private readonly tunnelTimeoutMs: number;

  private readonly instances = new Map<number, { pi: ExtensionAPI }>();
  private binding: PiBinding | null = null;
  private graceTimer: NodeJS.Timeout | undefined;

  private server: Server | undefined;
  private tunnel: TunnelHandle | undefined;
  private running: RunningInfo | undefined;

  private readonly pendingOps = new Map<string, PendingOp>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly alwaysAllowed = new Map<string, Set<string>>();
  private readonly savedPermissions = new Map<
    string,
    { id: string; action: string; resource: string; createdAt: number; updatedAt: number }[]
  >();
  private readonly shells = new Map<string, ShellRecord>();
  private readonly toolShells = new Map<string, string>();
  private readonly rejectedToolCalls = new Map<string, string>();
  private readonly promptHistory = new Map<string, PromptHistoryEntry>();
  private readonly pendingPrompts = new Map<string, PendingPrompt[]>();
  private readonly pendingForms = new Map<string, PendingFormRecord>();
  private readonly settledForms = new Map<string, SettledFormRecord>();
  private readonly formSubmissions = new Set<string>();
  private readonly questionRegistries = new Map<number, { registry: QuestionProviderRegistry; detach: () => void }>();
  private readonly resumeAfterAbort = new Set<string>();
  private readonly runHadStep = new Map<string, boolean>();
  private readonly sessionAgents = new Map<string, AgentId>();
  private readonly goalRegistry = new GoalProviderRegistry(createDefaultGoalProviders());
  private readonly goalSnapshots = new Map<string, string>();
  private readonly installedGoalCommands = new WeakSet<object>();
  private readonly inboxItems = new Map<string, Map<string, Record<string, unknown>>>();
  private readonly live = new Map<string, LiveAssistant>();
  private readonly toolContexts = new Map<string, ToolCallContext>();
  private readonly toolExec = new Map<string, ToolExecInfo>();
  private readonly busyStart = new Map<string, number>();
  private readonly idleAt = new Map<string, number>();
  private readonly viewedAt = new Map<string, number>();
  private readonly archivedAt = new Map<string, number>();
  private readonly lastOutcome = new Map<string, "succeeded" | "failed" | "interrupted">();
  private readonly lastRunError = new Map<string, { type: string; message: string }>();
  private readonly projectIds = new Map<string, string>();
  private readonly projectDirs = new Map<string, string>();
  private readonly gitRepoCache = new Map<string, { worktreeRoot: string; mainRoot: string } | null>();
  private readonly projectMeta = new Map<string, ProjectMetadata>();
  private readonly pendingMoves = new Map<string, { directory: string; projectID?: string; subpath?: string }>();
  private readonly movingRawIds = new Set<string>();
  /** Token scopes accepted by this running server instance (initial cwd + directories switched into). */
  private readonly acceptedScopes = new Set<string>();
  private readonly stagedReverts = new Map<string, StagedRevert>();
  private readonly forkBoundaries = new Map<
    string,
    { parentID: string; boundary: { type: "before" | "through"; messageID: string } }
  >();
  private readonly activeCompactions = new Map<
    string,
    { id: string; createdAt: number; reason: "manual" | "auto"; model?: ModelRef }
  >();

  constructor(options: RemoteServiceOptions) {
    this.stateDir = options.stateDir;
    this.auth = new AuthStore(options.stateDir);
    this.messageIds = new MessageIdStore(options.stateDir);
    this.messageMetadata = new MessageMetadataStore(options.stateDir);
    this.messageDisplay = new MessageDisplayStore(options.stateDir);
    this.instructions = new InstructionStore(options.stateDir);
    this.now = options.now ?? Date.now;
    this.pid = options.pid ?? process.pid;
    this.hostname = options.hostname ?? osHostname();
    this.tmpDir = options.tmpDir ?? tmpdir();
    this.discoverOrigins = options.discoverOrigins ?? ((port) => discoverLanOrigins(port));
    this.tunnelConnector = options.tunnelConnector ?? connectOpenTunnel;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.permissionTimeoutMs = options.permissionTimeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.tunnelTimeoutMs = options.tunnelTimeoutMs ?? DEFAULT_TUNNEL_TIMEOUT_MS;
    this.pairing = new PairingService(this.auth, { now: this.now });
    this.rateLimiter = new RateLimiter(this.now);
    this.events = new EventHub({ directory: () => this.binding?.cwd, now: this.now });
    this.snapshots = new SnapshotManager(options.stateDir, this.now);
    this.subagentLive = new SubagentLiveWatcher(
      (type, data, directory) => this.events.publish(type, data, { directory }),
      this.now,
    );
    this.ptyManager = new PtyManager(
      (type, data, directory) => this.events.publish(type, data, { directory }),
      this.now,
    );
    this.persistentPtyManager = new PersistentPtyManager(
      (type, data, directory) => this.events.publish(type, data, { directory }),
      this.now,
    );
    this.worktreeManager = new WorktreeManager(
      options.stateDir,
      this.now,
      (projectID) => {
        const canonical = this.projectDirs.get(projectID) ?? this.binding?.cwd;
        this.events.publish("worktree.updated", { projectID }, canonical ? { directory: canonical } : {});
      },
    );
    this.configStore = new AdapterConfigStore(options.stateDir);
    this.push = new PushService({
      stateDir: options.stateDir,
      now: this.now,
      ...(options.pushFetch ? { fetchImpl: options.pushFetch } : {}),
      ...(options.pushRetryDelayMs !== undefined ? { retryDelayMs: options.pushRetryDelayMs } : {}),
    });
    this.loadProjectDirs();
    this.loadProjectMeta();
    for (const { projectID, directory } of this.worktreeManager.registeredDirectories()) {
      this.projectIds.set(resolve(directory), projectID);
    }
    this.loadSavedPermissions();
    this.loadArchivedSessions();
  }

  private projectDirsFile(): string {
    return join(this.stateDir, "projects.json");
  }

  private loadProjectDirs(): void {
    try {
      const raw = JSON.parse(readFileSync(this.projectDirsFile(), "utf8")) as unknown;
      if (!isRecord(raw)) return;
      for (const [id, directory] of Object.entries(raw)) {
        if (typeof directory === "string" && directory) {
          this.projectDirs.set(id, directory);
          this.projectIds.set(directory, id);
        }
      }
    } catch {
      // No saved project directory mapping yet.
    }
  }

  private saveProjectDirs(): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      writeFileSync(this.projectDirsFile(), JSON.stringify(Object.fromEntries(this.projectDirs), null, 2), "utf8");
    } catch {
      // Remembering directories across restarts is best effort.
    }
  }

  private projectMetaFile(): string {
    return join(this.stateDir, "project-meta.json");
  }

  private loadProjectMeta(): void {
    try {
      const file = this.projectMetaFile();
      if (!existsSync(file)) return;
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!isRecord(raw) || !isRecord(raw.projects)) return;
      for (const [projectID, value] of Object.entries(raw.projects)) {
        if (!projectID || !isRecord(value)) continue;
        const meta: ProjectMetadata = {};
        if (typeof value.name === "string" && value.name) meta.name = value.name;
        if (isRecord(value.icon)) {
          const icon: { url?: string; override?: string; color?: string } = {};
          if (typeof value.icon.url === "string" && value.icon.url) icon.url = value.icon.url;
          if (typeof value.icon.override === "string" && value.icon.override) icon.override = value.icon.override;
          if (typeof value.icon.color === "string" && value.icon.color) icon.color = value.icon.color;
          if (Object.keys(icon).length > 0) meta.icon = icon;
        }
        if (isRecord(value.commands) && typeof value.commands.start === "string" && value.commands.start) {
          meta.commands = { start: value.commands.start };
        }
        const created = asNumber(value.created);
        const updated = asNumber(value.updated);
        const active = asNumber(value.active);
        if (created !== undefined) meta.created = created;
        if (updated !== undefined) meta.updated = updated;
        if (active !== undefined) meta.active = active;
        if (Object.keys(meta).length > 0) this.projectMeta.set(projectID, meta);
      }
    } catch {
      // Ignore unreadable project metadata.
    }
  }

  private saveProjectMeta(): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const temp = `${this.projectMetaFile()}.${randomBase64Url(6)}.tmp`;
      writeFileSync(temp, JSON.stringify({ version: 1, projects: Object.fromEntries(this.projectMeta) }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(temp, this.projectMetaFile());
    } catch {
      // Persistence is best effort.
    }
  }

  private projectInfo(projectID: string): Record<string, unknown> {
    const canonical = this.projectDirs.get(projectID);
    if (!canonical) throw projectNotFoundError(projectID);
    const meta = this.projectMeta.get(projectID);
    const started = meta?.created ?? this.running?.startedAt ?? this.now();
    const icon =
      meta?.icon && Object.keys(meta.icon).length > 0 ? { ...meta.icon } : undefined;
    return {
      id: projectID,
      canonical,
      name: meta?.name ?? (basename(canonical) || canonical),
      ...(existsSync(join(canonical, ".git")) ? { vcs: "git" } : {}),
      ...(icon ? { icon } : {}),
      ...(meta?.commands?.start ? { commands: { start: meta.commands.start } } : {}),
      time: {
        created: started,
        updated: meta?.updated ?? this.now(),
        active: meta?.active ?? this.now(),
      },
      sandboxes: [],
    };
  }

  updateProject(projectID: string, body: unknown): Record<string, unknown> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    let canonical = this.projectDirs.get(projectID);
    if (!canonical) throw projectNotFoundError(projectID);
    const meta: ProjectMetadata = { ...(this.projectMeta.get(projectID) ?? {}) };
    if (body.canonical !== undefined) {
      const requested = asString(body.canonical)?.trim();
      if (!requested) throw new HttpError(400, "InvalidRequestError", "canonical must be a directory path");
      const resolved = this.resolveExistingDirectory(requested);
      canonical = resolved;
      this.projectDirs.set(projectID, resolved);
      this.projectIds.set(resolved, projectID);
      this.saveProjectDirs();
      this.worktreeManager.registerProject(projectID, resolved);
    }
    if (body.name !== undefined) {
      if (body.name === null) meta.name = undefined;
      else if (typeof body.name === "string") meta.name = body.name.trim() || undefined;
      else throw new HttpError(400, "InvalidRequestError", "name must be a string");
    }
    if (body.icon !== undefined) {
      if (body.icon === null) {
        meta.icon = undefined;
      } else {
        if (!isRecord(body.icon)) throw new HttpError(400, "InvalidRequestError", "icon must be an object");
        const icon: { url?: string; override?: string; color?: string } = {};
        for (const field of ["url", "override", "color"] as const) {
          const value = body.icon[field];
          if (value === undefined || value === null) continue;
          if (typeof value !== "string") {
            throw new HttpError(400, "InvalidRequestError", `icon.${field} must be a string`);
          }
          if (value) icon[field] = value;
        }
        meta.icon = Object.keys(icon).length > 0 ? icon : undefined;
      }
    }
    if (body.commands !== undefined) {
      if (body.commands === null) {
        meta.commands = undefined;
      } else {
        if (!isRecord(body.commands)) {
          throw new HttpError(400, "InvalidRequestError", "commands must be an object");
        }
        if (body.commands.start !== undefined && body.commands.start !== null) {
          if (typeof body.commands.start !== "string") {
            throw new HttpError(400, "InvalidRequestError", "commands.start must be a string");
          }
          const start = body.commands.start;
          meta.commands = start ? { start } : undefined;
        }
      }
    }
    const now = this.now();
    if (meta.created === undefined) meta.created = now;
    meta.updated = now;
    if (meta.active === undefined) meta.active = now;
    this.projectMeta.set(projectID, meta);
    this.saveProjectMeta();
    const info = this.projectInfo(projectID);
    this.events.publish("project.updated", info, canonical ? { directory: canonical } : {});
    return info;
  }

  private savedPermissionsFile(): string {
    return join(this.stateDir, "permissions.json");
  }

  private loadSavedPermissions(): void {
    try {
      if (!existsSync(this.savedPermissionsFile())) return;
      const raw = JSON.parse(readFileSync(this.savedPermissionsFile(), "utf8")) as unknown;
      if (!isRecord(raw)) return;
      const sessions = isRecord(raw.sessions) ? raw.sessions : undefined;
      if (!sessions) return;
      for (const [rawSessionId, list] of Object.entries(sessions)) {
        if (!Array.isArray(list)) continue;
        const entries: { id: string; action: string; resource: string; createdAt: number; updatedAt: number }[] = [];
        for (const item of list) {
          if (!isRecord(item)) continue;
          const id = asString(item.id);
          const action = asString(item.action);
          const resource = asString(item.resource);
          if (!id || !action || !resource) continue;
          entries.push({
            id,
            action,
            resource,
            createdAt: asNumber(item.createdAt) ?? this.now(),
            updatedAt: asNumber(item.updatedAt) ?? this.now(),
          });
        }
        if (entries.length > 0) this.savedPermissions.set(rawSessionId, entries);
      }
    } catch {
      // Ignore unreadable saved permissions.
    }
  }

  private saveSavedPermissions(): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const temp = `${this.savedPermissionsFile()}.${randomBase64Url(6)}.tmp`;
      const sessions: Record<string, unknown[]> = {};
      for (const [rawSessionId, entries] of this.savedPermissions) sessions[rawSessionId] = entries;
      writeFileSync(temp, JSON.stringify({ version: 2, sessions }, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(temp, this.savedPermissionsFile());
      try {
        chmodSync(this.savedPermissionsFile(), 0o600);
      } catch {
        // Best effort.
      }
    } catch {
      // Persistence is best effort.
    }
  }

  private archivedFile(): string {
    return join(this.stateDir, "archived.json");
  }

  private loadArchivedSessions(): void {
    try {
      const file = this.archivedFile();
      if (!existsSync(file)) return;
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!isRecord(raw) || !isRecord(raw.sessions)) return;
      for (const [rawSessionId, value] of Object.entries(raw.sessions)) {
        const timestamp = asNumber(value);
        if (rawSessionId && timestamp !== undefined && timestamp >= 0) this.archivedAt.set(rawSessionId, timestamp);
      }
    } catch {
      // Ignore unreadable archive state.
    }
  }

  private saveArchivedSessions(): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const temp = `${this.archivedFile()}.${randomBase64Url(6)}.tmp`;
      writeFileSync(temp, JSON.stringify({ version: 1, sessions: Object.fromEntries(this.archivedAt) }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(temp, this.archivedFile());
      try {
        chmodSync(this.archivedFile(), 0o600);
      } catch {
        // Best effort.
      }
    } catch {
      // Persistence is best effort.
    }
  }

  private startStateFile(): string {
    return join(this.stateDir, "server.json");
  }

  private saveStartState(info: { mode: RemoteMode; port: number }): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const temp = `${this.startStateFile()}.${randomBase64Url(6)}.tmp`;
      writeFileSync(temp, JSON.stringify({ version: 1, mode: info.mode, port: info.port }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(temp, this.startStateFile());
    } catch {
      // Best effort.
    }
  }

  private clearStartState(): void {
    try {
      if (existsSync(this.startStateFile())) unlinkSync(this.startStateFile());
    } catch {
      // Best effort.
    }
  }

  savedStartOptions(): StartOptions | undefined {
    if (!this.configStore.autoStartEnabled()) return undefined;
    try {
      if (!existsSync(this.startStateFile())) return undefined;
      const parsed = JSON.parse(readFileSync(this.startStateFile(), "utf8")) as unknown;
      if (!isRecord(parsed)) return undefined;
      const mode = parsed.mode;
      if (mode !== "local" && mode !== "lan" && mode !== "remote") return undefined;
      const port = asNumber(parsed.port);
      if (port === undefined || port < 1 || port > 65535 || !Number.isInteger(port)) return undefined;
      return { mode, port };
    } catch {
      return undefined;
    }
  }

  configFilePath(): string {
    return join(this.stateDir, "config.json");
  }

  patchConfig(body: unknown): void {
    try {
      this.configStore.patch(body);
    } catch (error) {
      throw new HttpError(400, "InvalidRequestError", errorMessage(error));
    }
  }

  private permissionOptions() {
    const planAllowedCommands = this.configStore.planAllowedCommands();
    const buildPermissions = this.configStore.agentPermissions("build");
    const planPermissions = this.configStore.agentPermissions("plan");
    return {
      permissions: {
        ...(buildPermissions ? { build: buildPermissions } : {}),
        ...(planPermissions ? { plan: planPermissions } : {}),
      },
      ...(planAllowedCommands !== undefined ? { planAllowedCommands } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle / binding
  // ---------------------------------------------------------------------------

  registerInstance(instanceId: number, pi: ExtensionAPI): void {
    this.instances.set(instanceId, { pi });
  }

  currentBinding(): PiBinding | null {
    return this.binding;
  }

  requireBinding(): PiBinding {
    if (!this.binding) {
      throw new HttpError(503, "ServiceUnavailableError", "The Pi session is not attached yet");
    }
    return this.binding;
  }

  onSessionStart(
    instanceId: number,
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    event: { reason?: string },
  ): void {
    if (!this.instances.has(instanceId)) this.instances.set(instanceId, { pi });
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    this.lastKnownCwd = ctx.cwd;
    this.projectId(ctx.cwd);
    this.acceptedScopes.add(scopeForDirectory(ctx.cwd));
    this.binding = {
      instanceId,
      pi,
      ctx,
      cwd: ctx.cwd,
      sessionId,
      sessionFile: ctx.sessionManager.getSessionFile(),
    };
    this.subagentLive.setParentSession(this.binding.sessionFile);
    this.syncGoalForBinding(this.binding, false);
    if (event.reason === "new") {
      this.publishSessionCreated(this.binding);
    }
  }

  async onSessionShutdown(instanceId: number, event: { reason?: string }): Promise<void> {
    const binding = this.binding;
    if (!binding || binding.instanceId !== instanceId) {
      this.instances.delete(instanceId);
      return;
    }
    const rawId = binding.sessionId;
    // Any permission waiters for this session are being torn down with the runtime.
    for (const pending of [...this.pendingPermissions.values()]) {
      if (pending.rawSessionId === rawId) this.settlePermission(pending, "abort");
    }
    this.clearLiveSession(rawId);
    await this.cancelPendingFormsForSession(rawId);
    this.goalSnapshots.delete(rawId);
    if (!this.movingRawIds.has(rawId)) {
      this.pendingPrompts.delete(rawId);
      this.inboxItems.delete(rawId);
    }
    this.binding = null;
    this.instances.delete(instanceId);

    if (event.reason === "quit") {
      await this.stop("shutdown");
      return;
    }
    // Session replacement or reload: keep the HTTP server/tunnel alive and wait for the
    // fresh extension instance to attach on session_start.
    if (this.running) {
      if (this.graceTimer) clearTimeout(this.graceTimer);
      this.graceTimer = setTimeout(() => {
        this.graceTimer = undefined;
        if (!this.binding) void this.stop("detached");
      }, this.graceMs);
      this.graceTimer.unref?.();
    }
  }

  touch(instanceId: number, ctx: ExtensionContext): void {
    if (this.binding && this.binding.instanceId === instanceId) {
      this.binding.ctx = ctx;
      this.binding.cwd = ctx.cwd;
      this.lastKnownCwd = ctx.cwd;
      const file = ctx.sessionManager.getSessionFile();
      if (file) {
        this.binding.sessionFile = file;
        this.subagentLive.setParentSession(file);
      }
    }
  }

  private publishSessionCreated(binding: PiBinding): void {
    const info = this.buildActiveSessionInfo(binding);
    this.events.publish(
      "session.created",
      {
        sessionID: info.id,
        projectID: info.projectID,
        location: info.location,
        title: info.title,
        agent: this.agentForBinding(binding),
        version: this.version,
        ...(info.model ? { model: info.model } : {}),
      },
      { directory: binding.cwd },
    );
  }

  private clearLiveSession(rawId: string): void {
    this.live.delete(rawId);
    this.busyStart.delete(rawId);
    for (const [id, ctx] of this.toolContexts) {
      if (ctx.rawSessionId === rawId) this.toolContexts.delete(id);
    }
    for (const [id, info] of this.toolExec) {
      if (info.rawSessionId === rawId) this.toolExec.delete(id);
    }
  }

  // ---------------------------------------------------------------------------
  // Start / stop / status
  // ---------------------------------------------------------------------------

  isRunning(): boolean {
    return Boolean(this.running);
  }

  runningInfo(): RunningInfo | undefined {
    return this.running;
  }

  async providerAvailability(ctx: ExtensionContext): Promise<string[]> {
    const available: string[] = [];
    const registry = ctx.modelRegistry as unknown as {
      getProviderAuth?: (provider: string) => Promise<unknown>;
    };
    if (!registry || typeof registry.getProviderAuth !== "function") return available;
    for (const provider of ["opencode", "opencode-go"]) {
      try {
        const auth = await registry.getProviderAuth(provider);
        if (auth) available.push(provider);
      } catch {
        // A provider with no usable credential resolves to undefined or throws; treat both as unavailable.
      }
    }
    return available;
  }

  async checkProviderGate(ctx: ExtensionContext): Promise<{ ok: boolean; providers: string[] }> {
    const providers = await this.providerAvailability(ctx);
    return { ok: providers.length > 0, providers };
  }

  async start(options: StartOptions): Promise<RunningInfo> {
    const binding = this.requireBinding();
    if (this.running) return this.running;

    const gate = await this.checkProviderGate(binding.ctx);
    if (!gate.ok) {
      throw new HttpError(
        403,
        "ProviderNotConfiguredError",
        "No OpenCode provider credential is configured in Pi. Run /login opencode or /login opencode-go first (or set OPENCODE_API_KEY).",
      );
    }

    const mode = options.mode;
    const requestedPort = options.port ?? 4096;
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
      throw new HttpError(400, "InvalidRequestError", "Port must be an integer between 1 and 65535");
    }
    const host = mode === "lan" || mode === "remote" ? "0.0.0.0" : "127.0.0.1";

    const { createHttpServer } = await import("./server.ts");
    const server = createHttpServer(this);
    const port = await new Promise<number>((resolvePort, rejectPort) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.removeListener("listening", onListening);
        if (error.code === "EADDRINUSE") {
          rejectPort(new HttpError(409, "PortInUseError", `Port ${requestedPort} is already in use. Stop the other process or pass --port <n>.`));
        } else {
          rejectPort(new HttpError(500, "ListenError", `Could not start the HTTP listener: ${error.message}`));
        }
      };
      const onListening = () => {
        server.removeListener("error", onError);
        const address = server.address();
        if (address && typeof address === "object") resolvePort(address.port);
        else rejectPort(new HttpError(500, "ListenError", "HTTP listener has no address"));
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(requestedPort, host);
    });

    const bindUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;
    let urls: string[] = [];
    if (mode === "lan" || mode === "remote") {
      urls = this.discoverOrigins(port);
    }

    let tunnel: TunnelHandle | undefined;
    if (mode === "remote") {
      const target = `127.0.0.1:${port}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("OpenTunnel connection timed out")), this.tunnelTimeoutMs);
      timer.unref?.();
      try {
        tunnel = await this.tunnelConnector({
          target,
          signal: controller.signal,
          onState: () => undefined,
        });
        const tunnelState = tunnel.state();
        if (!tunnelState.url) {
          throw new Error("OpenTunnel connected without a public URL");
        }
        urls = [...urls, tunnelState.url];
      } catch (error) {
        if (tunnel) {
          try {
            await tunnel.close();
          } catch {
            // Ignore cleanup failure.
          }
        }
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
          server.closeAllConnections?.();
        });
        throw new HttpError(
          502,
          "TunnelUnavailableError",
          `Remote mode is unavailable: ${errorMessage(error)}. No listener was left open.`,
        );
      } finally {
        clearTimeout(timer);
      }
    }

    urls = [...new Set(urls)];
    this.server = server;
    this.tunnel = tunnel;
    this.running = {
      mode,
      host,
      port,
      startedAt: this.now(),
      bindUrl,
      urls,
    };
    this.subagentLive.setParentSession(this.binding?.sessionFile);
    this.subagentLive.start();
    this.saveStartState({ mode, port });
    return this.running;
  }

  async stop(reason = "command"): Promise<void> {
    if (this.graceTimer) {
      clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
    for (const pending of [...this.pendingPermissions.values()]) this.settlePermission(pending, "abort");
    for (const [token, op] of [...this.pendingOps]) {
      clearTimeout(op.timer);
      op.reject(new HttpError(503, "ServiceStoppedError", "Remote service stopped"));
      this.pendingOps.delete(token);
    }
    this.pairing.clear();
    this.rateLimiter.clear();
    this.events.closeAll();

    const tunnel = this.tunnel;
    this.tunnel = undefined;
    if (tunnel) {
      try {
        await tunnel.close();
      } catch {
        // Best effort.
      }
    }

    const server = this.server;
    this.server = undefined;
    this.running = undefined;
    if (server) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      });
    }

    if (reason === "command" || reason === "reset" || reason === "test") this.clearStartState();
    this.pendingPrompts.clear();
    this.clearAllPendingForms();
    this.inboxItems.clear();
    this.promptHistory.clear();
    this.snapshots.resetActive();
    this.subagentLive.stop();
    this.pendingMoves.clear();
    this.movingRawIds.clear();
    this.alwaysAllowed.clear();
    this.rejectedToolCalls.clear();
    this.toolContexts.clear();
    this.toolExec.clear();
    this.live.clear();
    this.busyStart.clear();
    this.lastRunError.clear();
    this.activeCompactions.clear();
    for (const record of this.shells.values()) {
      if (record.timeoutTimer) clearTimeout(record.timeoutTimer);
      try {
        if (record.status === "running") {
          if (record.abort) record.abort.abort();
          else record.child?.kill("SIGTERM");
        }
      } catch {
        // Already gone.
      }
    }
    this.shells.clear();
    this.toolShells.clear();
    await this.ptyManager.closeAll();
    await this.persistentPtyManager.closeAll();
    await this.mcpResourceManager.closeAll();
    void reason;
  }

  rotateTokens(): void {
    this.auth.rotate();
    for (const pending of [...this.pendingPermissions.values()]) this.settlePermission(pending, "abort");
    this.events.closeAll();
  }

  status(): ServiceStatus {
    const binding = this.binding;
    return {
      running: Boolean(this.running),
      mode: this.running?.mode,
      port: this.running?.port,
      host: this.running?.host,
      bindUrl: this.running?.bindUrl,
      urls: this.running?.urls ?? [],
      cwd: binding?.cwd,
      sessionID: binding ? toOpenCodeSessionId(binding.sessionId) : undefined,
      pairedClients: binding
        ? this.acceptedScopes.size > 0
          ? [...this.acceptedScopes].reduce((total, scope) => total + this.auth.countValid(scope, this.now()), 0)
          : this.auth.countValid(scopeForDirectory(binding.cwd), this.now())
        : 0,
      subscribers: this.events.subscriberCount(),
      pendingPermissions: this.pendingPermissions.size,
      tunnel: this.tunnel?.state(),
    };
  }

  statusReport(): string {
    const status = this.status();
    if (!status.running) {
      const providersLine = status.cwd ? "Run /opencode-remote remote|lan|local to start." : "";
      return ["OpenCode Remote: stopped", providersLine].filter(Boolean).join("\n");
    }
    const lines = [
      "OpenCode Remote: running",
      `Mode: ${status.mode}`,
      `Listening: ${status.host}:${status.port} (${status.bindUrl})`,
      `Phone URLs: ${status.urls.length > 0 ? status.urls.join(", ") : "(none — local mode is loopback only; use /opencode-remote lan or remote for phone pairing)"}`,
      `Project: ${status.cwd ?? "?"}`,
      `Session: ${status.sessionID ?? "?"}`,
      `Paired clients: ${status.pairedClients}`,
      `SSE subscribers: ${status.subscribers}`,
      `Pending permissions: ${status.pendingPermissions}`,
      "Models: all available Pi models",
    ];
    if (status.mode === "remote") {
      const tunnel = status.tunnel;
      lines.push(
        `OpenTunnel: ${tunnel?.phase ?? "unknown"}${tunnel?.url ? ` (${tunnel.url})` : ""}${tunnel?.lastError ? ` — ${tunnel.lastError}` : ""}`,
      );
    }
    return lines.join("\n");
  }

  createPairing(): { code: string; expires_in: number; urls: string[]; payload: PairingQrPayload; expiresAt: number } {
    const binding = this.requireBinding();
    if (!this.running) throw new HttpError(409, "NotRunningError", "OpenCode Remote is not running");
    const { code, expires_in } = this.pairing.create(scopeForDirectory(binding.cwd));
    const payload = buildQrPayload(code, this.running.urls);
    return {
      code,
      expires_in,
      urls: payload.urls,
      payload,
      expiresAt: this.now() + expires_in * 1000,
    };
  }

  redeemPairing(code: string): string {
    const binding = this.requireBinding();
    const token = this.pairing.redeem(code, scopeForDirectory(binding.cwd));
    if (!token) {
      throw new HttpError(401, "UnauthorizedError", "Invalid, expired, or already-used pairing code");
    }
    return token;
  }

  verifyToken(token: string): boolean {
    const binding = this.binding;
    if (!binding) {
      return false;
    }
    const current = scopeForDirectory(binding.cwd);
    if (this.auth.verifyToken(token, current, this.now())) return true;
    for (const scope of this.acceptedScopes) {
      if (scope !== current && this.auth.verifyToken(token, scope, this.now())) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Internal command dispatch (session replacement)
  // ---------------------------------------------------------------------------

  async dispatchInternal(
    operation: "new-session" | "switch-session" | "fork-session" | "navigate-tree",
    payload: Record<string, unknown> = {},
  ): Promise<any> {
    const binding = this.requireBinding();
    let commandName = COMMAND_NAME;
    try {
      const commands = binding.pi.getCommands();
      const found = commands.find((command) => command.name === COMMAND_NAME || command.name.startsWith(`${COMMAND_NAME}:`));
      if (!found) {
        throw new HttpError(503, "InternalCommandUnavailableError", "The /opencode-remote command is not registered in this Pi session");
      }
      commandName = found.name;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "InternalCommandUnavailableError", "Could not inspect Pi commands");
    }

    const token = randomBase64Url(12);
    const promise = new Promise<any>((resolveOp, rejectOp) => {
      const timer = setTimeout(() => {
        this.pendingOps.delete(token);
        rejectOp(new HttpError(504, "InternalCommandTimeoutError", `Pi did not complete ${operation} in time`));
      }, 30_000);
      timer.unref?.();
      this.pendingOps.set(token, { operation, payload, resolve: resolveOp, reject: rejectOp, timer });
    });

    try {
      binding.pi.sendUserMessage(`/${commandName} ${INTERNAL_PREFIX} ${token}`, { expandPromptTemplates: true });
    } catch (error) {
      const op = this.pendingOps.get(token);
      if (op) clearTimeout(op.timer);
      this.pendingOps.delete(token);
      throw new HttpError(500, "InternalCommandError", `Could not dispatch ${operation}: ${errorMessage(error)}`);
    }
    return promise;
  }

  /** Called from the extension command handler for internal session operations. */
  async handleInternalCommand(token: string, ctx: ExtensionCommandContext): Promise<boolean> {
    const op = this.pendingOps.get(token);
    if (!op) return false;
    clearTimeout(op.timer);
    this.pendingOps.delete(token);
    try {
      if (op.operation === "new-session") {
        const parentSession = asString(op.payload.parentSession);
        const requestedCwd = asString(op.payload.cwd);
        if (requestedCwd && !sameDirectory(requestedCwd, ctx.cwd)) {
          // Pi's newSession() stays in the runtime cwd. To open a session in another
          // directory, seed a fresh session file there and switch the Pi runtime to it;
          // switchSession recreates the cwd-bound tools/services in the new folder.
          const target = this.resolveExistingDirectory(requestedCwd);
          const manager = SessionManager.create(target);
          const sessionPath = manager.getSessionFile();
          const header = manager.getHeader();
          if (!sessionPath || !header) throw new Error("Could not create a session file in the requested directory");
          mkdirSync(dirname(sessionPath), { recursive: true });
          writeFileSync(sessionPath, `${JSON.stringify(header)}\n`, { encoding: "utf8", flag: "wx" });
          const result = await (ctx.switchSession as any)(sessionPath, { cwdOverride: target });
          if (result?.cancelled) {
            try {
              rmSync(sessionPath, { force: true });
            } catch {
              // Best effort.
            }
            op.reject(new HttpError(409, "SessionCancelledError", "Session creation was cancelled by a Pi hook"));
          } else {
            op.resolve(undefined);
          }
        } else {
          const result = await ctx.newSession(parentSession ? { parentSession } : {});
          if (result?.cancelled) {
            op.reject(new HttpError(409, "SessionCancelledError", "Session creation was cancelled by a Pi hook"));
          } else {
            op.resolve(undefined);
          }
        }
      } else if (op.operation === "fork-session") {
        const entryId = asString(op.payload.entryId);
        if (!entryId) throw new Error("Missing fork entry ID");
        const position = op.payload.position === "at" ? "at" : "before";
        const result = await ctx.fork(entryId, { position });
        if (result?.cancelled) {
          op.reject(new HttpError(409, "SessionCancelledError", "Session fork was cancelled by a Pi hook"));
        } else {
          op.resolve(result);
        }
      } else if (op.operation === "navigate-tree") {
        const targetId = asString(op.payload.targetId);
        if (!targetId) throw new Error("Missing tree target ID");
        const result = await ctx.navigateTree(targetId, { summarize: false });
        if (result?.cancelled) {
          op.reject(new HttpError(409, "SessionCancelledError", "Session tree navigation was cancelled by a Pi hook"));
        } else {
          op.resolve(result);
        }
      } else {
        const path = asString(op.payload.path);
        if (!path) throw new Error("Missing session path");
        const result = await ctx.switchSession(path, {});
        if (result?.cancelled) {
          op.reject(new HttpError(409, "SessionCancelledError", "Session switch was cancelled by a Pi hook"));
        } else {
          op.resolve(undefined);
        }
      }
    } catch (error) {
      op.reject(error instanceof HttpError ? error : new HttpError(500, "InternalCommandError", errorMessage(error)));
    }
    return true;
  }

  // ---------------------------------------------------------------------------
  // Project / location / session metadata
  // ---------------------------------------------------------------------------

  private gitRepoInfo(cwd: string): { worktreeRoot: string; mainRoot: string } | undefined {
    const normalized = resolve(cwd);
    const cached = this.gitRepoCache.get(normalized);
    if (cached !== undefined) return cached ?? undefined;
    let info: { worktreeRoot: string; mainRoot: string } | undefined;
    let current = normalized;
    while (true) {
      const dotGit = join(current, ".git");
      if (existsSync(dotGit)) {
        try {
          const stat = statSync(dotGit);
          if (stat.isDirectory()) {
            info = { worktreeRoot: current, mainRoot: current };
          } else if (stat.isFile()) {
            const text = readFileSync(dotGit, "utf8");
            const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
            if (match?.[1]) {
              const gitDir = resolve(current, match[1]);
              const linked = /^(.*)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.exec(gitDir);
              info = linked?.[1]
                ? { worktreeRoot: current, mainRoot: resolve(linked[1]) }
                : { worktreeRoot: current, mainRoot: current };
            } else {
              info = { worktreeRoot: current, mainRoot: current };
            }
          }
        } catch {
          // Treat an unreadable .git marker as no repository.
        }
        break;
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
    this.gitRepoCache.set(normalized, info ?? null);
    return info;
  }

  private findProjectIdByDirectory(directory: string): string | undefined {
    const normalized = resolve(directory);
    for (const [id, candidate] of this.projectDirs) {
      if (resolve(candidate) === normalized) return id;
    }
    return undefined;
  }

  private resolveProject(cwd: string): { id: string; directory: string; canonical: string } {
    const normalized = resolve(cwd);
    const git = this.gitRepoInfo(normalized);
    const directory = git?.worktreeRoot ?? normalized;
    const canonical = git?.mainRoot ?? directory;
    let id =
      this.projectIds.get(canonical) ??
      this.projectIds.get(directory) ??
      this.findProjectIdByDirectory(canonical) ??
      this.findProjectIdByDirectory(directory);
    if (!id) id = sha256Hex(canonical).slice(0, 40);
    let changed = false;
    for (const key of [normalized, directory, canonical]) {
      if (this.projectIds.get(key) !== id) {
        this.projectIds.set(key, id);
        changed = true;
      }
    }
    if (this.projectDirs.get(id) !== canonical) {
      this.projectDirs.set(id, canonical);
      changed = true;
    }
    if (changed) this.saveProjectDirs();
    this.worktreeManager.registerProject(id, canonical);
    return { id, directory, canonical };
  }

  projectId(cwd: string): string {
    return this.resolveProject(cwd).id;
  }

  private projectDirectories(projectID: string): string[] {
    const directories = new Set<string>();
    const canonical = this.projectDirs.get(projectID);
    if (canonical) directories.add(resolve(canonical));
    for (const entry of this.worktreeManager.entries(projectID)) directories.add(resolve(entry.directory));
    for (const [directory, id] of this.projectIds) {
      if (id === projectID) directories.add(resolve(directory));
    }
    return [...directories];
  }

  private allKnownDirectories(): string[] {
    const directories = new Set<string>();
    for (const directory of this.projectIds.keys()) directories.add(resolve(directory));
    for (const directory of this.projectDirs.values()) directories.add(resolve(directory));
    for (const directory of this.worktreeManager.allDirectories()) directories.add(resolve(directory));
    if (this.binding?.cwd) directories.add(resolve(this.binding.cwd));
    return [...directories];
  }

  private resolveExistingDirectory(directory: string): string {
    let candidate = directory.trim();
    if (candidate === "~") candidate = homedir();
    else if (candidate.startsWith("~/")) candidate = join(homedir(), candidate.slice(2));
    if (!candidate) throw new HttpError(404, "LocationNotFoundError", `Location not found: ${directory}`);
    const resolved = resolve(candidate);
    try {
      if (!statSync(resolved).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new HttpError(404, "LocationNotFoundError", `Location not found: ${resolved}`);
    }
    return resolved;
  }

  private agentFromEntries(entries: readonly SessionEntry[]): AgentId {
    let agent: AgentId = "build";
    for (const entry of entries as any[]) {
      if (entry?.type !== "custom" || entry.customType !== "opencode-agent-switched" || !isRecord(entry.data)) continue;
      const next = normalizeAgentId(entry.data.agent);
      if (next) agent = next;
    }
    return agent;
  }

  agentForBinding(binding: PiBinding): AgentId {
    const rawId = binding.sessionId;
    const cached = this.sessionAgents.get(rawId);
    if (cached) return cached;
    let agent: AgentId = "build";
    try {
      agent = this.agentFromEntries(binding.ctx.sessionManager.getBranch() as SessionEntry[]);
    } catch {
      agent = "build";
    }
    this.sessionAgents.set(rawId, agent);
    return agent;
  }

  private agentForContext(ctx: ExtensionContext): AgentId {
    try {
      const rawId = ctx.sessionManager.getSessionId();
      const cached = this.sessionAgents.get(rawId);
      if (cached) return cached;
      const agent = this.agentFromEntries(ctx.sessionManager.getBranch() as SessionEntry[]);
      this.sessionAgents.set(rawId, agent);
      return agent;
    } catch {
      return "build";
    }
  }

  /** Additions for Pi's system prompt for the active OpenCode-style agent mode. */
  agentModeInstructions(ctx: ExtensionContext): string {
    return this.agentForContext(ctx) === PLAN_AGENT_ID ? PLAN_INSTRUCTIONS : "";
  }

  private applyAgentMode(
    binding: PiBinding,
    agent: AgentId,
    options: { record: boolean; previous?: AgentId; publish?: boolean; initial?: boolean },
  ): void {
    const rawId = binding.sessionId;
    this.sessionAgents.set(rawId, agent);
    if (agent === PLAN_AGENT_ID) {
      try {
        mkdirSync(PLAN_DIRECTORY, { recursive: true });
      } catch {
        // Plan notes directory is best effort.
      }
    }
    if (options.record) {
      try {
        binding.pi.appendEntry("opencode-agent-switched", {
          id: `msg_${randomBase64Url(12)}`,
          agent,
          ...(options.previous ? { previous: options.previous } : {}),
          timestamp: this.now(),
          ...(options.initial ? { initial: true } : {}),
        });
      } catch {
        // Agent state still applies in memory even if Pi cannot append an entry.
      }
    }
    if (options.publish) {
      this.events.publish(
        "session.agent.selected",
        {
          sessionID: toOpenCodeSessionId(rawId),
          agent,
          ...(options.previous ? { previous: options.previous } : {}),
        },
        { directory: binding.cwd },
      );
    }
  }

  async switchAgent(sessionID: string, body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be an object");
    const agent = normalizeAgentId(body.agent);
    if (!agent) throw new HttpError(400, "InvalidRequestError", `Unknown agent: ${String(body.agent)}`);
    const binding = await this.ensureActiveSession(sessionID);
    const previous = this.agentForBinding(binding);
    if (agent === previous) return;
    this.applyAgentMode(binding, agent, { record: true, previous, publish: true });
  }

  extensionInstructions(): string {
    return [
      "Pi OpenCode Remote is active (OpenCode Mobile bridge).",
      "Agents: build (tools allowed; .env reads ask) and plan (read-only; shell asks unless allowlisted).",
      `Adapter config: ${this.configFilePath()} (JSON keys: agents.<build|plan>.model = \"provider/model#variant\", agents.<id>.permissions = [{action,resource,effect}], plan.allowedCommands = [patterns], autoStart = boolean); PATCH /api/experimental/config updates it.`,
      "Goals: /goal <objective> | pause | resume | clear. Structured questions use ask_user_question / form routes.",
    ].join(" ");
  }

  ensureGoalCommand(pi: ExtensionAPI): void {
    if (this.installedGoalCommands.has(pi as object)) return;
    let commands: any[] = [];
    try {
      commands = pi.getCommands() as unknown as any[];
    } catch {
      return;
    }
    if (commands.some((command) => command?.name === "goal")) return;
    const provider = this.goalRegistry.systemProvider();
    if (!provider?.installCommand) return;
    provider.installCommand(pi, { syncGoal: (ctx) => this.syncGoalForContext(ctx) });
    this.installedGoalCommands.add(pi as object);
  }

  private recordGoalSnapshot(rawId: string, goal: GoalState | null, cwd: string, publish: boolean): void {
    const key = JSON.stringify(goal ?? null);
    const previous = this.goalSnapshots.get(rawId);
    if (previous === key) return;
    this.goalSnapshots.set(rawId, key);
    if (!publish) return;
    this.events.publish(
      "rpc.opencode.goal.changed",
      { sessionID: toOpenCodeSessionId(rawId), goal: goal ?? null },
      { directory: cwd },
    );
  }

  syncGoalForBinding(binding: PiBinding, publish = true): void {
    try {
      const entries = binding.ctx.sessionManager.getBranch() as unknown[];
      this.recordGoalSnapshot(binding.sessionId, this.goalRegistry.read(entries), binding.cwd, publish);
    } catch {
      // Goal sync is best effort.
    }
  }

  private syncGoalForContext(ctx: ExtensionContext): void {
    try {
      const rawId = ctx.sessionManager.getSessionId();
      const entries = ctx.sessionManager.getBranch() as unknown[];
      this.recordGoalSnapshot(rawId, this.goalRegistry.read(entries), ctx.cwd, true);
    } catch {
      // Goal sync is best effort.
    }
  }

  private scheduleGoalSync(binding: PiBinding): void {
    const timer = setTimeout(() => this.syncGoalForBinding(binding), 25);
    timer.unref?.();
  }

  async getGoalRpc(sessionID: string): Promise<Record<string, unknown>> {
    const rawId = toPiSessionId(sessionID);
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    let entries: unknown[] = [];
    let cwd = this.binding?.cwd ?? process.cwd();
    if (record.active) {
      entries = record.binding.ctx.sessionManager.getBranch() as unknown[];
      cwd = record.binding.cwd;
    } else {
      cwd = record.info.cwd ?? cwd;
      try {
        entries = SessionManager.open(record.path).getBranch() as unknown[];
      } catch {
        entries = [];
      }
    }
    const goal = this.goalRegistry.read(entries);
    this.recordGoalSnapshot(rawId, goal, cwd, true);
    return { output: goal ?? null };
  }

  currentModelRef(binding: PiBinding): ModelRef | undefined {
    const model = binding.ctx.model as unknown as ModelLike | undefined;
    if (!model) return undefined;
    return toModelRef(model, thinkingLevelToVariant(binding.ctx.thinkingLevel));
  }

  /**
   * Resolve a request location. Omitted location means the active Pi project directory.
   * An explicit existing directory is accepted so the phone can browse the server and
   * open sessions in other folders (the Pi runtime is switched there on session create).
   */
  assertLocation(directory: string | undefined): string {
    const binding = this.requireBinding();
    if (!directory) return binding.cwd;
    return this.resolveExistingDirectory(directory);
  }

  getLocation(directory?: string): Record<string, unknown> {
    const fallback = resolve(homedir());
    let cwd: string;
    if (directory) cwd = this.assertLocation(directory);
    else {
      try {
        if (!statSync(fallback).isDirectory()) throw new Error("not a directory");
        cwd = fallback;
      } catch {
        cwd = this.requireBinding().cwd;
      }
    }
    const project = this.resolveProject(cwd);
    return {
      directory: cwd,
      project: { id: project.id, directory: project.directory, canonical: project.canonical },
    };
  }

  listProjects(archived?: boolean): Record<string, unknown>[] {
    const binding = this.requireBinding();
    if (archived === true) return [];
    const results: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const candidate of [binding.cwd, ...this.projectDirs.values()]) {
      const project = this.resolveProject(candidate);
      if (seen.has(project.id)) continue;
      seen.add(project.id);
      let isDirectory = false;
      try {
        isDirectory = statSync(project.canonical).isDirectory();
      } catch {
        isDirectory = false;
      }
      if (!isDirectory) continue;
      results.push(this.projectInfo(project.id));
    }
    return results;
  }

  buildActiveSessionInfo(binding: PiBinding): Record<string, unknown> {
    const sm = binding.ctx.sessionManager;
    const entries = sm.getBranch() as SessionEntry[];
    const stats = sessionStats(entries);
    const rawId = sm.getSessionId();
    const header = sm.getHeader();
    const headerTs = header?.timestamp ? Date.parse(header.timestamp) : undefined;
    const created = stats.created ?? headerTs ?? this.now();
    const updated = stats.updated ?? this.now();
    const time: Record<string, number> = { created, updated };
    const busy = this.busyStart.get(rawId);
    if (busy !== undefined) time.busy = busy;
    const idle = this.idleAt.get(rawId);
    if (idle !== undefined) time.idle = idle;
    const id = toOpenCodeSessionId(rawId);
    const viewed = this.viewedAt.get(id);
    if (viewed !== undefined) time.viewed = viewed;
    const archived = this.archivedAt.get(rawId);
    if (archived !== undefined) time.archived = archived;

    const info: Record<string, unknown> = {
      id,
      projectID: this.projectId(binding.cwd),
      title: sessionTitleFromEntries(entries, sm.getSessionName()),
      version: this.version,
      agent: this.agentForBinding(binding),
      cost: stats.cost,
      tokens: stats.tokens,
      time,
      location: { directory: binding.cwd },
    };
    const model = this.currentModelRef(binding);
    if (model) info.model = model;
    const outcome = this.lastOutcome.get(rawId) ?? lastAssistantOutcome(entries);
    if (outcome) info.outcome = outcome;
    const revert = this.stagedReverts.get(rawId);
    if (revert) info.revert = { ...revert };
    const parentId = sessionIdFromPath(header?.parentSession);
    if (parentId) {
      const known = this.forkBoundaries.get(rawId);
      info.fork = {
        sessionID: toOpenCodeSessionId(parentId),
        ...(known ? { boundary: known.boundary } : {}),
      };
    }
    return info;
  }

  private storedSessionInfo(item: StoredSessionRecord["info"], cwd: string): Record<string, unknown> {
    const time: Record<string, number> = { created: item.created.getTime(), updated: item.modified.getTime() };
    const archived = this.archivedAt.get(item.id);
    if (archived !== undefined) time.archived = archived;
    const isChild = item.isSubagentChild === true;
    const info: Record<string, unknown> = {
      id: toOpenCodeSessionId(item.id),
      projectID: this.projectId(cwd),
      title: makeTitle(item.name || item.firstMessage),
      version: this.version,
      agent: isChild ? (item.agentOverride ?? "general") : (this.sessionAgents.get(item.id) ?? DEFAULT_AGENT_ID),
      time,
      location: { directory: cwd },
    };
    if (isChild && item.parentID) info.parentID = item.parentID;
    const revert = this.stagedReverts.get(item.id);
    if (revert) info.revert = { ...revert };
    if (!isChild) {
      const parentId = sessionIdFromPath(item.parentSessionPath);
      if (parentId) {
        const known = this.forkBoundaries.get(item.id);
        info.fork = {
          sessionID: toOpenCodeSessionId(parentId),
          ...(known ? { boundary: known.boundary } : {}),
        };
      }
    }
    return info;
  }

  private parentEntriesForRecord(record: { active: true; binding: PiBinding } | StoredSessionRecord): unknown[] {
    if (record.active) {
      try {
        return record.binding.ctx.sessionManager.getBranch() as unknown[];
      } catch {
        return [];
      }
    }
    try {
      return SessionManager.open(record.path).getBranch() as unknown[];
    } catch {
      return [];
    }
  }

  private buildSubagentRecord(
    path: string,
    parentFile: string,
    link: SubagentLink | undefined,
  ): StoredSessionRecord | undefined {
    const header = readSessionHeader(path);
    if (!header) return undefined;
    let entries: SessionEntry[] = [];
    let sessionName: string | undefined = readSubagentSessionName(path);
    try {
      const sm = SessionManager.open(path);
      entries = sm.getBranch() as SessionEntry[];
      sessionName = sm.getSessionName() ?? sessionName;
    } catch {
      // Header-only or partially written child sessions still show up.
    }
    const stats = sessionStats(entries);
    const headerTs = header.timestamp ? Date.parse(header.timestamp) : undefined;
    let mtime = Date.now();
    try {
      mtime = statSync(path).mtimeMs;
    } catch {
      // Ignore stat failures.
    }
    const created = stats.created ?? headerTs ?? mtime;
    const updated = stats.updated ?? mtime;
    const parentRawId = sessionIdFromPath(parentFile) ?? readSessionHeader(parentFile)?.id ?? basename(parentFile, ".jsonl");
    const description = link?.description?.trim();
    const fallbackTitle = sessionName || sessionTitleFromEntries(entries, undefined) || "Subagent";
    const title = description || fallbackTitle;
    const derivedAgent = sessionName && /^[A-Za-z0-9._-]+:/.test(sessionName) ? sessionName.split(":")[0] : undefined;
    const agent = link?.agent || derivedAgent || "general";
    const cwd = header.cwd || this.requireBinding().cwd;
    return {
      active: false,
      path,
      info: {
        id: header.id,
        path,
        cwd,
        name: title,
        parentSessionPath: header.parentSession,
        created: new Date(created),
        modified: new Date(updated),
        messageCount: entries.filter((entry: any) => entry?.type === "message").length,
        firstMessage: title,
        allMessagesText: "",
        parentID: toOpenCodeSessionId(parentRawId),
        isSubagentChild: true,
        agentOverride: agent,
      },
    };
  }

  private subagentChildrenForParent(
    parentRawId: string,
    parentFile: string,
    parentEntries: readonly unknown[],
    cwd: string,
  ): StoredSessionRecord[] {
    const links = collectSubagentLinks(parentEntries, cwd);
    const childFiles = new Map<string, { path: string; header: ReturnType<typeof readSessionHeader> }>();
    for (const child of scanSubagentSessions(parentFile)) {
      childFiles.set(resolve(child.path), { path: child.path, header: child.header });
    }
    const parentResolved = resolve(parentFile);
    for (const link of links) {
      if (!link.path) continue;
      const resolved = resolve(link.path);
      if (childFiles.has(resolved)) continue;
      const header = readSessionHeader(resolved);
      if (!header?.parentSession || resolve(header.parentSession) !== parentResolved) continue;
      childFiles.set(resolved, { path: resolved, header });
    }
    const records: StoredSessionRecord[] = [];
    for (const { path, header } of childFiles.values()) {
      if (!header?.id) continue;
      const link = lookupSubagentLink(links, path, header.id);
      const record = this.buildSubagentRecord(path, parentFile, link);
      if (record) records.push(record);
    }
    return records;
  }

  private findSubagentChildRecord(rawId: string): StoredSessionRecord | undefined {
    const binding = this.binding;
    const parentFiles = new Set<string>();
    const activeFile = binding?.sessionFile ?? binding?.ctx.sessionManager.getSessionFile();
    if (activeFile) parentFiles.add(resolve(activeFile));
    for (const directory of this.allKnownDirectories()) {
      try {
        const sessionDir = SessionManager.create(directory).getSessionDir();
        if (!existsSync(sessionDir)) continue;
        for (const entry of readdirSync(sessionDir)) {
          if (!entry.endsWith(".jsonl")) continue;
          const candidate = join(sessionDir, entry);
          if (existsSync(subagentSessionRoot(candidate))) parentFiles.add(resolve(candidate));
        }
      } catch {
        // Session dir discovery is best effort.
      }
    }
    for (const parentFile of parentFiles) {
      const children = scanSubagentSessions(parentFile);
      const found = children.find((child) => child.header.id === rawId);
      if (!found) continue;
      let links: SubagentLink[] = [];
      let cwd = readSessionHeader(parentFile)?.cwd || this.binding?.cwd || process.cwd();
      try {
        const entries = SessionManager.open(parentFile).getBranch() as unknown[];
        links = collectSubagentLinks(entries, cwd);
      } catch {
        links = [];
      }
      const link = lookupSubagentLink(links, found.path, rawId);
      const record = this.buildSubagentRecord(found.path, parentFile, link);
      if (record) return record;
    }
    return undefined;
  }

  private async listStoredSessions(cwd: string): Promise<StoredSessionRecord["info"][]> {
    try {
      const sessions = await SessionManager.list(cwd);
      return sessions;
    } catch {
      return [];
    }
  }

  private async findStoredSession(rawId: string): Promise<{ active: true; binding: PiBinding } | StoredSessionRecord | undefined> {
    const binding = this.binding;
    if (binding && binding.sessionId === rawId) return { active: true, binding };
    const candidates = new Set<string>();
    if (binding?.cwd) candidates.add(resolve(binding.cwd));
    if (this.lastKnownCwd) candidates.add(resolve(this.lastKnownCwd));
    for (const directory of this.allKnownDirectories()) candidates.add(resolve(directory));
    for (const cwd of candidates) {
      try {
        if (!statSync(cwd).isDirectory()) continue;
      } catch {
        continue;
      }
      const list = await this.listStoredSessions(cwd);
      const found = list.find((item) => item.id === rawId);
      if (found) return { active: false, path: found.path, info: found };
    }
    try {
      const all = await SessionManager.listAll();
      const found = all.find((item) => item.id === rawId);
      if (found) return { active: false, path: found.path, info: found };
    } catch {
      // Session discovery is best effort.
    }
    return this.findSubagentChildRecord(rawId);
  }

  private lastKnownCwd: string | undefined;

  private rememberCwd(): string {
    const cwd = this.requireBinding().cwd;
    this.lastKnownCwd = cwd;
    return cwd;
  }

  async listSessions(params: {
    limit?: number;
    order?: string;
    search?: string;
    parentID?: string;
    archived?: boolean;
    directory?: string;
    project?: string;
    subpath?: string;
    cursor?: string;
  }): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const cwd = this.rememberCwd();
    const limit = Math.min(Math.max(Math.trunc(params.limit ?? 50), 1), 200);
    let offset = 0;
    let order = params.order === "asc" ? "asc" : "desc";
    let search = params.search;
    let parentID = params.parentID;
    let archived = params.archived;

    if (params.cursor) {
      const decoded = parseJsonCursor(params.cursor);
      if (!decoded || typeof decoded.o !== "number" || decoded.o < 0) {
        throw new HttpError(400, "InvalidCursorError", "Invalid cursor");
      }
      offset = Math.trunc(decoded.o);
      if (typeof decoded.order === "string" && (decoded.order === "asc" || decoded.order === "desc")) order = decoded.order;
      if (typeof decoded.search === "string") search = decoded.search;
      if (typeof decoded.parentID === "string") parentID = decoded.parentID;
      if (typeof decoded.archived === "boolean") archived = decoded.archived;
    }

    let targetDirectories: string[];
    if (params.directory) {
      try {
        targetDirectories = [this.assertLocation(params.directory)];
      } catch {
        return { data: [], cursor: {} };
      }
    } else if (params.project) {
      if (!this.projectDirs.has(params.project) && !this.worktreeManager.isKnownProject(params.project)) {
        return { data: [], cursor: {} };
      }
      targetDirectories = this.projectDirectories(params.project);
    } else {
      targetDirectories = [resolve(cwd)];
    }

    const activeId = toOpenCodeSessionId(binding.sessionId);
    const rows: Record<string, unknown>[] = [];
    const seenRows = new Set<string>();
    for (const targetCwd of targetDirectories) {
      let exists = false;
      try {
        exists = statSync(targetCwd).isDirectory();
      } catch {
        exists = false;
      }
      if (!exists) continue;
      const activeMatches = sameDirectory(binding.cwd, targetCwd);
      if (activeMatches) {
        const info = this.buildActiveSessionInfo(binding);
        const id = String(info.id);
        if (!seenRows.has(id)) {
          seenRows.add(id);
          rows.push(info);
        }
      }
      const stored = await this.listStoredSessions(targetCwd);
      for (const item of stored) {
        if (activeMatches && item.id === binding.sessionId) continue;
        if (!sessionMatchesDirectory(item, targetCwd)) continue;
        const info = this.storedSessionInfo(item, targetCwd);
        const id = String(info.id);
        if (seenRows.has(id)) continue;
        seenRows.add(id);
        rows.push(info);
      }
    }

    if (parentID !== undefined && parentID !== "null" && parentID !== "root") {
      const parentRawId = toPiSessionId(parentID);
      const parentRecord = await this.findStoredSession(parentRawId);
      if (parentRecord) {
        const parentFile = parentRecord.active
          ? (parentRecord.binding.sessionFile ?? parentRecord.binding.ctx.sessionManager.getSessionFile())
          : parentRecord.path;
        if (parentFile) {
          const parentCwd = parentRecord.active
            ? parentRecord.binding.cwd
            : parentRecord.info.cwd || cwd;
          for (const child of this.subagentChildrenForParent(
            parentRawId,
            parentFile,
            this.parentEntriesForRecord(parentRecord),
            parentCwd,
          )) {
            const info = this.storedSessionInfo(child.info, child.info.cwd || parentCwd);
            const id = String(info.id);
            if (seenRows.has(id)) continue;
            seenRows.add(id);
            rows.push(info);
          }
        }
      }
    }

    let filtered = rows;
    if (search && search.trim()) {
      const needle = search.trim().toLowerCase();
      filtered = filtered.filter((row) => String(row.title ?? "").toLowerCase().includes(needle));
    }
    if (parentID !== undefined) {
      if (parentID === "null" || parentID === "root") {
        filtered = filtered.filter((row) => !row.parentID);
      } else {
        const wanted = toOpenCodeSessionId(toPiSessionId(parentID));
        filtered = filtered.filter((row) => row.parentID === wanted);
      }
    }
    if (archived === true) {
      filtered = filtered.filter((row) => (row.time as Record<string, number> | undefined)?.archived !== undefined);
    } else if (archived === false) {
      filtered = filtered.filter((row) => (row.time as Record<string, number> | undefined)?.archived === undefined);
    }

    filtered.sort((a, b) => {
      const ta = Number((a.time as Record<string, number> | undefined)?.updated ?? 0);
      const tb = Number((b.time as Record<string, number> | undefined)?.updated ?? 0);
      return order === "asc" ? ta - tb : tb - ta;
    });

    const page = filtered.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const cursor: Record<string, string> = {};
    if (nextOffset < filtered.length) {
      cursor.next = encodeCursor({
        o: nextOffset,
        order,
        ...(search ? { search } : {}),
        ...(parentID !== undefined ? { parentID } : {}),
        ...(archived !== undefined ? { archived } : {}),
      });
    }
    if (offset > 0) {
      cursor.previous = encodeCursor({
        o: Math.max(0, offset - limit),
        order,
        ...(search ? { search } : {}),
        ...(parentID !== undefined ? { parentID } : {}),
        ...(archived !== undefined ? { archived } : {}),
      });
    }
    void activeId;
    return { data: page, cursor };
  }

  async getSession(sessionID: string): Promise<Record<string, unknown>> {
    const rawId = toPiSessionId(sessionID);
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    if (record.active) return { data: this.buildActiveSessionInfo(record.binding) };
    const info = this.storedSessionInfo(record.info, record.info.cwd || this.rememberCwd());
    try {
      const sm = SessionManager.open(record.path);
      const entries = sm.getBranch() as SessionEntry[];
      const stats = sessionStats(entries);
      info.cost = stats.cost;
      info.tokens = stats.tokens;
      const outcome = lastAssistantOutcome(entries);
      if (outcome) info.outcome = outcome;
      let model: ModelRef | undefined;
      for (const entry of entries as any[]) {
        if (entry?.type === "model_change" && entry.provider && entry.modelId) {
          model = { id: String(entry.modelId), providerID: String(entry.provider) };
        }
      }
      if (model) info.model = model;
    } catch {
      // Metadata from SessionManager.list is still valid if opening the file fails.
    }
    return { data: info };
  }

  private async createChildSession(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const parentID = asString(body.parentID)?.trim();
    if (!parentID) throw new HttpError(400, "InvalidRequestError", "parentID must be a non-empty string");
    const parentRawId = toPiSessionId(parentID);
    const parent = await this.findStoredSession(parentRawId);
    if (!parent) throw new HttpError(404, "SessionNotFoundError", "Parent session not found");
    const parentFile = parent.active
      ? (parent.binding.sessionFile ?? parent.binding.ctx.sessionManager.getSessionFile())
      : parent.path;
    if (!parentFile || !existsSync(parentFile)) {
      throw new HttpError(409, "SessionNotPersistedError", "Parent session is not persisted yet");
    }
    const parentCwd = parent.active
      ? parent.binding.cwd
      : parent.info.cwd || this.requireBinding().cwd;
    let agent: string | undefined;
    if (body.agent !== undefined && body.agent !== null) {
      const value = asString(body.agent)?.trim();
      if (!value) throw new HttpError(400, "InvalidRequestError", "agent must be a non-empty string");
      agent = value;
    }
    const title = asString(body.title)?.trim();
    const childId = randomUUID();
    const timestamp = new Date(this.now()).toISOString();
    const parentResolved = resolve(parentFile);
    const directory = join(
      subagentSessionRoot(parentResolved),
      `manual-${childId.slice(0, 8)}`,
      "run-0",
    );
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "session.jsonl");
    const lines = [
      JSON.stringify({
        type: "session",
        version: 3,
        id: childId,
        timestamp,
        cwd: parentCwd,
        parentSession: parentResolved,
      }),
    ];
    if (title) {
      lines.push(
        JSON.stringify({
          type: "session_info",
          id: `si_${randomBase64Url(6)}`,
          parentId: null,
          timestamp,
          name: title,
        }),
      );
    }
    writeFileSync(path, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    const record = this.buildSubagentRecord(path, parentResolved, {
      ...(title ? { description: title } : {}),
      ...(agent ? { agent } : {}),
    });
    if (!record) throw new HttpError(500, "InternalError", "Could not create child session file");
    return { data: this.storedSessionInfo(record.info, parentCwd) };
  }

  async createSession(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const requestedId = asString(body.id);
    if (requestedId) {
      const raw = toPiSessionId(requestedId);
      const existing = await this.findStoredSession(raw);
      if (existing) {
        if (existing.active) return { data: this.buildActiveSessionInfo(existing.binding) };
        return this.getSession(requestedId);
      }
    }
    if (body.parentID !== undefined && body.parentID !== null) {
      return this.createChildSession(body);
    }
    let requestedAgent: AgentId | undefined;
    if (body.agent !== undefined) {
      requestedAgent = normalizeAgentId(body.agent);
      if (!requestedAgent) throw new HttpError(400, "InvalidRequestError", `Unknown agent: ${String(body.agent)}`);
    }
    const location = isRecord(body.location) ? asString(body.location.directory) : undefined;
    const targetCwd = location ? this.assertLocation(location) : binding.cwd;
    const switchedDirectory = !sameDirectory(targetCwd, binding.cwd);
    let model: ModelLike | undefined;
    let modelVariant: string | undefined;
    if (body.model !== undefined) {
      const ref = this.parseModelRef(body.model);
      model = await this.findSelectableModel(binding, ref.providerID, ref.id);
      if (!model) throw new HttpError(400, "InvalidRequestError", "Unknown or unavailable model");
      if (ref.variant !== undefined) {
        modelVariant = normalizeVariant(ref.variant);
        if (!modelVariant) throw new HttpError(400, "InvalidRequestError", "Unknown model variant");
      }
    }

    await this.dispatchInternal("new-session", switchedDirectory ? { cwd: targetCwd } : {});
    const fresh = this.requireBinding();
    if (requestedAgent && requestedAgent !== this.agentForBinding(fresh)) {
      this.applyAgentMode(fresh, requestedAgent, { record: true, initial: true });
    }
    if (switchedDirectory) this.publishSessionCreated(fresh);
    const title = asString(body.title);
    if (title && title.trim()) {
      try {
        fresh.pi.setSessionName(title.trim());
      } catch {
        // A title is best effort; the session itself exists.
      }
    }
    if (model) {
      const ok = await fresh.pi.setModel(model as any);
      if (!ok) {
        throw new HttpError(409, "ModelAuthError", "Authentication is not configured for the requested model");
      }
      if (modelVariant) fresh.pi.setThinkingLevel(modelVariant as any);
    }
    return { data: this.buildActiveSessionInfo(this.requireBinding()) };
  }

  async updateSession(sessionID: string, body: Record<string, unknown>): Promise<void> {
    const title = body.title;
    if (title !== undefined && typeof title !== "string") {
      throw new HttpError(400, "InvalidRequestError", "title must be a string");
    }
    const archived = body.archived;
    if (archived !== undefined && typeof archived !== "boolean") {
      throw new HttpError(400, "InvalidRequestError", "archived must be a boolean");
    }
    const rawId = toPiSessionId(sessionID);
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    if (title === undefined && archived === undefined) return;
    const openCodeId = toOpenCodeSessionId(rawId);
    const directory = record.active ? record.binding.cwd : record.info.cwd || this.requireBinding().cwd;
    if (title !== undefined) {
      if (record.active) {
        record.binding.pi.setSessionName(title);
      } else {
        const sm = SessionManager.open(record.path);
        sm.appendSessionInfo(title);
        this.events.publish(
          "session.renamed",
          { sessionID: openCodeId, title: makeTitle(title) },
          { directory },
        );
      }
    }
    if (archived !== undefined) {
      const currentlyArchived = this.archivedAt.has(rawId);
      if (archived && !currentlyArchived) {
        this.archivedAt.set(rawId, this.now());
        this.saveArchivedSessions();
        this.events.publish("session.archived", { sessionID: openCodeId }, { directory });
      } else if (!archived && currentlyArchived) {
        this.archivedAt.delete(rawId);
        this.saveArchivedSessions();
        this.events.publish("session.unarchived", { sessionID: openCodeId }, { directory });
      }
    }
  }

  async deleteSession(sessionID: string): Promise<void> {
    const rawId = toPiSessionId(sessionID);
    const binding = this.requireBinding();
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    const cwd = binding.cwd;
    if (record.active) {
      if (!record.binding.ctx.isIdle()) {
        throw new HttpError(409, "SessionBusyError", "Session is running; interrupt it before deleting");
      }
      const file = record.binding.sessionFile ?? record.binding.ctx.sessionManager.getSessionFile();
      await this.dispatchInternal("new-session");
      if (file && existsSync(file)) {
        try {
          unlinkSync(file);
        } catch {
          // The session is gone from Pi's view even if the file could not be removed.
        }
      }
    } else if (existsSync(record.path)) {
      try {
        unlinkSync(record.path);
      } catch (error) {
        throw new HttpError(500, "DeleteSessionError", `Could not delete session file: ${errorMessage(error)}`);
      }
    }
    this.stagedReverts.delete(rawId);
    this.pendingMoves.delete(rawId);
    this.snapshots.removeSession(rawId);
    const openCodeId = toOpenCodeSessionId(rawId);
    this.persistentPtyManager.removeSession(openCodeId);
    this.persistentPtyManager.removeSession(rawId);
    if (this.archivedAt.delete(rawId)) this.saveArchivedSessions();
    this.events.publish("session.deleted", { sessionID: openCodeId }, { directory: cwd });
  }

  private movedSubpath(destination: string, canonical: string): string | undefined {
    const rel = relative(canonical, destination).replace(/\\/g, "/");
    if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return rel;
  }

  private moveSessionFile(rawId: string, sourcePath: string, targetCwd: string): string {
    const raw = readFileSync(sourcePath, "utf8");
    const newline = raw.indexOf("\n");
    const firstLine = newline >= 0 ? raw.slice(0, newline) : raw;
    let header: unknown;
    try {
      header = JSON.parse(firstLine);
    } catch {
      throw new HttpError(500, "SessionMoveError", `Session file is not valid JSONL: ${sourcePath}`);
    }
    if (!isRecord(header) || header.type !== "session") {
      throw new HttpError(500, "SessionMoveError", `Session file has no session header: ${sourcePath}`);
    }
    const rest = newline >= 0 ? raw.slice(newline + 1) : "";
    const content = `${JSON.stringify({ ...header, cwd: targetCwd })}\n${rest}`;
    const targetDir = SessionManager.create(targetCwd).getSessionDir();
    mkdirSync(targetDir, { recursive: true });
    const targetPath = join(targetDir, basename(sourcePath));
    let mode = 0o600;
    try {
      mode = statSync(sourcePath).mode & 0o777;
    } catch {
      mode = 0o600;
    }
    if (resolve(targetPath) === resolve(sourcePath)) {
      const temp = join(targetDir, `.${basename(sourcePath)}.${randomBase64Url(4)}.tmp`);
      writeFileSync(temp, content, { encoding: "utf8", mode });
      renameSync(temp, targetPath);
      return targetPath;
    }
    if (existsSync(targetPath)) {
      throw new HttpError(409, "ConflictError", `Session file already exists at destination: ${targetPath}`);
    }
    const temp = join(targetDir, `.${basename(sourcePath)}.${randomBase64Url(4)}.tmp`);
    writeFileSync(temp, content, { encoding: "utf8", mode });
    renameSync(temp, targetPath);
    try {
      unlinkSync(sourcePath);
    } catch {
      // The destination copy is complete; the source is best-effort cleanup.
    }
    void rawId;
    return targetPath;
  }

  private createEmptySessionFile(targetCwd: string, rawId: string): string {
    const manager = SessionManager.create(targetCwd, undefined, { id: rawId });
    const header = manager.getHeader();
    const file = manager.getSessionFile();
    if (!header || !file) throw new HttpError(500, "SessionMoveError", "Could not create a session file at the destination");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(header)}\n`, { encoding: "utf8", flag: "wx" });
    return file;
  }

  private publishSessionMoved(rawId: string, move: { directory: string; projectID?: string; subpath?: string }): void {
    const project = this.resolveProject(move.directory);
    const subpath = move.subpath ?? this.movedSubpath(move.directory, project.canonical);
    this.events.publish(
      "session.moved",
      {
        sessionID: toOpenCodeSessionId(rawId),
        location: { directory: move.directory },
        projectID: move.projectID ?? project.id,
        ...(subpath ? { subpath } : {}),
      },
      { directory: move.directory },
    );
  }

  private async performSessionMove(
    rawId: string,
    move: { directory: string; projectID?: string; subpath?: string },
  ): Promise<void> {
    const binding = this.binding;
    const active = Boolean(binding && binding.sessionId === rawId);
    if (!active) {
      const record = await this.findStoredSession(rawId);
      if (!record || record.active) throw new HttpError(404, "SessionNotFoundError", "Session not found");
      this.moveSessionFile(rawId, record.path, move.directory);
      this.publishSessionMoved(rawId, move);
      return;
    }
    const activeBinding = binding!;
    this.movingRawIds.add(rawId);
    try {
      const oldFile = activeBinding.sessionFile ?? activeBinding.ctx.sessionManager.getSessionFile();
      if (oldFile && existsSync(oldFile)) {
        await this.dispatchInternal("new-session", { cwd: move.directory });
        const tempFile = this.binding?.sessionFile;
        const movedPath = this.moveSessionFile(rawId, oldFile, move.directory);
        await this.dispatchInternal("switch-session", { path: movedPath });
        if (tempFile && resolve(tempFile) !== resolve(movedPath) && existsSync(tempFile)) {
          try {
            unlinkSync(tempFile);
          } catch {
            // The temporary session file is empty and cleanup is best effort.
          }
        }
      } else {
        const targetPath = this.createEmptySessionFile(move.directory, rawId);
        await this.dispatchInternal("switch-session", { path: targetPath });
      }
    } finally {
      this.movingRawIds.delete(rawId);
    }
    this.publishSessionMoved(rawId, move);
  }

  async moveSession(sessionID: string, body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const requestedDirectory = asString(body.directory)?.trim();
    if (!requestedDirectory) throw new HttpError(400, "InvalidRequestError", "directory is required");
    const rawId = toPiSessionId(sessionID);
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    const currentCwd = record.active ? record.binding.cwd : record.info.cwd || this.requireBinding().cwd;
    let target = expandHomePath(requestedDirectory);
    if (!isAbsolute(target)) target = resolve(currentCwd, target);
    target = resolve(target);
    let info;
    try {
      info = statSync(target);
    } catch {
      throw new HttpError(400, "InvalidRequestError", `Directory does not exist: ${target}`);
    }
    if (!info.isDirectory()) {
      throw new HttpError(400, "InvalidRequestError", `Not a directory: ${target}`);
    }
    if (sameDirectory(currentCwd, target)) return;
    const project = this.resolveProject(target);
    const subpath = this.movedSubpath(target, project.canonical);
    const move = { directory: target, projectID: project.id, ...(subpath ? { subpath } : {}) };
    const busy = record.active && (this.busyStart.has(rawId) || !record.binding.ctx.isIdle());
    if (busy) {
      this.pendingMoves.set(rawId, move);
      return;
    }
    await this.performSessionMove(rawId, move);
  }

  activeSessions(): Record<string, unknown> {
    const binding = this.binding;
    if (!binding) return { data: {} };
    let idle = true;
    try {
      idle = binding.ctx.isIdle();
    } catch {
      idle = true;
    }
    const data: Record<string, unknown> = {};
    if (!idle) data[toOpenCodeSessionId(binding.sessionId)] = { type: "running" };
    for (const info of this.toolExec.values()) {
      if (info.rawSessionId !== binding.sessionId || !isSubagentToolName(info.name)) continue;
      const childID = isRecord(info.metadata) ? asString(info.metadata.sessionID) : undefined;
      if (childID) data[childID] = { type: "running" };
    }
    try {
      const links = collectSubagentLinks(binding.ctx.sessionManager.getBranch() as unknown[], binding.cwd);
      for (const link of links) {
        if (!link.running || !link.rawId) continue;
        data[toOpenCodeSessionId(link.rawId)] = { type: "running" };
      }
    } catch {
      // Active child discovery is best effort.
    }
    return { data };
  }

  // ---------------------------------------------------------------------------
  // Fork / revert
  // ---------------------------------------------------------------------------

  async forkSession(sessionID: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Fork body must be a JSON object");
    const rawBefore = asString(body.before)?.trim();
    const before = rawBefore && rawBefore.length > 0 ? rawBefore : undefined;
    const binding = await this.ensureActiveSession(sessionID);
    const rawId = binding.sessionId;
    const sm = binding.ctx.sessionManager;
    const branch = sm.getBranch() as SessionEntry[];
    let entryId: string | undefined;
    let position: "before" | "at" = "at";
    let parentSession: string | undefined;

    if (before) {
      const foundId = findEntryIdForMessageId(branch, before, this.messageIds.forSession(rawId));
      if (!foundId) throw new HttpError(404, "MessageNotFoundError", "Message not found");
      const entry = sm.getEntry(foundId) as any;
      if (entry?.type === "message" && entry.message?.role === "user") {
        entryId = foundId;
        position = "before";
      } else {
        const index = branch.findIndex((candidate) => candidate.id === foundId);
        if (index > 0) {
          entryId = branch[index - 1]!.id;
          position = "at";
        } else {
          parentSession = binding.sessionFile ?? sm.getSessionFile() ?? undefined;
        }
      }
    } else {
      const leafId = sm.getLeafId();
      if (leafId) {
        entryId = leafId;
        position = "at";
      } else {
        parentSession = binding.sessionFile ?? sm.getSessionFile() ?? undefined;
      }
    }

    try {
      if (entryId) {
        await this.dispatchInternal("fork-session", { entryId, position });
      } else {
        await this.dispatchInternal("new-session", parentSession ? { parentSession } : {});
      }
    } catch (error) {
      if (error instanceof HttpError) {
        if (/has not been saved yet/i.test(error.message)) {
          throw new HttpError(409, "SessionNotPersistedError", "This Pi session has not been saved yet; send a message before forking it");
        }
        throw error;
      }
      const message = errorMessage(error);
      if (/has not been saved yet/i.test(message)) {
        throw new HttpError(409, "SessionNotPersistedError", "This Pi session has not been saved yet; send a message before forking it");
      }
      throw new HttpError(500, "ForkError", `Could not fork session: ${message}`);
    }
    const fresh = this.requireBinding();
    if (before) {
      this.forkBoundaries.set(fresh.sessionId, {
        parentID: toOpenCodeSessionId(toPiSessionId(sessionID)),
        boundary: { type: "before", messageID: before },
      });
    }
    const info = this.buildActiveSessionInfo(fresh);
    this.events.publish(
      "session.forked",
      {
        sessionID: info.id,
        parentID: toOpenCodeSessionId(toPiSessionId(sessionID)),
        ...(before ? { boundary: { type: "before", messageID: before } } : {}),
      },
      { directory: fresh.cwd },
    );
    return { data: info };
  }

  private async requireSessionForRevert(sessionID: string): Promise<{ rawId: string; openCodeId: string; cwd: string }> {
    const rawId = toPiSessionId(sessionID);
    const openCodeId = toOpenCodeSessionId(rawId);
    const binding = this.binding;
    if (binding && binding.sessionId === rawId) return { rawId, openCodeId, cwd: binding.cwd };
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    return { rawId, openCodeId, cwd: this.requireBinding().cwd };
  }

  async stageRevert(sessionID: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Revert body must be a JSON object");
    const messageID = asString(body.messageID)?.trim();
    if (!messageID) throw new HttpError(400, "InvalidRequestError", "messageID is required");
    const partID = asString(body.partID)?.trim();
    if (body.files !== undefined && body.files !== null && typeof body.files !== "boolean") {
      throw new HttpError(400, "InvalidRequestError", "files must be a boolean");
    }
    const { rawId, openCodeId, cwd } = await this.requireSessionForRevert(sessionID);
    const { messages } = await this.transcriptFor(sessionID);
    const target = messages.find((message) => message.id === messageID);
    if (!target) throw new HttpError(404, "MessageNotFoundError", "Message not found");
    const revert: Record<string, unknown> = { messageID };
    if (partID) revert.partID = partID;
    this.stagedReverts.set(rawId, { messageID, ...(partID ? { partID } : {}) });
    this.events.publish("session.revert.staged", { sessionID: openCodeId, revert }, { directory: cwd });
    return { data: revert };
  }

  async clearRevert(sessionID: string): Promise<void> {
    const { rawId, openCodeId, cwd } = await this.requireSessionForRevert(sessionID);
    this.stagedReverts.delete(rawId);
    this.events.publish("session.revert.cleared", { sessionID: openCodeId }, { directory: cwd });
  }

  async commitRevert(sessionID: string): Promise<void> {
    const { rawId, openCodeId } = await this.requireSessionForRevert(sessionID);
    const staged = this.stagedReverts.get(rawId);
    if (!staged) return;
    const binding = await this.ensureActiveSession(sessionID);
    if (!binding.ctx.isIdle()) {
      throw new HttpError(409, "SessionBusyError", "Session is running; interrupt it before committing a revert");
    }
    const sm = binding.ctx.sessionManager;
    const branch = sm.getBranch() as SessionEntry[];
    const entryId = findEntryIdForMessageId(branch, staged.messageID, this.messageIds.forSession(rawId));
    if (!entryId) {
      this.stagedReverts.delete(rawId);
      throw new HttpError(404, "MessageNotFoundError", "Message not found");
    }
    const entry = sm.getEntry(entryId) as any;
    if (!(entry?.type === "message" && entry.message?.role === "user")) {
      throw new HttpError(400, "InvalidRequestError", "Only user messages can be reverted by the Pi adapter");
    }
    try {
      await this.dispatchInternal("navigate-tree", { targetId: entryId });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(500, "RevertError", `Could not revert session: ${errorMessage(error)}`);
    }
    this.stagedReverts.delete(rawId);
    this.events.publish(
      "session.revert.committed",
      { sessionID: openCodeId, to: staged.messageID },
      { directory: binding.cwd },
    );
  }

  private async ensureActiveSession(sessionID: string): Promise<PiBinding> {
    const rawId = toPiSessionId(sessionID);
    const binding = this.requireBinding();
    if (binding.sessionId === rawId) return binding;
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    if (record.active) return record.binding;
    await this.dispatchInternal("switch-session", { path: record.path });
    const fresh = this.requireBinding();
    if (fresh.sessionId !== rawId) {
      throw new HttpError(409, "SessionSwitchError", "Pi did not switch to the requested session");
    }
    return fresh;
  }

  // ---------------------------------------------------------------------------
  // Transcript / messages
  // ---------------------------------------------------------------------------

  private async transcriptFor(sessionID: string): Promise<{ messages: OpenCodeMessage[]; cwd: string }> {
    const rawId = toPiSessionId(sessionID);
    const binding = this.binding;
    if (binding && binding.sessionId === rawId) {
      const entries = binding.ctx.sessionManager.getBranch() as SessionEntry[];
      let idle = true;
      try {
        idle = binding.ctx.isIdle();
      } catch {
        idle = true;
      }
      const messages = buildTranscript(entries, {
        sessionID,
        overrides: this.messageIds.forSession(rawId),
        metadataByMessageId: this.messageMetadata.forSession(rawId),
        displayByMessageId: this.messageDisplay.forSession(rawId),
        cwd: binding.cwd,
        markDanglingToolsAsError: idle,
      });
      return { messages, cwd: binding.cwd };
    }
    const record = await this.findStoredSession(rawId);
    if (!record || record.active) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    const cwd = record.info.cwd || this.requireBinding().cwd;
    const sm = SessionManager.open(record.path);
    const entries = sm.getBranch() as SessionEntry[];
    const messages = buildTranscript(entries, {
      sessionID: toOpenCodeSessionId(rawId),
      overrides: this.messageIds.forSession(rawId),
      metadataByMessageId: this.messageMetadata.forSession(rawId),
      displayByMessageId: this.messageDisplay.forSession(rawId),
      cwd,
      markDanglingToolsAsError: true,
    });
    return { messages, cwd };
  }

  async listMessages(
    sessionID: string,
    params: { limit?: number; order?: string; cursor?: string; type?: string },
  ): Promise<Record<string, unknown>> {
    const { messages } = await this.transcriptFor(sessionID);
    const limit = Math.min(Math.max(Math.trunc(params.limit ?? 100), 1), 200);
    let offset = 0;
    let order: "asc" | "desc" = params.order === "desc" ? "desc" : "asc";
    let type = params.type;

    if (params.cursor) {
      if (params.order) throw new HttpError(400, "InvalidCursorError", "order cannot be combined with cursor");
      const decoded = parseJsonCursor(params.cursor);
      if (!decoded || typeof decoded.o !== "number" || decoded.o < 0) {
        throw new HttpError(400, "InvalidCursorError", "Invalid cursor");
      }
      offset = Math.trunc(decoded.o);
      if (decoded.order === "asc" || decoded.order === "desc") order = decoded.order;
      if (typeof decoded.type === "string") type = params.type ?? decoded.type;
    }

    let filtered = messages;
    if (type) filtered = filtered.filter((message) => message.type === type);
    const ordered = order === "desc" ? [...filtered].reverse() : filtered;
    const page = ordered.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const cursor: Record<string, string> = {};
    if (nextOffset < ordered.length) {
      cursor.next = encodeCursor({ o: nextOffset, order, ...(type ? { type } : {}) });
    }
    if (offset > 0) {
      cursor.previous = encodeCursor({ o: Math.max(0, offset - limit), order, ...(type ? { type } : {}) });
    }
    return { data: page, cursor };
  }

  async getMessage(sessionID: string, messageID: string): Promise<Record<string, unknown>> {
    const { messages } = await this.transcriptFor(sessionID);
    const found = messages.find((message) => message.id === messageID);
    if (!found) throw new HttpError(404, "MessageNotFoundError", "Message not found");
    return { data: found };
  }

  async getSessionDiff(
    sessionID: string,
    params: { from?: string; to?: string; context?: number },
  ): Promise<Record<string, unknown>> {
    const rawId = toPiSessionId(sessionID);
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    const { messages } = await this.transcriptFor(sessionID);
    const validateUserMessage = (messageID: string) => {
      const message = messages.find((candidate) => candidate.id === messageID);
      if (!message) throw new HttpError(404, "MessageNotFoundError", `Message not found: ${messageID}`);
      if (message.type !== "user") {
        throw new HttpError(400, "InvalidRequestError", `Message ${messageID} is not a user message`);
      }
      return message;
    };
    if (params.from) validateUserMessage(params.from);
    if (params.to) validateUserMessage(params.to);
    if (params.from && params.to) {
      const fromIndex = messages.findIndex((message) => message.id === params.from);
      const toIndex = messages.findIndex((message) => message.id === params.to);
      if (toIndex < fromIndex) {
        throw new HttpError(400, "InvalidRequestError", `Message ${params.to} precedes ${params.from}`);
      }
    }
    const binding = this.binding;
    const active = Boolean(binding && binding.sessionId === rawId);
    let running = false;
    if (active && binding) {
      try {
        running = this.busyStart.has(rawId) || !binding.ctx.isIdle();
      } catch {
        running = false;
      }
    }
    const data = this.snapshots.diffTurn(rawId, {
      ...(params.from ? { from: params.from } : {}),
      ...(params.to ? { to: params.to } : {}),
      ...(params.context !== undefined ? { context: params.context } : {}),
      running,
    });
    return { data };
  }

  async listInbox(sessionID: string): Promise<Record<string, unknown>> {
    const rawId = toPiSessionId(sessionID);
    if (!(await this.sessionExists(sessionID))) {
      throw new HttpError(404, "SessionNotFoundError", "Session not found");
    }
    const items = this.inboxItems.get(rawId);
    return { data: items ? [...items.values()] : [] };
  }

  // ---------------------------------------------------------------------------
  // Prompt submission
  // ---------------------------------------------------------------------------

  private async preparePromptContent(
    binding: PiBinding,
    text: string,
    files: unknown[],
    metadataAttachmentPaths: string[] = [],
  ): Promise<{
    content: string | Record<string, unknown>[];
    deliveredText: string;
    displayText: string;
    normalizedFiles: Record<string, unknown>[];
  }> {
    if (files.length > MAX_PROMPT_FILES) {
      throw new HttpError(400, "InvalidRequestError", `Too many files (maximum ${MAX_PROMPT_FILES})`);
    }
    const images: { type: "image"; data: string; mimeType: string }[] = [];
    const normalizedFiles: Record<string, unknown>[] = [];
    const inlineAttachmentPaths: string[] = [];

    for (const rawFile of files) {
      if (!isRecord(rawFile)) throw new HttpError(400, "InvalidRequestError", "files[] entries must be objects");
      const uri = asString(rawFile.uri);
      if (!uri) throw new HttpError(400, "InvalidRequestError", "files[] entries need a uri");
      const name = asString(rawFile.name);
      const normalized: Record<string, unknown> = { uri };
      if (name) normalized.name = name;
      const declaredMime = asString(rawFile.mime);
      if (declaredMime) normalized.mime = declaredMime;
      normalizedFiles.push(normalized);

      let buffer: Buffer;
      let mime = declaredMime ?? "application/octet-stream";
      let existingPath: string | undefined;
      if (uri.startsWith("data:")) {
        const match = /^data:([^;,]*)((?:;[^,]*)*),(.*)$/s.exec(uri);
        if (!match) throw new HttpError(400, "InvalidRequestError", "Malformed data: URI in files[]");
        const metaMime = match[1] || "text/plain";
        const params = match[2] ?? "";
        const payload = match[3] ?? "";
        mime = metaMime;
        if (declaredMime) normalized.mime = declaredMime;
        if (params.toLowerCase().includes(";base64")) {
          buffer = Buffer.from(payload, "base64");
        } else {
          buffer = Buffer.from(decodeURIComponent(payload), "utf8");
        }
        if (buffer.length > MAX_INLINE_FILE_BYTES) {
          throw new HttpError(400, "InvalidRequestError", "Attachment is too large (maximum 20 MB)");
        }
      } else if (uri.startsWith("file://")) {
        let path: string;
        try {
          path = decodeURIComponent(new URL(uri).pathname);
        } catch {
          throw new HttpError(400, "InvalidRequestError", "Malformed file:// URI in files[]");
        }
        let resolvedPath: string | undefined;
        for (const root of [binding.cwd, this.tmpDir]) {
          try {
            const resolved = await resolveWithinRoot(root, path, { mustExist: true });
            resolvedPath = resolved.absolute;
            break;
          } catch {
            // Try the next allowed root.
          }
        }
        if (!resolvedPath) throw new HttpError(400, "InvalidRequestError", "file:// attachment is outside the project and temp directories");
        const info = await stat(resolvedPath);
        if (!info.isFile() || info.size > MAX_INLINE_FILE_BYTES) {
          throw new HttpError(400, "InvalidRequestError", "Attachment is missing or too large");
        }
        buffer = await readFile(resolvedPath);
        existingPath = resolvedPath;
      } else if (uri.startsWith("media:")) {
        throw new HttpError(400, "InvalidRequestError", "media: attachments are not supported");
      } else {
        throw new HttpError(400, "InvalidRequestError", "Unsupported attachment URI (use a data: or file: URI)");
      }

      const lowerMime = mime.toLowerCase();
      normalized.mime = lowerMime;
      const isImage = ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(lowerMime);
      if (isImage) {
        images.push({ type: "image", data: buffer.toString("base64"), mimeType: lowerMime });
      }
      // Every attachment gets a real path at the end of the Pi prompt so it is visible in
      // Pi's text-only user message renderer; images additionally stay as image content blocks
      // so the model still sees them directly.
      let attachmentPath = existingPath;
      if (!attachmentPath) {
        const dir = join(this.tmpDir, "uploads", randomBase64Url(12));
        attachmentPath = await writeUploadFile(
          this.tmpDir,
          join(dir, safeAttachmentName(name, lowerMime)),
          buffer,
        );
      }
      inlineAttachmentPaths.push(attachmentPath);
    }

    const allPaths = [...new Set([...metadataAttachmentPaths, ...inlineAttachmentPaths])];
    const existingLines = new Set(text.split("\n").map((line) => line.trim()));
    const missingLines = allPaths.map(attachmentLine).filter((line) => !existingLines.has(line.trim()));
    let deliveredText = text;
    if (missingLines.length > 0) {
      const block = missingLines.join("\n");
      deliveredText = deliveredText.trim().length === 0 ? block : `${deliveredText}\n${block}`;
    }
    const displayText = stripAttachmentLines(text, allPaths);

    if (images.length === 0) {
      return { content: deliveredText, deliveredText, displayText, normalizedFiles };
    }
    const parts: Record<string, unknown>[] = [];
    if (deliveredText.length > 0) parts.push({ type: "text", text: deliveredText });
    parts.push(...images);
    return { content: parts, deliveredText, displayText, normalizedFiles };
  }

  async sendPrompt(sessionID: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Prompt body must be a JSON object");
    const text = body.text;
    if (typeof text !== "string") throw new HttpError(400, "InvalidRequestError", "text is required and must be a string");
    if (body.resume === false) throw new HttpError(400, "InvalidRequestError", "resume:false is not supported");
    const delivery = body.delivery === undefined ? "steer" : body.delivery;
    if (delivery !== "steer" && delivery !== "queue") {
      throw new HttpError(400, "InvalidRequestError", "delivery must be 'steer' or 'queue'");
    }
    const files = body.files === undefined ? [] : body.files;
    if (!Array.isArray(files)) throw new HttpError(400, "InvalidRequestError", "files must be an array");
    const requestedId = asString(body.id)?.trim();
    if (requestedId !== undefined && (requestedId.length === 0 || requestedId.length > 256)) {
      throw new HttpError(400, "InvalidRequestError", "id must be a non-empty string up to 256 characters");
    }
    const filesKey = filesKeyOf(files);
    const openCodeId = toOpenCodeSessionId(toPiSessionId(sessionID));
    const promptMetadata = isRecord(body.metadata) ? body.metadata : undefined;
    const metadataAttachmentPaths: string[] = [];
    if (promptMetadata && Array.isArray(promptMetadata.attachments)) {
      for (const attachment of promptMetadata.attachments) {
        if (!isRecord(attachment) || typeof attachment.path !== "string") {
          throw new HttpError(400, "InvalidRequestError", "metadata.attachments entries need a path");
        }
        if (!(await isStoredUpload(this.tmpDir, attachment.path))) {
          throw new HttpError(400, "InvalidRequestError", "Uploaded attachment was not found in the uploads directory");
        }
        metadataAttachmentPaths.push(attachment.path);
      }
    }
    const displayCandidate = stripAttachmentLines(text, metadataAttachmentPaths);

    if (requestedId) {
      const existing = this.promptHistory.get(requestedId);
      if (existing) {
        if (existing.sessionID !== openCodeId || existing.text !== text || existing.filesKey !== filesKey) {
          throw new HttpError(409, "ConflictError", "This message ID was already used for a different prompt");
        }
        return { data: existing.item };
      }
      // History is in-memory only; after a restart, check the durable transcript too.
      try {
        const { messages } = await this.transcriptFor(sessionID);
        const found = messages.find((message) => message.id === requestedId);
        if (found) {
          if (found.type === "user" && (found.text === text || found.text === displayCandidate)) {
            const item = this.inboxItemFromMessage(found, openCodeId, delivery);
            this.promptHistory.set(requestedId, { sessionID: openCodeId, text, filesKey, item });
            return { data: item };
          }
          throw new HttpError(409, "ConflictError", "This message ID belongs to a different transcript item");
        }
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) throw error;
        if (error instanceof HttpError && error.status === 404) throw error;
        // Transcript read failure should not mask the idempotency check.
      }
    }

    const binding = await this.ensureActiveSession(sessionID);
    if (!binding.ctx.model) {
      throw new HttpError(409, "ModelNotSelectedError", "No model is selected in Pi. Select a model in Pi first.");
    }
    const prepared = await this.preparePromptContent(binding, text, files, metadataAttachmentPaths);
    const id = requestedId ?? `msg_${randomBase64Url(12)}`;
    const created = this.now();
    const item: Record<string, unknown> = {
      id,
      sessionID: openCodeId,
      time: { created },
      type: "user",
      delivery,
      payload: {
        text,
        ...(prepared.normalizedFiles.length > 0 ? { files: prepared.normalizedFiles } : {}),
        ...(promptMetadata ? { metadata: promptMetadata } : {}),
      },
    };

    const rawId = binding.sessionId;
    const display: StoredPromptDisplay = {
      text: prepared.displayText,
      ...(prepared.normalizedFiles.length > 0 ? { files: prepared.normalizedFiles } : {}),
    };
    this.messageDisplay.set(rawId, id, display);
    let inbox = this.inboxItems.get(rawId);
    if (!inbox) {
      inbox = new Map();
      this.inboxItems.set(rawId, inbox);
    }
    inbox.set(id, item);
    let busy = false;
    try {
      busy = !binding.ctx.isIdle();
    } catch {
      busy = false;
    }
    const hold = delivery === "queue" && busy;
    const entry: PendingPrompt = {
      id,
      text: prepared.deliveredText,
      filesKey,
      createdAt: created,
      ...(promptMetadata ? { metadata: promptMetadata } : {}),
      content: prepared.content,
      delivery,
      sent: false,
    };
    const queue = this.pendingPrompts.get(rawId) ?? [];
    queue.push(entry);
    this.pendingPrompts.set(rawId, queue);
    this.promptHistory.set(id, { sessionID: openCodeId, text, filesKey, item });

    this.events.publish("session.inbox.enqueued", { sessionID: openCodeId, inboxID: id, item }, { directory: binding.cwd });
    this.push.clear([openCodeId], created);

    if (!hold) {
      try {
        this.sendPendingPrompt(binding, entry);
      } catch (error) {
        this.snapshots.abortTurn(rawId, id);
        this.dropPendingPrompt(rawId, id, true, binding.cwd);
        throw new HttpError(500, "PromptDispatchError", `Could not submit prompt to Pi: ${errorMessage(error)}`);
      }
    }
    this.scheduleGoalSync(binding);

    return { data: item };
  }

  private sendPendingPrompt(binding: PiBinding, entry: PendingPrompt): void {
    entry.sent = true;
    try {
      this.snapshots.beginTurn(binding.sessionId, entry.id, binding.cwd);
    } catch {
      // Snapshot capture is best effort and must never block prompt delivery.
    }
    try {
      binding.pi.sendUserMessage(entry.content as any, {
        deliverAs: entry.delivery === "queue" ? "followUp" : "steer",
      });
    } catch (error) {
      try {
        this.snapshots.abortTurn(binding.sessionId, entry.id);
      } catch {
        // Best effort.
      }
      throw error;
    }
  }

  private dropPendingPrompt(rawId: string, id: string, publishCancel: boolean, cwd: string): void {
    const queue = this.pendingPrompts.get(rawId);
    if (queue) {
      const index = queue.findIndex((entry) => entry.id === id);
      if (index >= 0) queue.splice(index, 1);
      if (queue.length === 0) this.pendingPrompts.delete(rawId);
    }
    const inbox = this.inboxItems.get(rawId);
    inbox?.delete(id);
    if (inbox && inbox.size === 0) this.inboxItems.delete(rawId);
    this.promptHistory.delete(id);
    this.messageDisplay.delete(rawId, id);
    if (publishCancel) {
      this.events.publish(
        "session.inbox.cancelled",
        { sessionID: toOpenCodeSessionId(rawId), inboxID: id },
        { directory: cwd },
      );
    }
  }

  private deliverNextQueuedPrompt(binding: PiBinding): void {
    const rawId = binding.sessionId;
    const queue = this.pendingPrompts.get(rawId);
    if (!queue || queue.length === 0) return;
    const next = queue.find((entry) => !entry.sent);
    if (!next) return;
    try {
      this.sendPendingPrompt(binding, next);
    } catch {
      this.snapshots.abortTurn(rawId, next.id);
      this.dropPendingPrompt(rawId, next.id, true, binding.cwd);
      this.deliverNextQueuedPrompt(binding);
    }
  }

  async cancelInbox(sessionID: string, inboxID: string): Promise<void> {
    const rawId = toPiSessionId(sessionID);
    const binding = this.binding;
    const active = binding && binding.sessionId === rawId;
    if (!active) {
      const record = await this.findStoredSession(rawId);
      if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
      return;
    }
    const queue = this.pendingPrompts.get(rawId);
    const entry = queue?.find((candidate) => candidate.id === inboxID);
    const item = this.inboxItems.get(rawId)?.get(inboxID);
    if (!entry || !item || entry.sent) return;
    if (item.type !== "user") return;
    this.dropPendingPrompt(rawId, inboxID, true, binding!.cwd);
  }

  async updateInboxDelivery(sessionID: string, inboxID: string, body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const delivery = body.delivery;
    if (delivery !== "steer" && delivery !== "queue") {
      throw new HttpError(400, "InvalidRequestError", "delivery must be 'steer' or 'queue'");
    }
    const rawId = toPiSessionId(sessionID);
    const binding = this.binding;
    const active = binding && binding.sessionId === rawId;
    if (!active) {
      const record = await this.findStoredSession(rawId);
      if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
      throw new HttpError(409, "ConflictError", "Inbox item is no longer pending");
    }
    const queue = this.pendingPrompts.get(rawId);
    const entry = queue?.find((candidate) => candidate.id === inboxID);
    const item = this.inboxItems.get(rawId)?.get(inboxID);
    if (!entry || !item) throw new HttpError(409, "ConflictError", "Inbox item is no longer pending");
    if (item.type !== "user") throw new HttpError(409, "ConflictError", "Only user inbox items can change delivery");
    if (entry.delivery === delivery) return;
    if (entry.sent) throw new HttpError(409, "ConflictError", "Inbox item was already delivered to Pi");
    if (delivery === "steer") {
      item.delivery = "steer";
      entry.delivery = "steer";
      try {
        this.sendPendingPrompt(binding!, entry);
      } catch (error) {
        this.snapshots.abortTurn(rawId, inboxID);
        this.dropPendingPrompt(rawId, inboxID, true, binding!.cwd);
        throw new HttpError(500, "PromptDispatchError", `Could not submit prompt to Pi: ${errorMessage(error)}`);
      }
    } else {
      item.delivery = "queue";
      entry.delivery = "queue";
    }
    this.events.publish(
      "session.inbox.delivery.changed",
      { sessionID: toOpenCodeSessionId(rawId), inboxID, delivery },
      { directory: binding!.cwd },
    );
  }

  private inboxItemFromMessage(message: OpenCodeMessage, sessionID: string, delivery: string): Record<string, unknown> {
    const time = isRecord(message.time) ? message.time : {};
    const payload: Record<string, unknown> = { text: asString(message.text) ?? "" };
    if (Array.isArray(message.files)) payload.files = message.files;
    if (isRecord(message.metadata)) payload.metadata = message.metadata;
    return {
      id: message.id,
      sessionID,
      time: { created: asNumber(time.created) ?? this.now() },
      type: "user",
      delivery,
      payload,
    };
  }

  async interrupt(
    sessionID: string,
    options: { resume?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const rawId = toPiSessionId(sessionID);
    const binding = this.binding;
    if (!binding || binding.sessionId !== rawId) {
      const record = await this.findStoredSession(rawId);
      if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
      return { interrupted: false };
    }
    const wasBusy = !binding.ctx.isIdle();
    if (wasBusy) {
      if (options.resume) this.resumeAfterAbort.add(rawId);
      binding.ctx.abort();
    }
    await this.cancelPendingFormsForSession(rawId);
    if (!wasBusy && options.resume) this.triggerResume(binding);
    return { interrupted: wasBusy };
  }

  /** Start a run so Pi drains parked steering input after an interrupt with resume=true. */
  private triggerResume(binding: PiBinding): boolean {
    let pending = false;
    try {
      pending = binding.ctx.hasPendingMessages() === true;
    } catch {
      pending = false;
    }
    if (!pending) return false;
    try {
      binding.pi.sendMessage(
        { customType: "opencode-resume", content: "", display: false, details: { reason: "interrupt-resume" } },
        { triggerTurn: true },
      );
      return true;
    } catch {
      return false;
    }
  }

  private lastTurnAssistant(
    binding: PiBinding,
    rawId: string,
    sessionID: string,
    fallbackMessageID?: string,
  ): { messageID?: string; text?: string } {
    try {
      const entries = binding.ctx.sessionManager.getBranch() as SessionEntry[];
      const transcript = buildTranscript(entries, { sessionID, overrides: this.messageIds.forSession(rawId) });
      const last = [...transcript].reverse().find((message) => message.type === "assistant");
      if (!last) return fallbackMessageID ? { messageID: fallbackMessageID } : {};
      const content = Array.isArray(last.content) ? last.content : [];
      const text = content
        .filter((part: any) => isRecord(part) && part.type === "text" && typeof part.text === "string")
        .map((part: any) => part.text as string)
        .join("\n")
        .trim();
      return {
        messageID: last.id,
        ...(text ? { text: Array.from(text).slice(-500).join("") } : {}),
      };
    } catch {
      return fallbackMessageID ? { messageID: fallbackMessageID } : {};
    }
  }

  // ---------------------------------------------------------------------------
  // Compaction
  // ---------------------------------------------------------------------------

  private compactionFailureMessage(error: unknown): string {
    const raw = asString(error) ?? errorMessage(error) ?? "Compaction failed";
    const cleaned = raw.replace(/^Compaction failed:\s*/i, "").trim();
    return cleaned.length > 0 ? cleaned : "Compaction failed";
  }

  private compactionReason(reason: unknown): "manual" | "auto" {
    return reason === "manual" ? "manual" : "auto";
  }

  async compactSession(sessionID: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Compact body must be a JSON object");
    const requestedId = asString(body.id)?.trim();
    if (requestedId !== undefined && (requestedId.length === 0 || requestedId.length > 256)) {
      throw new HttpError(400, "InvalidRequestError", "id must be a non-empty string up to 256 characters");
    }
    const delivery = body.delivery === undefined ? "steer" : body.delivery;
    if (delivery !== "steer" && delivery !== "queue") {
      throw new HttpError(400, "InvalidRequestError", "delivery must be 'steer' or 'queue'");
    }
    const binding = await this.ensureActiveSession(sessionID);
    if (!binding.ctx.model) {
      throw new HttpError(409, "ModelNotSelectedError", "No model is selected in Pi. Select a model in Pi first.");
    }
    const rawId = binding.sessionId;
    if (this.activeCompactions.has(rawId)) {
      throw new HttpError(409, "ConflictError", "A compaction is already running for this session");
    }
    const openCodeId = toOpenCodeSessionId(rawId);
    const id = requestedId ?? `msg_${randomBase64Url(12)}`;
    const created = this.now();
    const item: Record<string, unknown> = {
      id,
      sessionID: openCodeId,
      time: { created },
      type: "compaction",
      delivery,
      payload: {},
    };
    this.activeCompactions.set(rawId, {
      id,
      createdAt: created,
      reason: "manual",
      model: this.currentModelRef(binding),
    });
    let inbox = this.inboxItems.get(rawId);
    if (!inbox) {
      inbox = new Map();
      this.inboxItems.set(rawId, inbox);
    }
    inbox.set(id, item);

    try {
      binding.ctx.compact({
        onComplete: () => {
          const active = this.activeCompactions.get(rawId);
          if (active?.id !== id) return;
          // Fallback when Pi did not emit session_compact to extensions.
          this.activeCompactions.delete(rawId);
          this.inboxItems.get(rawId)?.delete(id);
        },
        onError: (error) => {
          const active = this.activeCompactions.get(rawId);
          if (active?.id !== id) return;
          this.activeCompactions.delete(rawId);
          this.inboxItems.get(rawId)?.delete(id);
          this.events.publish(
            "session.compaction.failed",
            {
              sessionID: openCodeId,
              reason: "manual",
              inputID: id,
              error: { type: "error", message: this.compactionFailureMessage(error) },
            },
            { directory: binding.cwd },
          );
        },
      });
    } catch (error) {
      this.activeCompactions.delete(rawId);
      inbox.delete(id);
      throw new HttpError(500, "CompactionError", `Could not start compaction: ${errorMessage(error)}`);
    }
    return { data: item };
  }

  onCompactionStarted(instanceId: number, ctx: ExtensionContext, event: any): void {
    this.touch(instanceId, ctx);
    const binding = this.binding && this.binding.instanceId === instanceId ? this.binding : null;
    if (!binding) return;
    const rawId = binding.sessionId;
    const sessionID = toOpenCodeSessionId(rawId);
    const reason = this.compactionReason(event?.reason);
    let active = this.activeCompactions.get(rawId);
    if (!active || (reason === "manual" && active.reason !== "manual")) {
      active = {
        id: `msg_${randomBase64Url(12)}`,
        createdAt: this.now(),
        reason,
        model: this.currentModelRef(binding),
      };
      this.activeCompactions.set(rawId, active);
    } else {
      active.reason = reason;
    }
    this.inboxItems.get(rawId)?.delete(active.id);
    this.events.publish(
      "session.compaction.started",
      { sessionID, reason, inputID: active.id },
      { directory: binding.cwd },
    );
  }

  onCompactionEnded(instanceId: number, ctx: ExtensionContext, event: any): void {
    this.touch(instanceId, ctx);
    const binding = this.binding && this.binding.instanceId === instanceId ? this.binding : null;
    if (!binding) return;
    const rawId = binding.sessionId;
    const sessionID = toOpenCodeSessionId(rawId);
    const active = this.activeCompactions.get(rawId);
    const entry = isRecord(event?.compactionEntry) ? event.compactionEntry : {};
    const entryId = asString(entry.id);
    const id = active?.id ?? (entryId ? `msg_${entryId}` : `msg_${randomBase64Url(12)}`);
    const reason = this.compactionReason(event?.reason ?? active?.reason);
    if (entryId) this.messageIds.set(rawId, `compaction:${entryId}`, id);
    this.messageMetadata.set(rawId, id, { reason });
    const data: Record<string, unknown> = {
      sessionID,
      reason,
      text: asString(entry.summary) ?? "",
    };
    const model = active?.model ?? this.currentModelRef(binding);
    if (model) data.model = model;
    if (entry.usage) {
      data.cost = usageCostTotal(entry.usage);
      const tokens = toOpenCodeTokens(entry.usage);
      if (tokens) data.tokens = tokens;
    }
    this.activeCompactions.delete(rawId);
    this.inboxItems.get(rawId)?.delete(id);
    this.events.publish("session.compaction.ended", data, { directory: binding.cwd });
  }

  onCompactionFailed(instanceId: number, ctx: ExtensionContext, event: any): void {
    this.touch(instanceId, ctx);
    const binding = this.binding && this.binding.instanceId === instanceId ? this.binding : null;
    if (!binding) return;
    const rawId = binding.sessionId;
    const sessionID = toOpenCodeSessionId(rawId);
    const active = this.activeCompactions.get(rawId);
    const id = active?.id ?? `msg_${randomBase64Url(12)}`;
    const reason = this.compactionReason(event?.reason ?? active?.reason);
    const aborted = event?.aborted === true;
    const message = event?.errorMessage
      ? this.compactionFailureMessage(event.errorMessage)
      : aborted
        ? "Compaction aborted"
        : "Compaction failed";
    this.activeCompactions.delete(rawId);
    this.inboxItems.get(rawId)?.delete(id);
    this.events.publish(
      "session.compaction.failed",
      {
        sessionID,
        reason,
        inputID: id,
        error: { type: aborted ? "aborted" : "error", message },
      },
      { directory: binding.cwd },
    );
  }

  // ---------------------------------------------------------------------------
  // Models / agents / commands
  // ---------------------------------------------------------------------------

  private parseModelRef(value: unknown): { id: string; providerID: string; variant?: string } {
    if (!isRecord(value)) throw new HttpError(400, "InvalidRequestError", "model must be an object with providerID and id");
    const id = asString(value.id);
    const providerID = asString(value.providerID);
    const variant = asString(value.variant);
    if (!id || !providerID) throw new HttpError(400, "InvalidRequestError", "model.providerID and model.id are required");
    return { id, providerID, ...(variant ? { variant } : {}) };
  }

  async allowedModels(binding: PiBinding): Promise<ModelLike[]> {
    const registry = binding.ctx.modelRegistry as unknown as { getAvailable?: () => ModelLike[] };
    return typeof registry.getAvailable === "function" ? registry.getAvailable() : [];
  }

  private async findSelectableModel(binding: PiBinding, providerID: string, id: string): Promise<ModelLike | undefined> {
    const models = await this.allowedModels(binding);
    return models.find((model) => model.provider === providerID && model.id === id);
  }

  private async providerAuthInfo(ctx: ExtensionContext, provider: string): Promise<{ source?: string } | undefined> {
    const registry = ctx.modelRegistry as unknown as {
      getProviderAuth?: (provider: string) => Promise<{ source?: string } | undefined>;
    };
    if (!registry || typeof registry.getProviderAuth !== "function") return undefined;
    try {
      return (await registry.getProviderAuth(provider)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private providerDisplayName(binding: PiBinding, provider: string): string {
    const names: Record<string, string> = { opencode: "OpenCode API", "opencode-go": "OpenCode Go" };
    if (names[provider]) return names[provider]!;
    const registry = binding.ctx.modelRegistry as unknown as { getProviderDisplayName?: (provider: string) => string };
    if (typeof registry?.getProviderDisplayName === "function") {
      try {
        const name = registry.getProviderDisplayName(provider);
        if (name) return name;
      } catch {
        // Fall back to the provider ID.
      }
    }
    return provider;
  }

  private async integrationProviderIds(binding: PiBinding): Promise<string[]> {
    const models = await this.allowedModels(binding);
    return [...new Set(models.map((model) => model.provider))];
  }

  private piAuthPath(): string {
    return join(dirname(this.stateDir), "auth.json");
  }

  private readPiAuthFile(): Record<string, unknown> {
    try {
      const file = this.piAuthPath();
      if (!existsSync(file)) return {};
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  private withPiAuthFile<T>(fn: (data: Record<string, unknown>) => { result: T; changed?: boolean }): T {
    const authPath = this.piAuthPath();
    mkdirSync(dirname(authPath), { recursive: true, mode: 0o700 });
    if (!existsSync(authPath)) writeFileSync(authPath, "{}", { encoding: "utf8", mode: 0o600 });
    let release: (() => void) | undefined;
    try {
      // Same lock proper-lockfile (used by Pi's own auth storage) takes on auth.json.
      release = lockfile.lockSync(authPath);
    } catch (error) {
      throw new HttpError(500, "AuthStorageError", `Could not lock Pi auth storage: ${errorMessage(error)}`);
    }
    try {
      let data: Record<string, unknown> = {};
      const current = readFileSync(authPath, "utf8");
      if (current.trim().length > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(current);
        } catch {
          throw new HttpError(500, "AuthStorageError", "Pi auth.json is not valid JSON; refusing to overwrite it");
        }
        if (!isRecord(parsed)) {
          throw new HttpError(500, "AuthStorageError", "Pi auth.json is not a JSON object; refusing to overwrite it");
        }
        data = parsed;
      }
      const { result, changed } = fn(data);
      if (changed) {
        const tmp = `${authPath}.${process.pid}.${Date.now()}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        renameSync(tmp, authPath);
        try {
          chmodSync(authPath, 0o600);
        } catch {
          // Best effort.
        }
      }
      return result;
    } finally {
      try {
        release?.();
      } catch {
        // Ignore unlock errors.
      }
    }
  }

  private storedCredentialType(providerID: string): "key" | "oauth" | undefined {
    const entry = this.readPiAuthFile()[providerID];
    if (!isRecord(entry)) return undefined;
    if (entry.type === "oauth") return "oauth";
    if (entry.type === "api_key") return "key";
    return undefined;
  }

  private providerObject(binding: PiBinding, providerID: string): { auth?: { apiKey?: unknown; oauth?: unknown } } | undefined {
    const registry = binding.ctx.modelRegistry as unknown as {
      getProvider?: (provider: string) => { auth?: { apiKey?: unknown; oauth?: unknown } } | undefined;
    };
    try {
      return registry?.getProvider?.(providerID) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private integrationMethods(binding: PiBinding, providerID: string): Record<string, unknown>[] {
    const provider = this.providerObject(binding, providerID);
    const auth = provider?.auth;
    const methods: Record<string, unknown>[] = [];
    if (!auth || auth.apiKey) methods.push({ type: "key", label: "API key" });
    if (auth?.oauth) {
      methods.push({
        id: "pi-login",
        type: "command",
        label: `Run /login ${providerID} in Pi`,
        command: ["/login", providerID],
      });
    }
    return methods;
  }

  /**
   * OpenCode "Connections" view of the providers Pi has available. Secret values are never
   * returned; key-based providers can be connected from the client (written to Pi's auth.json),
   * while OAuth/command sign-in stays in Pi via `/login`.
   */
  async listIntegrations(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const providers = await this.integrationProviderIds(binding);
    const data: Record<string, unknown>[] = [];
    for (const provider of providers) {
      const auth = await this.providerAuthInfo(binding.ctx, provider);
      data.push({
        id: provider,
        name: this.providerDisplayName(binding, provider),
        methods: this.integrationMethods(binding, provider),
        connections: [
          {
            type: "credential",
            id: `cred_${provider}`,
            label: auth?.source ?? "Pi credential",
            method: this.storedCredentialType(provider) === "oauth" ? "oauth" : "key",
          },
        ],
      });
    }
    return { location: { directory: binding.cwd }, data };
  }

  async getIntegration(integrationID: string): Promise<Record<string, unknown>> {
    const list = (await this.listIntegrations()) as { location: { directory: string }; data: Record<string, unknown>[] };
    const found = list.data.find((item) => item.id === integrationID);
    if (!found) throw new HttpError(404, "IntegrationNotFoundError", "Integration not found");
    return { location: list.location, data: found };
  }

  /** Credential metadata without secret material; values are external references owned by Pi. */
  async listCredentials(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const providers = await this.integrationProviderIds(binding);
    const data: Record<string, unknown>[] = [];
    for (const provider of providers) {
      const auth = await this.providerAuthInfo(binding.ctx, provider);
      data.push({
        id: `cred_${provider}`,
        integrationID: provider,
        label: auth?.source ?? "Pi credential",
        active: true,
        value: {
          type: "external",
          methodID: "pi",
          metadata: { providerID: provider, credentialType: this.storedCredentialType(provider) ?? "none" },
        },
      });
    }
    return { data };
  }

  /** Connect a key-based Pi provider by writing its API key into Pi's auth.json (same format as /login). */
  async connectProviderKey(integrationID: string, body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be an object");
    const key = asString(body.key)?.trim();
    if (!key) throw new HttpError(400, "InvalidRequestError", "key is required");
    const binding = this.requireBinding();
    const provider = this.providerObject(binding, integrationID);
    if (!provider) throw new HttpError(404, "IntegrationNotFoundError", "Integration not found");
    const auth = provider.auth;
    if (auth && auth.oauth && !auth.apiKey) {
      throw new HttpError(400, "InvalidRequestError", `Provider ${integrationID} uses OAuth sign-in. Run /login ${integrationID} in Pi.`);
    }
    this.withPiAuthFile((data) => {
      const existing = isRecord(data[integrationID]) ? data[integrationID] : {};
      data[integrationID] = { ...(isRecord(existing.env) ? { env: existing.env } : {}), type: "api_key", key };
      return { result: undefined, changed: true };
    });
    await this.refreshPiModels(binding);
  }

  async removeCredential(credentialID: string): Promise<void> {
    const providerID = credentialID.startsWith("cred_") ? credentialID.slice("cred_".length) : credentialID;
    const binding = this.requireBinding();
    this.withPiAuthFile((data) => {
      if (!(providerID in data)) throw new HttpError(404, "CredentialNotFoundError", "Credential not found");
      delete data[providerID];
      return { result: undefined, changed: true };
    });
    await this.refreshPiModels(binding);
  }

  async activateCredential(credentialID: string): Promise<void> {
    const providerID = credentialID.startsWith("cred_") ? credentialID.slice("cred_".length) : credentialID;
    if (!(providerID in this.readPiAuthFile())) {
      throw new HttpError(404, "CredentialNotFoundError", "Credential not found");
    }
    // Pi keeps one credential per provider, so the stored one is already active.
  }

  private async refreshPiModels(binding: PiBinding): Promise<void> {
    const registry = binding.ctx.modelRegistry as unknown as { refresh?: (options?: Record<string, unknown>) => Promise<unknown> };
    if (typeof registry?.refresh !== "function") return;
    try {
      await registry.refresh({ allowNetwork: false });
    } catch {
      // The credential is persisted; Pi will pick it up on its next refresh/reload.
    }
  }

  async getProviderInfo(providerID: string): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const providers = await this.integrationProviderIds(binding);
    if (!providers.includes(providerID)) throw new HttpError(404, "ProviderNotFoundError", "Provider not found");
    return {
      location: { directory: binding.cwd },
      data: toProviderInfo(providerID, this.providerDisplayName(binding, providerID)),
    };
  }

  async listProviders(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const providers = await this.integrationProviderIds(binding);
    return {
      location: { directory: binding.cwd },
      data: providers.map((id) => toProviderInfo(id, this.providerDisplayName(binding, id))),
    };
  }

  async listModels(types?: string[]): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    if (types && types.length > 0 && !types.includes("chat")) {
      return { location: { directory: binding.cwd }, data: [] };
    }
    const models = await this.allowedModels(binding);
    return { location: { directory: binding.cwd }, data: models.map(toModelInfo) };
  }

  async defaultModel(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const models = await this.allowedModels(binding);
    const current = binding.ctx.model as unknown as ModelLike | undefined;
    let chosen: ModelLike | undefined;
    if (current) {
      chosen = models.find((model) => model.provider === current.provider && model.id === current.id);
    }
    if (!chosen) chosen = models[0];
    if (!chosen) throw new HttpError(503, "ServiceUnavailableError", "No OpenCode provider model is available");
    return { location: { directory: binding.cwd }, data: toModelInfo(chosen) };
  }

  async listAgents(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const current = this.currentModelRef(binding);
    const options = this.permissionOptions();
    const modelFor = (agent: AgentId) => {
      const configured = this.configStore.agentModel(agent);
      if (configured) {
        const parsed = parseConfiguredModel(configured);
        if (parsed) return parsed;
      }
      return current;
    };
    return {
      location: { directory: binding.cwd },
      data: [
        agentInfo("build", modelFor("build"), options),
        agentInfo("plan", modelFor("plan"), options),
      ],
    };
  }

  listCommands(): Record<string, unknown> {
    const binding = this.requireBinding();
    let commands: { name: string; description?: string; source?: string }[] = [];
    try {
      commands = binding.pi.getCommands() as unknown as { name: string; description?: string; source?: string }[];
    } catch {
      commands = [];
    }
    const data = commands
      .filter(
        (command) =>
          command.name !== COMMAND_NAME &&
          !command.name.startsWith(`${COMMAND_NAME}:`) &&
          !command.name.startsWith("skill:") &&
          command.source !== "skill",
      )
      .map((command) => ({
        name: command.name,
        ...(command.description ? { description: command.description } : {}),
        source: command.source === "prompt" ? "command" : (command.source ?? "command"),
      }));
    return { location: { directory: binding.cwd }, data };
  }

  private async sessionSnapshot(sessionID: string): Promise<{
    rawId: string;
    branch: SessionEntry[];
    contextEntries: SessionEntry[];
    projection: any;
    cwd: string;
    binding?: PiBinding;
    model?: ModelLike;
  }> {
    const rawId = toPiSessionId(sessionID);
    const binding = this.binding;
    if (binding && binding.sessionId === rawId) {
      const sm = binding.ctx.sessionManager;
      return {
        rawId,
        branch: sm.getBranch() as SessionEntry[],
        contextEntries: sm.buildContextEntries() as SessionEntry[],
        projection: sm.buildSessionProjection(),
        cwd: binding.cwd,
        binding,
        model: binding.ctx.model as unknown as ModelLike | undefined,
      };
    }
    const record = await this.findStoredSession(rawId);
    if (!record || record.active) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    const sm = SessionManager.open(record.path);
    const projection = sm.buildSessionProjection() as any;
    const modelRef = projection?.model as { provider?: string; modelId?: string } | null | undefined;
    let model: ModelLike | undefined;
    if (modelRef?.provider && modelRef.modelId) {
      try {
        model = this.requireBinding().ctx.modelRegistry.find(modelRef.provider, modelRef.modelId) as unknown as ModelLike | undefined;
      } catch {
        model = undefined;
      }
    }
    return {
      rawId,
      branch: sm.getBranch() as SessionEntry[],
      contextEntries: sm.buildContextEntries() as SessionEntry[],
      projection,
      cwd: this.requireBinding().cwd,
      model,
    };
  }

  async getSessionContext(sessionID: string): Promise<Record<string, unknown>> {
    const snap = await this.sessionSnapshot(sessionID);
    let idle = true;
    if (snap.binding) {
      try {
        idle = snap.binding.ctx.isIdle();
      } catch {
        idle = true;
      }
    }
    const messages = buildTranscript(snap.contextEntries, {
      sessionID: toOpenCodeSessionId(snap.rawId),
      overrides: this.messageIds.forSession(snap.rawId),
      metadataByMessageId: this.messageMetadata.forSession(snap.rawId),
      displayByMessageId: this.messageDisplay.forSession(snap.rawId),
      cwd: snap.cwd,
      markDanglingToolsAsError: idle,
    });
    return { data: messages };
  }

  async getSessionContextUsage(sessionID: string, query: { topItems?: number; includeText?: boolean }): Promise<Record<string, unknown>> {
    const snap = await this.sessionSnapshot(sessionID);
    const topItems = Math.min(Math.max(Math.trunc(query.topItems ?? 12), 1), 50);
    const includeText = query.includeText === true;
    const openCodeId = toOpenCodeSessionId(snap.rawId);
    const branch = snap.branch as any[];
    const contextEntries = snap.contextEntries as any[];
    const compactionEntries = branch.filter((entry) => entry?.type === "compaction");
    let contextUsage: { tokens?: number | null; contextWindow?: number } | undefined;
    if (snap.binding) {
      try {
        contextUsage = snap.binding.ctx.getContextUsage?.();
      } catch {
        contextUsage = undefined;
      }
    }
    const systemPrompt = snap.binding?.ctx.getSystemPrompt?.() ?? "";
    let tools: any[] = [];
    if (snap.binding) {
      try {
        tools = snap.binding.pi.getAllTools() ?? [];
      } catch {
        tools = [];
      }
    }
    const systemPart = {
      label: "system",
      source: "pi",
      chars: systemPrompt.length,
      tokens: tokenEstimate(systemPrompt.length),
      ...(includeText ? { text: systemPrompt } : {}),
    };
    const toolParts = tools.map((tool) => {
      const serialized = JSON.stringify(tool.parameters ?? {});
      const chars = serialized.length + String(tool.description ?? "").length;
      return {
        label: String(tool.name ?? "tool"),
        source: String(tool.sourceInfo?.source ?? "pi"),
        chars,
        tokens: tokenEstimate(chars),
        ...(includeText ? { text: `${String(tool.description ?? "")}\n${serialized}` } : {}),
      };
    });
    const baselineChars = systemPrompt.length + toolParts.reduce((sum, part) => sum + part.chars, 0);
    const baselineTokens = tokenEstimate(baselineChars);

    interface BucketAccumulator {
      id: string;
      tokens: number;
      count: number;
      items: Record<string, unknown>[];
      itemIndex: number;
    }
    const buckets = new Map<string, BucketAccumulator>();
    const addBucket = (id: string, label: string, chars: number, tokens: number, ref?: Record<string, unknown>) => {
      if (tokens <= 0 && chars <= 0) return;
      let bucket = buckets.get(id);
      if (!bucket) {
        bucket = { id, tokens: 0, count: 0, items: [], itemIndex: 0 };
        buckets.set(id, bucket);
      }
      bucket.tokens += tokens;
      bucket.count += 1;
      const index = bucket.itemIndex++;
      bucket.items.push({
        id: `${id}:${index}`,
        label,
        tokens,
        chars,
        ...(ref ? { ref } : {}),
      });
    };

    if (baselineChars > 0) {
      addBucket("baseline", "System prompt", systemPrompt.length, tokenEstimate(systemPrompt.length), {
        kind: "system",
        source: "pi",
      });
      for (const part of toolParts) {
        addBucket("baseline", `Tool: ${part.label}`, part.chars, part.tokens, {
          kind: "tools",
          source: part.source,
          name: part.label,
        });
      }
    }

    const projectionMessages = Array.isArray(snap.projection?.messages) ? (snap.projection.messages as any[]) : [];
    let mediaCount = 0;
    let mediaBytes = 0;
    let _projectionChars = 0;
    projectionMessages.forEach((message, index) => {
      const role = String(message?.role ?? "unknown");
      if (role === "compactionSummary") {
        const summary = String(message.summary ?? "");
        _projectionChars += summary.length;
        addBucket("compaction", "Compaction summary", summary.length, tokenEstimate(summary.length), {
          kind: "compaction",
          index,
        });
        return;
      }
      const stats = contentStats(message?.content ?? message?.summary ?? "");
      _projectionChars += stats.chars;
      if (stats.images > 0) {
        mediaCount += stats.images;
        mediaBytes += stats.imageBytes;
        addBucket("media", `${role} images`, stats.imageBytes, stats.images * 1000, {
          kind: "message",
          messageID: `msg_${index}`,
          index,
        });
      }
      if (role === "assistant") {
        const textChars = Math.max(0, stats.chars - stats.reasoningChars - stats.toolChars);
        if (textChars > 0) {
          addBucket("chat", "Assistant text", textChars, tokenEstimate(textChars), {
            kind: "message",
            index,
          });
        }
        if (stats.reasoningChars > 0) {
          addBucket("reasoning", "Reasoning", stats.reasoningChars, tokenEstimate(stats.reasoningChars), {
            kind: "part",
            index,
          });
        }
        if (stats.toolChars > 0) {
          addBucket("shell", "Tool calls", stats.toolChars, tokenEstimate(stats.toolChars), {
            kind: "part",
            index,
          });
        }
      } else if (role === "toolResult") {
        addBucket("shell", "Tool result", stats.chars, tokenEstimate(stats.chars), {
          kind: "message",
          index,
        });
      } else if (role === "custom" || role === "bashExecution") {
        addBucket("notices", role === "custom" ? "Custom message" : "Shell", stats.chars, tokenEstimate(stats.chars), {
          kind: "message",
          index,
        });
      } else {
        addBucket("chat", role === "user" ? "User message" : "Message", stats.chars, tokenEstimate(stats.chars), {
          kind: "message",
          index,
        });
      }
    });

    const entryIds = entryMessageIds(branch as SessionEntry[], this.messageIds.forSession(snap.rawId));
    const steps: Record<string, unknown>[] = [];
    let previousPrompt = 0;
    let lastUsage: Record<string, unknown> | undefined;
    let lastAssistantPrompt = 0;
    let seq = 0;
    for (const entry of contextEntries) {
      if (entry?.type !== "message" || entry.message?.role !== "assistant") continue;
      const usage = entry.message.usage;
      if (!isRecord(usage)) continue;
      const input = asNumber(usage.input) ?? 0;
      const output = asNumber(usage.output) ?? 0;
      const reasoning = asNumber(usage.reasoning) ?? 0;
      const cacheRead = asNumber(usage.cacheRead) ?? 0;
      const cacheWrite = asNumber(usage.cacheWrite) ?? 0;
      const prompt = input + cacheRead + cacheWrite;
      const messageID = entryIds.get(String(entry.id)) ?? `msg_${String(entry.id)}`;
      steps.push({
        seq,
        messageID,
        prompt,
        input,
        output,
        reasoning,
        cacheRead,
        cacheWrite,
        delta: prompt - previousPrompt,
        primary: "chat",
        label: String(entry.message.stopReason ?? "step"),
      });
      seq += 1;
      previousPrompt = prompt;
      lastUsage = usage;
      lastAssistantPrompt = prompt;
    }

    const sessionCache = { input: 0, cacheRead: 0, cacheWrite: 0 };
    for (const entry of branch) {
      if (entry?.type !== "message" || entry.message?.role !== "assistant" || !isRecord(entry.message.usage)) continue;
      sessionCache.input += asNumber(entry.message.usage.input) ?? 0;
      sessionCache.cacheRead += asNumber(entry.message.usage.cacheRead) ?? 0;
      sessionCache.cacheWrite += asNumber(entry.message.usage.cacheWrite) ?? 0;
    }
    const lastCache = lastUsage
      ? {
          input: asNumber(lastUsage.input) ?? 0,
          cacheRead: asNumber(lastUsage.cacheRead) ?? 0,
          cacheWrite: asNumber(lastUsage.cacheWrite) ?? 0,
        }
      : { input: 0, cacheRead: 0, cacheWrite: 0 };

    let messageTokens = 0;
    for (const bucket of buckets.values()) messageTokens += bucket.tokens;
    const knownContextTokens = asNumber(contextUsage?.tokens);
    const estimatedTotal = knownContextTokens ?? (lastAssistantPrompt > 0 ? lastAssistantPrompt : baselineTokens + messageTokens);
    const measured = knownContextTokens ?? estimatedTotal;
    const limit = asNumber(contextUsage?.contextWindow) ?? asNumber(snap.model?.contextWindow) ?? 0;
    const modelRef = snap.model ? toModelRef(snap.model) : undefined;
    const promptSource = knownContextTokens !== undefined ? "live" : "estimated";

    const bucketList = [...buckets.values()]
      .sort((a, b) => b.tokens - a.tokens)
      .map((bucket) => ({
        id: bucket.id,
        tokens: bucket.tokens,
        count: bucket.count,
        items: [...bucket.items].sort((a, b) => Number(b.tokens) - Number(a.tokens)).slice(0, topItems),
      }));

    return {
      data: {
        sessionID: openCodeId,
        throughSeq: branch.length,
        compacted: compactionEntries.length > 0,
        compactionCount: compactionEntries.length,
        estimatedTotal,
        window: {
          measured,
          limit,
          lastOutput: lastUsage ? (asNumber(lastUsage.output) ?? 0) : 0,
          lastReasoning: lastUsage ? (asNumber(lastUsage.reasoning) ?? 0) : 0,
          ...(modelRef ? { model: modelRef } : {}),
        },
        cache: {
          last: lastCache,
          session: sessionCache,
          misses: 0,
        },
        media: { count: mediaCount, bytes: mediaBytes },
        prompt: {
          source: promptSource,
          system: [systemPart],
          tools: toolParts,
        },
        buckets: bucketList,
        steps,
      },
    };
  }

  async getSessionContextRaw(sessionID: string): Promise<Record<string, unknown>> {
    const snap = await this.sessionSnapshot(sessionID);
    const openCodeId = toOpenCodeSessionId(snap.rawId);
    const branch = snap.branch as any[];
    const projectionMessages = Array.isArray(snap.projection?.messages) ? (snap.projection.messages as any[]) : [];
    const systemPrompt = snap.binding?.ctx.getSystemPrompt?.() ?? "";
    let tools: any[] = [];
    if (snap.binding) {
      try {
        tools = snap.binding.pi.getAllTools() ?? [];
      } catch {
        tools = [];
      }
    }
    let contextUsage: { tokens?: number | null; contextWindow?: number } | undefined;
    if (snap.binding) {
      try {
        contextUsage = snap.binding.ctx.getContextUsage?.();
      } catch {
        contextUsage = undefined;
      }
    }
    const parts: Record<string, unknown>[] = [];
    let offsetTokens = 0;
    const pushPart = (part: Record<string, unknown>) => {
      const tokens = Number(part.tokens ?? 0);
      parts.push({ ...part, index: parts.length, offsetTokens });
      offsetTokens += tokens;
    };
    if (systemPrompt.length > 0) {
      pushPart({
        slot: "system",
        wire: "system",
        role: "system",
        category: "baseline",
        title: "System prompt",
        chars: systemPrompt.length,
        tokens: tokenEstimate(systemPrompt.length),
        ref: { kind: "system", source: "pi" },
      });
    }
    for (const tool of tools) {
      const serialized = JSON.stringify(tool.parameters ?? {});
      const chars = serialized.length + String(tool.description ?? "").length;
      pushPart({
        slot: "tools",
        wire: "tools",
        role: "system",
        category: "baseline",
        title: String(tool.name ?? "tool"),
        chars,
        tokens: tokenEstimate(chars),
        ref: { kind: "tools", source: String(tool.sourceInfo?.source ?? "pi"), name: String(tool.name ?? "tool") },
      });
    }
    const entryIds = entryMessageIds(branch as SessionEntry[], this.messageIds.forSession(snap.rawId));
    const contextEntries = snap.contextEntries as any[];
    const entryIdByMessageIndex = new Map<number, string>();
    let contextEntryIndex = 0;
    for (const entry of contextEntries) {
      if (entry?.type === "message") {
        const id = entryIds.get(String(entry.id));
        if (id) entryIdByMessageIndex.set(contextEntryIndex, id);
      }
      contextEntryIndex += 1;
    }
    projectionMessages.forEach((message, index) => {
      const role = String(message?.role ?? "unknown");
      let stats = contentStats(message?.content ?? "");
      let category = "chat";
      let title = role;
      let wire = "message";
      let rawRole = role === "toolResult" ? "tool" : role === "assistant" ? "assistant" : role === "user" ? "user" : "system";
      let ref: Record<string, unknown> = { kind: "message", index };
      if (role === "compactionSummary") {
        const summary = String(message.summary ?? "");
        stats = { chars: summary.length, text: summary, images: 0, imageBytes: 0, reasoningChars: 0, toolChars: 0 };
        category = "compaction";
        title = "Compaction summary";
        wire = "compaction";
        ref = { kind: "compaction", index };
      } else if (role === "toolResult") {
        category = "shell";
        title = "Tool result";
      } else if (role === "assistant") {
        title = "Assistant message";
      } else if (role === "user") {
        title = "User message";
      }
      const messageID = entryIdByMessageIndex.get(index);
      if (messageID) ref = { ...ref, messageID };
      pushPart({
        slot: "messages",
        wire,
        role: rawRole,
        category,
        title,
        chars: stats.chars,
        tokens: tokenEstimate(stats.chars),
        ref,
      });
    });
    const knownTokens = asNumber(contextUsage?.tokens);
    const measuredPrompt = knownTokens ?? offsetTokens;
    return {
      data: {
        sessionID: openCodeId,
        throughSeq: branch.length,
        source: knownTokens !== undefined ? "live" : "estimated",
        ...(snap.model ? { model: toModelRef(snap.model) } : {}),
        measuredPrompt,
        parts,
      },
    };
  }

  async addSynthetic(sessionID: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Synthetic body must be a JSON object");
    const text = body.text;
    if (typeof text !== "string") throw new HttpError(400, "InvalidRequestError", "text is required and must be a string");
    const requestedId = asString(body.id)?.trim();
    if (requestedId !== undefined && (requestedId.length === 0 || requestedId.length > 256)) {
      throw new HttpError(400, "InvalidRequestError", "id must be a non-empty string up to 256 characters");
    }
    const description = asString(body.description);
    const metadata = isRecord(body.metadata) ? body.metadata : undefined;
    const delivery = body.delivery === undefined || body.delivery === null ? "steer" : body.delivery;
    if (delivery !== "steer" && delivery !== "queue") {
      throw new HttpError(400, "InvalidRequestError", "delivery must be 'steer' or 'queue'");
    }
    const resume = body.resume !== false;
    const openCodeId = toOpenCodeSessionId(toPiSessionId(sessionID));
    if (requestedId) {
      try {
        const { messages } = await this.transcriptFor(sessionID);
        const found = messages.find((message) => message.id === requestedId);
        if (found) {
          if (found.type !== "synthetic") {
            throw new HttpError(409, "ConflictError", "This message ID belongs to a different transcript item");
          }
          return {
            data: {
              id: found.id,
              sessionID: openCodeId,
              time: found.time,
              type: "synthetic",
              delivery,
              payload: {
                text: asString(found.text) ?? "",
                ...(asString(found.description) ? { description: asString(found.description) } : {}),
                ...(isRecord(found.metadata) ? { metadata: found.metadata } : {}),
              },
            },
          };
        }
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) throw error;
        if (error instanceof HttpError && error.status === 404) throw error;
      }
    }
    const binding = await this.ensureActiveSession(sessionID);
    const rawId = binding.sessionId;
    const id = requestedId ?? `msg_${randomBase64Url(12)}`;
    const created = this.now();
    const item: Record<string, unknown> = {
      id,
      sessionID: openCodeId,
      time: { created },
      type: "synthetic",
      delivery,
      payload: {
        text,
        ...(description ? { description } : {}),
        ...(metadata ? { metadata } : {}),
      },
    };
    let inbox = this.inboxItems.get(rawId);
    if (!inbox) {
      inbox = new Map();
      this.inboxItems.set(rawId, inbox);
    }
    inbox.set(id, item);
    this.events.publish("session.inbox.enqueued", { sessionID: openCodeId, inboxID: id, item }, { directory: binding.cwd });
    try {
      binding.pi.sendMessage(
        {
          customType: "opencode-synthetic",
          content: text,
          display: true,
          details: { id, description, metadata, delivery, synthetic: true },
        },
        { triggerTurn: resume, deliverAs: delivery === "queue" ? "followUp" : "steer" },
      );
    } catch (error) {
      inbox.delete(id);
      this.events.publish("session.inbox.cancelled", { sessionID: openCodeId, inboxID: id }, { directory: binding.cwd });
      throw new HttpError(500, "PromptDispatchError", `Could not submit synthetic input to Pi: ${errorMessage(error)}`);
    }
    return { data: item };
  }

  private async assertSessionExists(sessionID: string): Promise<string> {
    const rawId = toPiSessionId(sessionID);
    const record = await this.findStoredSession(rawId);
    if (!record) throw new HttpError(404, "SessionNotFoundError", "Session not found");
    return rawId;
  }

  async listInstructionEntries(sessionID: string): Promise<Record<string, unknown>> {
    const rawId = await this.assertSessionExists(sessionID);
    const entries = this.instructions.forSession(rawId);
    return { data: Object.entries(entries).map(([key, value]) => ({ key, value })) };
  }

  async putInstructionEntry(sessionID: string, key: string, body: unknown): Promise<void> {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) {
      throw new HttpError(400, "InvalidRequestError", "Instruction key must match ^[a-z0-9][a-z0-9._-]*$");
    }
    if (!isRecord(body) || !("value" in body)) {
      throw new HttpError(400, "InvalidRequestError", "Body must contain value");
    }
    const rawId = await this.assertSessionExists(sessionID);
    const value = body.value;
    const bytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
    if (bytes > 256 * 1024) {
      throw new HttpError(413, "InstructionEntryValueTooLargeError", "Instruction entry is too large (maximum 256 KiB)");
    }
    this.instructions.put(rawId, key, value);
    this.events.publish(
      "session.instructions.updated",
      {
        sessionID: toOpenCodeSessionId(rawId),
        text: typeof value === "string" ? value : JSON.stringify(value),
        delta: { [key]: value },
      },
      { directory: this.requireBinding().cwd },
    );
  }

  async deleteInstructionEntry(sessionID: string, key: string): Promise<void> {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) {
      throw new HttpError(400, "InvalidRequestError", "Instruction key must match ^[a-z0-9][a-z0-9._-]*$");
    }
    const rawId = await this.assertSessionExists(sessionID);
    this.instructions.delete(rawId, key);
    this.events.publish(
      "session.instructions.updated",
      { sessionID: toOpenCodeSessionId(rawId), text: "", delta: { [key]: null } },
      { directory: this.requireBinding().cwd },
    );
  }

  async readSkillFile(skillID: string, segments: string[]): Promise<{ buffer: Buffer }> {
    const binding = this.requireBinding();
    let commands: any[] = [];
    try {
      commands = binding.pi.getCommands() as unknown as any[];
    } catch {
      commands = [];
    }
    let skillPath: string | undefined;
    for (const command of commands) {
      if (command?.source !== "skill") continue;
      const rawName = String(command.name ?? "");
      const name = rawName.startsWith("skill:") ? rawName.slice("skill:".length) : rawName;
      if (name === skillID || rawName === skillID) {
        skillPath = String(command.sourceInfo?.path ?? "");
        break;
      }
    }
    if (!skillPath) throw new HttpError(404, "SkillNotFoundError", "Skill not found");
    if (!existsSync(skillPath)) throw new HttpError(404, "FileNotFoundError", "Skill file not found");
    const baseDir = dirname(skillPath);
    const relative = segments.length > 0 ? segments.join("/") : basename(skillPath);
    let resolved: { absolute: string };
    try {
      resolved = await resolveWithinRoot(baseDir, relative, { mustExist: true });
    } catch {
      throw new HttpError(404, "FileNotFoundError", "Skill file not found");
    }
    const info = await stat(resolved.absolute);
    if (!info.isFile()) throw new HttpError(404, "FileNotFoundError", "Skill file not found");
    let buffer = await readFile(resolved.absolute);
    if (basename(resolved.absolute) === "SKILL.md") {
      const text = buffer.toString("utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").replace(/^(?:\r?\n)+/, "");
      buffer = Buffer.from(text, "utf8");
    }
    return { buffer };
  }

  // ---------------------------------------------------------------------------
  // Shells
  // ---------------------------------------------------------------------------

  private shellInfo(record: ShellRecord): Record<string, unknown> {
    return {
      id: record.id,
      status: record.status,
      command: record.command,
      cwd: record.cwd,
      shell: record.shell,
      file: record.file,
      ...(record.pid !== undefined ? { pid: record.pid } : {}),
      ...(record.exit !== undefined ? { exit: record.exit } : {}),
      ...(record.signal !== undefined ? { signal: record.signal } : {}),
      metadata: record.metadata,
      time: {
        started: record.started,
        ...(record.completed !== undefined ? { completed: record.completed } : {}),
      },
    };
  }

  private shellOutputPage(record: ShellRecord, cursor: number, limit: number): Record<string, unknown> {
    const bytes = Buffer.from(record.output, "utf8");
    const size = bytes.length;
    const start = Math.min(Math.max(0, Math.trunc(cursor)), size);
    const max = Math.min(Math.max(1, Math.trunc(limit)), 1024 * 1024);
    const end = Math.min(size, start + max);
    return {
      output: bytes.subarray(start, end).toString("utf8"),
      cursor: end,
      size,
      truncated: end < size,
    };
  }

  private shellFilePath(id: string): string {
    const dir = join(this.tmpDir, "opencode-shells");
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // Best effort.
    }
    return join(dir, `${id}.log`);
  }

  private createShellRecord(input: {
    command: string;
    cwd: string;
    timeoutMs?: number;
    metadata?: Record<string, unknown>;
    sessionID?: string;
    projectCwd: string;
  }): ShellRecord {
    const id = `sh_${randomBase64Url(12)}`;
    const started = this.now();
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    if (input.sessionID) metadata.sessionID = input.sessionID;
    const record: ShellRecord = {
      id,
      status: "running",
      command: input.command,
      cwd: input.cwd,
      shell: process.env.SHELL || "/bin/sh",
      file: this.shellFilePath(id),
      metadata,
      started,
      output: "",
      projectCwd: input.projectCwd,
      sessionID: input.sessionID,
    };
    this.shells.set(id, record);
    return record;
  }

  private findToolShell(toolCallId: string): ShellRecord | undefined {
    const id = this.toolShells.get(toolCallId);
    return id ? this.shells.get(id) : undefined;
  }

  /**
   * Register (or reuse) the shell record for a Pi bash tool call. Called by the
   * background-capable bash tool before execution and by tool_execution_start.
   */
  prepareBashShell(toolCallId: string, command: string, cwd?: string): { id: string; file: string; command: string; cwd: string } {
    const existing = this.findToolShell(toolCallId);
    if (existing) {
      if (command) existing.command = command;
      if (cwd) existing.cwd = cwd;
      return { id: existing.id, file: existing.file, command: existing.command, cwd: existing.cwd };
    }
    const binding = this.binding;
    const projectCwd = binding?.cwd ?? cwd ?? process.cwd();
    const sessionID = binding ? toOpenCodeSessionId(binding.sessionId) : undefined;
    const record = this.createShellRecord({
      command,
      cwd: cwd ?? projectCwd,
      metadata: { ...(sessionID ? { sessionID } : {}), toolCallId },
      ...(sessionID ? { sessionID } : {}),
      projectCwd,
    });
    record.toolCallId = toolCallId;
    record.rawOutput = true;
    this.toolShells.set(toolCallId, record.id);
    this.events.publish("shell.created", { info: this.shellInfo(record) }, { directory: projectCwd });
    return { id: record.id, file: record.file, command: record.command, cwd: record.cwd };
  }

  appendBashShellOutput(shellID: string, text: string): void {
    const record = this.shells.get(shellID);
    if (!record || !text) return;
    record.rawOutput = true;
    record.output += text;
    if (record.output.length > 4 * 1024 * 1024) record.output = record.output.slice(-4 * 1024 * 1024);
    try {
      writeFileSync(record.file, record.output, "utf8");
    } catch {
      // Output capture is best effort.
    }
  }

  registerBashAbort(shellID: string, controller: AbortController | undefined): void {
    const record = this.shells.get(shellID);
    if (record) record.abort = controller;
  }

  registerBashPromote(shellID: string, promote: ShellRecord["promote"]): void {
    const record = this.shells.get(shellID);
    if (record) record.promote = promote;
  }

  clearBashControl(shellID: string): void {
    const record = this.shells.get(shellID);
    if (!record) return;
    record.abort = undefined;
    record.promote = undefined;
  }

  markBashBackground(shellID: string): void {
    const record = this.shells.get(shellID);
    if (!record) return;
    record.background = true;
    record.promote = undefined;
    record.metadata = { ...record.metadata, background: true };
  }

  private notifyBackgroundShell(
    record: ShellRecord,
    input: { state: "completed" | "cancelled" | "error"; text?: string; exit?: number; signal?: string },
  ): void {
    if (!record.sessionID) return;
    const binding = this.binding;
    if (!binding || toOpenCodeSessionId(binding.sessionId) !== record.sessionID) return;
    const exit = input.exit ?? record.exit;
    const signal = input.signal ?? record.signal;
    let body = input.text;
    if (body === undefined) {
      if (input.state === "cancelled") body = "Cancelled";
      else if (input.state === "error") body = record.output || "(no output)";
      else {
        const parts = [record.output || (exit === 0 ? "(no output, exit code 0)" : "(no output)")];
        if (exit !== undefined && exit !== 0) parts.push(`Exit code: ${exit}`);
        body = parts.join("\n\n");
      }
    }
    const attributes =
      `kind="shell" id="${escapeXmlAttribute(record.id)}" state="${input.state}" ` +
      `command="${escapeXmlAttribute(record.command)}"`;
    const text = `<background-result ${attributes}>\n${body}\n</background-result>`;
    const metadata: Record<string, unknown> = {
      source: "shell",
      shellID: record.id,
      state: input.state,
      ...(exit !== undefined ? { exit } : {}),
      ...(signal !== undefined ? { signal } : {}),
    };
    void this.addSynthetic(record.sessionID, {
      text,
      description: record.command,
      metadata,
      resume: true,
    }).catch(() => undefined);
  }

  completeBashShell(
    shellID: string,
    outcome: { exit?: number; signal?: string; output?: string; error?: string; timedOut?: boolean; timedOutMs?: number },
  ): void {
    const record = this.shells.get(shellID);
    if (!record) return;
    record.abort = undefined;
    record.promote = undefined;
    if (record.status === "running" || record.status === "timeout") {
      record.status = outcome.timedOut ? "timeout" : "exited";
    }
    if (outcome.output !== undefined && !record.rawOutput) record.output = outcome.output;
    if (outcome.exit !== undefined) record.exit = outcome.exit;
    if (outcome.signal !== undefined) record.signal = outcome.signal;
    record.completed = this.now();
    this.finishShell(record);
    if (record.background && !record.notified) {
      record.notified = true;
      if (outcome.timedOut) {
        const seconds = outcome.timedOutMs !== undefined ? outcome.timedOutMs / 1000 : undefined;
        const output = record.output || "(no output)";
        this.notifyBackgroundShell(record, {
          state: "error",
          text: `${output}\n\nCommand timed out${seconds !== undefined ? ` after ${seconds} seconds` : ""}. If it needs longer and isn't waiting for input, rerun with a larger timeout.`,
        });
      } else if (outcome.error !== undefined) {
        this.notifyBackgroundShell(record, {
          state: record.status === "killed" ? "cancelled" : "error",
          text: record.status === "killed" ? "Cancelled" : outcome.error,
        });
      } else {
        this.notifyBackgroundShell(record, { state: "completed", ...(outcome.exit !== undefined ? { exit: outcome.exit } : {}) });
      }
    }
  }

  async backgroundSession(sessionID: string): Promise<void> {
    const binding = await this.ensureActiveSession(sessionID);
    const openCodeId = toOpenCodeSessionId(binding.sessionId);
    const commands: string[] = [];
    for (const record of this.shells.values()) {
      if (record.sessionID !== openCodeId || record.status !== "running" || !record.promote) continue;
      const promote = record.promote;
      record.background = true;
      record.promote = undefined;
      record.metadata = { ...record.metadata, background: true };
      commands.push(record.command);
      promote("user");
    }
    if (commands.length === 0) return;
    const text = [
      "User requested that active blocking work be moved to the background.",
      "",
      "Backgrounded work:",
      ...commands.map((command) => `- shell: ${command}`),
      "",
      "The backgrounded work is still unfinished. Move on to other work if you can. If there is nothing else useful to do, finish your response. Do not wait, sleep, poll, or report the backgrounded work as complete until a later completion notification is added to the conversation.",
    ].join("\n");
    await this.addSynthetic(sessionID, { text, resume: true });
  }

  private startShellProcess(record: ShellRecord, timeoutMs?: number): void {
    const shell = record.shell || "/bin/sh";
    let child: ChildProcess;
    try {
      child = spawn(shell, ["-c", record.command], {
        cwd: record.cwd,
        env: {
          ...process.env,
          TERM: "dumb",
          NO_COLOR: "1",
          COLORTERM: "",
          PAGER: "cat",
          GIT_PAGER: "cat",
          GH_PAGER: "cat",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      record.status = "exited";
      record.exit = 1;
      record.completed = this.now();
      this.publishShellExited(record);
      return;
    }
    record.child = child;
    record.pid = child.pid;
    const append = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!text) return;
      record.output += text;
      if (record.output.length > 4 * 1024 * 1024) record.output = record.output.slice(-4 * 1024 * 1024);
      try {
        writeFileSync(record.file, record.output, "utf8");
      } catch {
        // Output capture is best effort.
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", () => {
      if (!this.shells.has(record.id)) return;
      record.status = "exited";
      record.exit = 1;
      record.completed = this.now();
      this.finishShell(record);
    });
    child.on("close", (code, signal) => {
      if (!this.shells.has(record.id)) return;
      if (record.status === "running") record.status = "exited";
      if (record.status === "exited") record.exit = typeof code === "number" ? code : undefined;
      if (signal) record.signal = signal;
      record.completed = this.now();
      this.finishShell(record);
    });
    if (timeoutMs && timeoutMs > 0) {
      record.timeoutTimer = setTimeout(() => {
        if (record.status !== "running") return;
        record.status = "timeout";
        try {
          child.kill("SIGTERM");
          setTimeout(() => {
            try {
              if (record.status === "timeout") child.kill("SIGKILL");
            } catch {
              // Already gone.
            }
          }, 1000).unref?.();
        } catch {
          // Already gone.
        }
        record.completed = this.now();
        this.finishShell(record);
      }, timeoutMs);
      record.timeoutTimer.unref?.();
    }
  }

  private finishShell(record: ShellRecord): void {
    if (record.timeoutTimer) {
      clearTimeout(record.timeoutTimer);
      record.timeoutTimer = undefined;
    }
    this.publishShellExited(record);
    if (record.sessionID && record.messageID) {
      const binding = this.binding;
      if (binding && toOpenCodeSessionId(binding.sessionId) === record.sessionID) {
        try {
          binding.pi.appendEntry("opencode-shell", {
            id: record.messageID,
            shellID: record.id,
            command: record.command,
            status: record.status,
            ...(record.exit !== undefined ? { exit: record.exit } : {}),
            started: record.started,
            ...(record.completed !== undefined ? { completed: record.completed } : {}),
            output: record.output.slice(0, 200_000),
          });
        } catch {
          // Persisting the transcript row is best effort.
        }
      }
      this.events.publish(
        "session.shell.ended",
        {
          sessionID: record.sessionID,
          shell: this.shellInfo(record),
          output: this.shellOutputPage(record, 0, 65536),
        },
        { directory: record.projectCwd },
      );
    }
  }

  private publishShellExited(record: ShellRecord): void {
    this.events.publish(
      "shell.exited",
      {
        id: record.id,
        status: record.status,
        ...(record.exit !== undefined ? { exit: record.exit } : {}),
      },
      { directory: record.projectCwd },
    );
  }

  async listShells(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const data = [...this.shells.values()]
      .filter((record) => record.status === "running" && sameDirectory(record.projectCwd, binding.cwd))
      .map((record) => this.shellInfo(record));
    return { location: { directory: binding.cwd }, data };
  }

  async createShell(body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const command = asString(body.command);
    if (!command) throw new HttpError(400, "InvalidRequestError", "command is required");
    const binding = this.requireBinding();
    let cwd = binding.cwd;
    if (body.cwd !== undefined && body.cwd !== null) {
      const requested = asString(body.cwd);
      if (!requested) throw new HttpError(400, "InvalidRequestError", "cwd must be a string");
      try {
        const resolved = await resolveWithinRoot(binding.cwd, requested, { mustExist: true });
        const info = await stat(resolved.absolute);
        if (!info.isDirectory()) throw new HttpError(400, "InvalidRequestError", "cwd must be a directory");
        cwd = resolved.absolute;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(404, "NotFoundError", "cwd not found");
      }
    }
    const timeoutRaw = body.timeout;
    let timeoutMs: number | undefined;
    if (timeoutRaw !== undefined && timeoutRaw !== null) {
      if (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw < 0) {
        throw new HttpError(400, "InvalidRequestError", "timeout must be a non-negative number");
      }
      timeoutMs = timeoutRaw;
    }
    const metadata = isRecord(body.metadata) ? body.metadata : {};
    const record = this.createShellRecord({
      command,
      cwd,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      metadata,
      projectCwd: binding.cwd,
    });
    this.startShellProcess(record, timeoutMs);
    this.events.publish("shell.created", { info: this.shellInfo(record) }, { directory: binding.cwd });
    return { location: { directory: binding.cwd }, data: this.shellInfo(record) };
  }

  async getShell(id: string): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const record = this.shells.get(id);
    if (!record || !sameDirectory(record.projectCwd, binding.cwd)) {
      throw new HttpError(404, "ShellNotFoundError", `Shell command not found: ${id}`);
    }
    return { location: { directory: binding.cwd }, data: this.shellInfo(record) };
  }

  async getShellOutput(id: string, cursor: number, limit: number): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const record = this.shells.get(id);
    if (!record || !sameDirectory(record.projectCwd, binding.cwd)) {
      throw new HttpError(404, "ShellNotFoundError", `Shell command not found: ${id}`);
    }
    return { location: { directory: binding.cwd }, data: this.shellOutputPage(record, cursor, limit) };
  }

  async deleteShell(id: string): Promise<void> {
    const record = this.shells.get(id);
    if (!record) return;
    if (record.timeoutTimer) {
      clearTimeout(record.timeoutTimer);
      record.timeoutTimer = undefined;
    }
    if (record.status === "running") {
      record.status = "killed";
      record.completed = this.now();
      try {
        if (record.abort) record.abort.abort();
        else record.child?.kill("SIGTERM");
      } catch {
        // Already gone.
      }
      if (record.background && !record.notified) {
        record.notified = true;
        this.notifyBackgroundShell(record, { state: "cancelled", text: "Cancelled" });
      }
      this.publishShellExited(record);
    }
    this.shells.delete(id);
    this.events.publish("shell.deleted", { id }, { directory: record.projectCwd });
  }

  async runSessionShell(sessionID: string, body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const command = asString(body.command);
    if (!command) throw new HttpError(400, "InvalidRequestError", "command is required");
    const binding = await this.ensureActiveSession(sessionID);
    const openCodeId = toOpenCodeSessionId(binding.sessionId);
    const record = this.createShellRecord({
      command,
      cwd: binding.cwd,
      metadata: { ...(asString(body.id) ? { messageID: asString(body.id) } : {}) },
      sessionID: openCodeId,
      projectCwd: binding.cwd,
    });
    const started = this.events.publish(
      "session.shell.started",
      { sessionID: openCodeId, shell: this.shellInfo(record) },
      { directory: binding.cwd },
    );
    record.messageID = started.id.startsWith("evt_") ? `msg_${started.id.slice(4)}` : started.id;
    this.startShellProcess(record);
    this.events.publish("shell.created", { info: this.shellInfo(record) }, { directory: binding.cwd });
  }

  // ---------------------------------------------------------------------------
  // Artifacts
  // ---------------------------------------------------------------------------

  private artifactConfigFile(cwd: string): string {
    return join(cwd, "opencode.json");
  }

  private readArtifactConfig(cwd: string): { document?: Record<string, unknown>; file: string } {
    const file = this.artifactConfigFile(cwd);
    if (!existsSync(file)) return { file };
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (isRecord(parsed)) return { file, document: parsed };
    } catch {
      // Treat unreadable config as absent document; the mobile flow reports it as broken.
    }
    return { file };
  }

  private artifactsEnabled(cwd: string): boolean {
    const { document } = this.readArtifactConfig(cwd);
    if (!document || !isRecord(document.experimental)) return false;
    return document.experimental.artifacts === true;
  }

  async listConfigDocuments(): Promise<Record<string, unknown>[]> {
    const binding = this.requireBinding();
    const cwd = binding.cwd;
    const { file, document } = this.readArtifactConfig(cwd);
    const entries: Record<string, unknown>[] = [{ type: "directory", path: cwd }];
    if (document) entries.push({ type: "document", path: file, info: document });
    return entries;
  }

  private artifactRoot(projectID: string): string {
    return join(this.stateDir, "artifacts", projectID);
  }

  private artifactDir(projectID: string, artifactID: string): string {
    return join(this.artifactRoot(projectID), artifactID);
  }

  private readArtifactMeta(projectID: string, artifactID: string): Record<string, unknown> | undefined {
    try {
      const file = join(this.artifactDir(projectID, artifactID), "meta.json");
      if (!existsSync(file)) return undefined;
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private listArtifactMetas(projectID: string): Record<string, unknown>[] {
    const root = this.artifactRoot(projectID);
    if (!existsSync(root)) return [];
    const out: Record<string, unknown>[] = [];
    try {
      for (const id of readdirSync(root)) {
        const meta = this.readArtifactMeta(projectID, id);
        if (meta) out.push(meta);
      }
    } catch {
      // Ignore unreadable artifact store.
    }
    return out;
  }

  private artifactInfo(meta: Record<string, unknown>): Record<string, unknown> {
    return {
      id: meta.id,
      provider: meta.provider ?? "local",
      ...(meta.sessionID ? { sessionID: meta.sessionID } : {}),
      title: meta.title,
      entry: meta.entry,
      url: meta.url,
      visibility: meta.visibility ?? "local",
      time: meta.time,
    };
  }

  private normalizeArtifactFiles(raw: unknown): Record<string, Buffer> {
    if (!isRecord(raw)) throw new HttpError(400, "InvalidRequestError", "files must be an object");
    const files: Record<string, Buffer> = {};
    let total = 0;
    for (const [rawPath, value] of Object.entries(raw)) {
      if (typeof value !== "string") throw new HttpError(400, "InvalidRequestError", "Artifact file contents must be strings");
      const normalized = rawPath
        .replaceAll("\\", "/")
        .replace(/^(?:\.\/)+/u, "")
        .replace(/^\/+/u, "");
      const segments = normalized.split("/");
      if (!normalized || normalized.includes("\0") || segments.some((part) => !part || part === "." || part === "..")) {
        throw new HttpError(400, "InvalidRequestError", `Artifact file path must stay relative: ${JSON.stringify(rawPath)}`);
      }
      const buffer = Buffer.from(value, "utf8");
      if (buffer.length > 25 * 1024 * 1024) throw new HttpError(400, "InvalidRequestError", "Artifact file is over the 25 MiB limit");
      total += buffer.length;
      if (total > 100 * 1024 * 1024) throw new HttpError(400, "InvalidRequestError", "Artifact is over the 100 MiB limit");
      files[segments.join("/")] = buffer;
    }
    if (Object.keys(files).length === 0) throw new HttpError(400, "InvalidRequestError", "Artifact must include at least one file");
    return files;
  }

  private writeArtifactFiles(projectID: string, artifactID: string, files: Record<string, Buffer>, replace: boolean): void {
    const dir = this.artifactDir(projectID, artifactID);
    if (replace && existsSync(dir)) {
      for (const entry of readdirSync(dir)) {
        if (entry === "meta.json") continue;
        rmSync(join(dir, entry), { recursive: true, force: true });
      }
    }
    for (const [relative, buffer] of Object.entries(files)) {
      const target = join(dir, ...relative.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buffer);
    }
  }

  async listArtifacts(sessionID?: string, provider?: string): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    if (!this.artifactsEnabled(binding.cwd)) {
      throw new HttpError(403, "ForbiddenError", "Artifacts are disabled; set experimental.artifacts in config");
    }
    const projectID = this.projectId(binding.cwd);
    const data = this.listArtifactMetas(projectID)
      .map((meta) => this.artifactInfo(meta))
      .filter((info) => (!sessionID || info.sessionID === sessionID) && (!provider || info.provider === provider))
      .sort((a, b) => Number((b.time as any)?.updated ?? 0) - Number((a.time as any)?.updated ?? 0));
    return { location: { directory: binding.cwd }, data };
  }

  listArtifactProviders(): Record<string, unknown>[] {
    return [
      {
        id: "local",
        name: "Local",
        capabilities: ["static"],
        audiences: ["local"],
        defaultAudience: "local",
        default: true,
      },
    ];
  }

  async createArtifact(body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const binding = this.requireBinding();
    if (!this.artifactsEnabled(binding.cwd)) {
      throw new HttpError(403, "ForbiddenError", "Artifacts are disabled; set experimental.artifacts in config");
    }
    const title = asString(body.title)?.trim();
    if (!title) throw new HttpError(400, "InvalidRequestError", "Artifact title must not be empty");
    const files = this.normalizeArtifactFiles(body.files);
    const entry = asString(body.entry)?.trim() || (files["index.html"] ? "index.html" : files["index.md"] ? "index.md" : Object.keys(files)[0]!);
    if (!(entry in files)) throw new HttpError(400, "InvalidRequestError", "Artifact entry file is not in files");
    const projectID = this.projectId(binding.cwd);
    const id = `art_${randomBase64Url(12)}`;
    const now = this.now();
    const sessionID = asString(body.sessionID)?.trim();
    const meta: Record<string, unknown> = {
      id,
      provider: "local",
      ...(sessionID ? { sessionID } : {}),
      title,
      entry,
      url: `/api/experimental/artifacts/${id}/view/`,
      visibility: "local",
      time: { created: now, updated: now },
    };
    mkdirSync(this.artifactDir(projectID, id), { recursive: true });
    this.writeArtifactFiles(projectID, id, files, false);
    writeFileSync(join(this.artifactDir(projectID, id), "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    this.events.publish("artifact.updated", { id }, { directory: binding.cwd });
    return { location: { directory: binding.cwd }, data: this.artifactInfo(meta) };
  }

  async getArtifact(artifactID: string): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    if (!this.artifactsEnabled(binding.cwd)) {
      throw new HttpError(403, "ForbiddenError", "Artifacts are disabled; set experimental.artifacts in config");
    }
    const meta = this.readArtifactMeta(this.projectId(binding.cwd), artifactID);
    if (!meta) throw new HttpError(404, "ArtifactNotFoundError", `Artifact not found: ${artifactID}`);
    return { location: { directory: binding.cwd }, data: this.artifactInfo(meta) };
  }

  async updateArtifact(artifactID: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const binding = this.requireBinding();
    if (!this.artifactsEnabled(binding.cwd)) {
      throw new HttpError(403, "ForbiddenError", "Artifacts are disabled; set experimental.artifacts in config");
    }
    const projectID = this.projectId(binding.cwd);
    const meta = this.readArtifactMeta(projectID, artifactID);
    if (!meta) throw new HttpError(404, "ArtifactNotFoundError", `Artifact not found: ${artifactID}`);
    if (body.files !== undefined) {
      const files = this.normalizeArtifactFiles(body.files);
      this.writeArtifactFiles(projectID, artifactID, files, true);
      const entry = asString(body.entry)?.trim() || (files["index.html"] ? "index.html" : files["index.md"] ? "index.md" : Object.keys(files)[0]!);
      meta.entry = entry;
    } else if (asString(body.entry)?.trim()) {
      meta.entry = asString(body.entry)!.trim();
    }
    if (asString(body.title)?.trim()) meta.title = asString(body.title)!.trim();
    if (asString(body.sessionID)?.trim()) meta.sessionID = asString(body.sessionID)!.trim();
    meta.time = { created: (meta.time as any)?.created ?? this.now(), updated: this.now() };
    writeFileSync(join(this.artifactDir(projectID, artifactID), "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    this.events.publish("artifact.updated", { id: artifactID }, { directory: binding.cwd });
    return { location: { directory: binding.cwd }, data: this.artifactInfo(meta) };
  }

  async deleteArtifact(artifactID: string): Promise<void> {
    const binding = this.requireBinding();
    if (!this.artifactsEnabled(binding.cwd)) {
      throw new HttpError(403, "ForbiddenError", "Artifacts are disabled; set experimental.artifacts in config");
    }
    const projectID = this.projectId(binding.cwd);
    const meta = this.readArtifactMeta(projectID, artifactID);
    if (!meta) throw new HttpError(404, "ArtifactNotFoundError", `Artifact not found: ${artifactID}`);
    rmSync(this.artifactDir(projectID, artifactID), { recursive: true, force: true });
    this.events.publish("artifact.updated", { id: artifactID }, { directory: binding.cwd });
  }

  async readArtifactFile(artifactID: string, segments: string[]): Promise<{ buffer: Buffer; contentType: string }> {
    const binding = this.requireBinding();
    if (!this.artifactsEnabled(binding.cwd)) {
      throw new HttpError(403, "ForbiddenError", "Artifacts are disabled; set experimental.artifacts in config");
    }
    const projectID = this.projectId(binding.cwd);
    const meta = this.readArtifactMeta(projectID, artifactID);
    if (!meta) throw new HttpError(404, "ArtifactNotFoundError", `Artifact not found: ${artifactID}`);
    const requested = segments.length > 0 && segments.join("/").trim() ? segments.join("/") : String(meta.entry ?? "index.html");
    let resolved: { absolute: string };
    try {
      resolved = await resolveWithinRoot(this.artifactDir(projectID, artifactID), requested, { mustExist: true });
    } catch {
      throw new HttpError(404, "FileNotFoundError", "Artifact file not found");
    }
    const info = await stat(resolved.absolute);
    if (!info.isFile()) throw new HttpError(404, "FileNotFoundError", "Artifact file not found");
    const buffer = await readFile(resolved.absolute);
    let contentType = contentTypeForPath(resolved.absolute);
    if (contentType.startsWith("text/") && !contentType.includes("charset")) contentType += "; charset=utf-8";
    return { buffer, contentType };
  }

  async generateText(sessionID: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Generate body must be a JSON object");
    const prompt = body.prompt;
    if (typeof prompt !== "string") throw new HttpError(400, "InvalidRequestError", "prompt is required and must be a string");
    const binding = await this.ensureActiveSession(sessionID);
    const model = binding.ctx.model as any;
    if (!model) throw new HttpError(503, "ModelUnavailableError", "No model is selected in Pi");
    const registry = binding.ctx.modelRegistry as any;
    if (typeof registry?.complete !== "function") {
      throw new HttpError(503, "ModelUnavailableError", "The Pi model registry cannot generate text");
    }
    const projection = binding.ctx.sessionManager.buildSessionProjection() as any;
    const messages = [
      ...projectionToLlmMessages(Array.isArray(projection?.messages) ? projection.messages : []),
      { role: "user", content: prompt, timestamp: this.now() },
    ];
    let result: any;
    try {
      result = await registry.complete(
        model,
        { systemPrompt: binding.ctx.getSystemPrompt(), messages },
        {},
      );
    } catch (error) {
      throw new HttpError(503, "ModelRequestError", errorMessage(error) || "Model request failed");
    }
    if (!result || result.stopReason === "error" || result.stopReason === "aborted") {
      throw new HttpError(503, "ModelRequestError", asString(result?.errorMessage) ?? "Model request failed");
    }
    const text = extractText(result.content);
    const tokens = toOpenCodeTokens(result.usage) ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    const cost = usageCostTotal(result.usage);
    try {
      binding.pi.appendUsage({
        kind: "generate",
        provider: String(model.provider ?? ""),
        model: String(model.id ?? ""),
        usage: result.usage,
        note: "side question",
      });
    } catch {
      // Usage accounting is best effort; the answer itself is still valid.
    }
    return { data: { text, tokens, cost } };
  }

  // ---------------------------------------------------------------------------
  // MCP runtime mutations / plugins
  // ---------------------------------------------------------------------------

  private runtimeMcpConfigs = new Map<string, { name: string; config: Record<string, unknown>; disabled: boolean }>();

  private mapMcpConfig(raw: Record<string, unknown>): Record<string, unknown> {
    if (raw.type === "remote" || typeof raw.url === "string") {
      const url = asString(raw.url);
      if (!url) throw new HttpError(400, "InvalidRequestError", "Remote MCP server needs url");
      return {
        url,
        ...(isRecord(raw.headers) ? { headers: raw.headers } : {}),
        ...(raw.disabled === true ? { enabled: false } : {}),
      };
    }
    const command = raw.type === "local" || Array.isArray(raw.command) ? raw.command : undefined;
    if (!Array.isArray(command) || command.length === 0 || command.some((part) => typeof part !== "string")) {
      throw new HttpError(400, "InvalidRequestError", "Local MCP server needs command array");
    }
    return {
      command: command[0],
      args: command.slice(1),
      ...(isRecord(raw.environment) ? { env: raw.environment } : {}),
      ...(asString(raw.cwd) ? { cwd: asString(raw.cwd) } : {}),
      ...(raw.disabled === true ? { enabled: false } : {}),
    };
  }

  private configuredMcpConfig(name: string): Record<string, unknown> | undefined {
    const binding = this.requireBinding();
    const agentDir = dirname(this.stateDir);
    const files = [join(agentDir, "mcp.json"), join(binding.cwd, ".pi", "mcp.json")];
    let found: Record<string, unknown> | undefined;
    for (const file of files) {
      try {
        if (!existsSync(file)) continue;
        const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
        const entries = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;
        if (entries && isRecord(entries[name])) found = entries[name] as Record<string, unknown>;
      } catch {
        // Ignore unreadable config.
      }
    }
    return found;
  }

  async addMcpServer(name: string, body: unknown): Promise<void> {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new HttpError(400, "InvalidRequestError", "Invalid MCP server name");
    if (!isRecord(body) || !isRecord(body.config)) {
      throw new HttpError(400, "InvalidRequestError", "Body must contain config");
    }
    const binding = this.requireBinding();
    const mapped = this.mapMcpConfig(body.config);
    try {
      binding.pi.registerMcpServer(name, mapped as any);
    } catch (error) {
      throw new HttpError(400, "InvalidRequestError", errorMessage(error));
    }
    this.runtimeMcpConfigs.set(name, { name, config: mapped, disabled: false });
  }

  async removeMcpServer(name: string): Promise<void> {
    const binding = this.requireBinding();
    const stored = this.runtimeMcpConfigs.get(name);
    if (!stored && !this.configuredMcpConfig(name)) {
      throw new HttpError(404, "McpServerNotFoundError", `MCP server not found: ${name}`);
    }
    try {
      binding.pi.unregisterMcpServer(name);
    } catch {
      // Best effort.
    }
    this.runtimeMcpConfigs.delete(name);
  }

  async setMcpConnected(name: string, connected: boolean): Promise<void> {
    const binding = this.requireBinding();
    if (connected) {
      const stored = this.runtimeMcpConfigs.get(name);
      const raw = stored?.config ?? this.configuredMcpConfig(name);
      if (!raw) throw new HttpError(404, "McpServerNotFoundError", `MCP server not found: ${name}`);
      const mapped = stored ? stored.config : this.mapMcpConfig(raw);
      try {
        binding.pi.registerMcpServer(name, mapped as any);
      } catch (error) {
        throw new HttpError(400, "InvalidRequestError", errorMessage(error));
      }
      this.runtimeMcpConfigs.set(name, { name, config: mapped, disabled: false });
    } else {
      if (!this.runtimeMcpConfigs.has(name) && !this.configuredMcpConfig(name)) {
        throw new HttpError(404, "McpServerNotFoundError", `MCP server not found: ${name}`);
      }
      try {
        binding.pi.unregisterMcpServer(name);
      } catch {
        // Best effort.
      }
      const stored = this.runtimeMcpConfigs.get(name);
      const config = stored?.config ?? this.configuredMcpConfig(name) ?? {};
      this.runtimeMcpConfigs.set(name, { name, config, disabled: true });
    }
  }

  private requireWorktreeProject(projectID: unknown): { id: string; canonical: string } {
    const id = asString(projectID)?.trim();
    if (!id) throw new HttpError(400, "InvalidRequestError", "projectID is required");
    const canonical = this.projectDirs.get(id);
    if (!canonical) throw projectNotFoundError(id);
    this.worktreeManager.registerProject(id, canonical);
    return { id, canonical: resolve(canonical) };
  }

  listWorktrees(projectID: string | undefined): { directory: string; strategy?: string }[] {
    const { id, canonical } = this.requireWorktreeProject(projectID);
    return this.worktreeManager.list(id, canonical);
  }

  async createWorktree(body: unknown): Promise<{ directory: string }> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const { id, canonical } = this.requireWorktreeProject(body.projectID);
    const input: WorktreeCreateInput = { projectID: id };
    for (const field of ["from", "branch", "directory", "name"] as const) {
      if (body[field] === undefined || body[field] === null) continue;
      if (typeof body[field] !== "string") {
        throw new HttpError(400, "InvalidRequestError", `${field} must be a string`);
      }
      input[field] = body[field];
    }
    const setupCommand = this.projectMeta.get(id)?.commands?.start;
    const created = await this.worktreeManager.create(input, canonical, setupCommand);
    this.projectIds.set(resolve(created.directory), id);
    return created;
  }

  async refreshWorktrees(body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const { id, canonical } = this.requireWorktreeProject(body.projectID);
    await this.worktreeManager.refresh(id, canonical);
    for (const entry of this.worktreeManager.entries(id)) {
      this.projectIds.set(resolve(entry.directory), id);
    }
  }

  async removeWorktree(body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const { id, canonical } = this.requireWorktreeProject(body.projectID);
    const directory = asString(body.directory)?.trim();
    if (!directory) throw new HttpError(400, "InvalidRequestError", "directory is required");
    let force = false;
    if (body.force !== undefined) {
      if (typeof body.force !== "boolean") {
        throw new HttpError(400, "InvalidRequestError", "force must be a boolean");
      }
      force = body.force;
    }
    await this.worktreeManager.remove({ projectID: id, directory, force }, canonical);
    this.projectIds.delete(resolve(directory));
  }

  listPtys(directory?: string): Record<string, unknown> {
    const location = this.assertLocation(directory);
    return { location: { directory: location }, data: this.ptyManager.list(directory ? location : undefined) };
  }

  async createPty(body: unknown, directory?: string): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const location = this.assertLocation(directory);
    const input: PtyCreateInput = {};
    if (body.command !== undefined) {
      const command = asString(body.command);
      if (!command) throw new HttpError(400, "InvalidRequestError", "command must be a string");
      input.command = command;
    }
    if (body.args !== undefined) {
      if (!Array.isArray(body.args) || !body.args.every((arg) => typeof arg === "string")) {
        throw new HttpError(400, "InvalidRequestError", "args must be an array of strings");
      }
      input.args = body.args as string[];
    }
    if (body.cwd !== undefined) {
      const cwd = asString(body.cwd);
      if (!cwd) throw new HttpError(400, "InvalidRequestError", "cwd must be a string");
      input.cwd = cwd;
    }
    if (body.title !== undefined) {
      const title = asString(body.title);
      if (!title) throw new HttpError(400, "InvalidRequestError", "title must be a string");
      input.title = title;
    }
    if (body.env !== undefined) {
      if (!isRecord(body.env) || !Object.values(body.env).every((value) => typeof value === "string")) {
        throw new HttpError(400, "InvalidRequestError", "env must be a record of strings");
      }
      input.env = body.env as Record<string, string>;
    }
    const info = await this.ptyManager.create(input, location);
    return { location: { directory: location }, data: info };
  }

  getPty(id: string, directory?: string): Record<string, unknown> {
    const location = this.assertLocation(directory);
    const info = this.ptyManager.get(id);
    if (!info) throw new HttpError(404, "PtyNotFoundError", `PTY session not found: ${id}`, { ptyID: id });
    return { location: { directory: location }, data: info };
  }

  getPtyInfo(id: string): PtyInfo | undefined {
    return this.ptyManager.get(id);
  }

  updatePty(id: string, body: unknown, directory?: string): Record<string, unknown> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const location = this.assertLocation(directory);
    const input: PtyUpdateInput = {};
    if (body.title !== undefined) {
      const title = asString(body.title);
      if (title === undefined) throw new HttpError(400, "InvalidRequestError", "title must be a string");
      input.title = title;
    }
    if (body.size !== undefined) {
      if (!isRecord(body.size)) throw new HttpError(400, "InvalidRequestError", "size must be an object");
      const rows = asNumber(body.size.rows);
      const cols = asNumber(body.size.cols);
      if (
        rows === undefined ||
        cols === undefined ||
        !Number.isInteger(rows) ||
        !Number.isInteger(cols) ||
        rows <= 0 ||
        cols <= 0
      ) {
        throw new HttpError(400, "InvalidRequestError", "size.rows and size.cols must be positive integers");
      }
      input.size = { rows, cols };
    }
    const info = this.ptyManager.update(id, input);
    return { location: { directory: location }, data: info };
  }

  removePty(id: string, directory?: string): void {
    this.assertLocation(directory);
    this.ptyManager.remove(id);
  }

  attachPty(
    id: string,
    cursor: number | undefined,
    handlers: { onData: (chunk: string) => void; onEnd: (event: { exitCode?: number }) => void },
  ): PtyAttachment {
    return this.ptyManager.attach(id, cursor, handlers);
  }

  issuePtyConnectToken(id: string, headerValue: string | undefined, directory?: string): Record<string, unknown> {
    if (headerValue !== "1") {
      throw new HttpError(403, "ForbiddenError", "Invalid PTY connect token request");
    }
    const location = this.assertLocation(directory);
    const ticket = this.ptyManager.issueTicket(id, location);
    return { location: { directory: location }, data: ticket };
  }

  consumePtyTicket(ticket: string, id: string, directory?: string): boolean {
    return this.ptyManager.consumeTicket(ticket, id, directory);
  }

  private async persistentTerminalLocation(sessionID: string, fallbackDirectory?: string): Promise<string> {
    const rawId = toPiSessionId(sessionID);
    try {
      const record = await this.findStoredSession(rawId);
      if (record) {
        const cwd = record.active ? record.binding.cwd : record.info.cwd;
        if (cwd) return resolve(cwd);
      }
    } catch {
      // Unknown/unreadable sessions fall back to the request location.
    }
    return this.assertLocation(fallbackDirectory);
  }

  listPersistentPtys(sessionID: string): Record<string, unknown> {
    return { data: this.persistentPtyManager.list(sessionID) };
  }

  async createPersistentPty(
    sessionID: string,
    body: unknown,
    directory?: string,
  ): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    if (!Array.isArray(body.args) || !body.args.every((arg) => typeof arg === "string")) {
      throw new HttpError(400, "InvalidRequestError", "args must be an array of strings");
    }
    if (typeof body.title !== "string") {
      throw new HttpError(400, "InvalidRequestError", "title must be a string");
    }
    if (!isRecord(body.env) || !Object.values(body.env).every((value) => typeof value === "string")) {
      throw new HttpError(400, "InvalidRequestError", "env must be a record of strings");
    }
    const input: PersistentPtyCreateInput = {
      args: body.args as string[],
      title: body.title,
      env: body.env as Record<string, string>,
    };
    if (body.command !== undefined) {
      const command = asString(body.command);
      if (!command || !command.trim()) {
        throw new HttpError(400, "InvalidRequestError", "command must be a non-empty string");
      }
      input.command = command;
    }
    if (body.cwd !== undefined) {
      const cwd = asString(body.cwd);
      if (cwd === undefined) throw new HttpError(400, "InvalidRequestError", "cwd must be a string");
      input.cwd = cwd;
    }
    if (body.size !== undefined) {
      if (!isRecord(body.size)) throw new HttpError(400, "InvalidRequestError", "size must be an object");
      const cols = asNumber(body.size.cols);
      const rows = asNumber(body.size.rows);
      if (
        cols === undefined ||
        rows === undefined ||
        !Number.isInteger(cols) ||
        !Number.isInteger(rows) ||
        cols <= 0 ||
        rows <= 0 ||
        cols > 65535 ||
        rows > 65535
      ) {
        throw new HttpError(400, "InvalidRequestError", "size.cols and size.rows must be positive integers");
      }
      input.size = { cols, rows };
    }
    const location = await this.persistentTerminalLocation(sessionID, directory);
    const info = await this.persistentPtyManager.create(sessionID, input, location);
    return { data: info };
  }

  getPersistentPty(id: string): Record<string, unknown> {
    const info = this.persistentPtyManager.get(id);
    if (!info) throw new HttpError(404, "PtyNotFoundError", `PTY session not found: ${id}`, { ptyID: id });
    return { data: info };
  }

  updatePersistentPty(id: string, body: unknown): Record<string, unknown> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const input: PersistentPtyUpdateInput = {};
    if (body.attachmentID !== undefined) {
      const attachmentID = asString(body.attachmentID);
      if (attachmentID === undefined) {
        throw new HttpError(400, "InvalidRequestError", "attachmentID must be a string");
      }
      input.attachmentID = attachmentID;
    }
    if (body.size !== undefined) {
      if (!isRecord(body.size)) throw new HttpError(400, "InvalidRequestError", "size must be an object");
      const cols = asNumber(body.size.cols);
      const rows = asNumber(body.size.rows);
      if (
        cols === undefined ||
        rows === undefined ||
        !Number.isInteger(cols) ||
        !Number.isInteger(rows) ||
        cols <= 0 ||
        rows <= 0 ||
        cols > 65535 ||
        rows > 65535
      ) {
        throw new HttpError(400, "InvalidRequestError", "size.cols and size.rows must be positive integers");
      }
      input.size = { cols, rows };
    }
    if (body.title !== undefined) {
      if (body.title !== null && typeof body.title !== "string") {
        throw new HttpError(400, "InvalidRequestError", "title must be a string or null");
      }
      input.title = body.title;
    }
    const info = this.persistentPtyManager.update(id, input);
    return { data: info };
  }

  snapshotPersistentPty(id: string): Record<string, unknown> {
    const snapshot: PersistentPtySnapshot = this.persistentPtyManager.snapshot(id);
    return {
      data: {
        info: snapshot.info,
        text: snapshot.text,
        checkpoint: snapshot.checkpoint.toString("base64"),
        cursor: snapshot.cursor,
      },
    };
  }

  readPersistentPty(sessionID: string, linesRaw: string | null): Record<string, unknown> {
    let lines: number | undefined;
    if (linesRaw !== null) {
      const parsed = /^\d+$/.test(linesRaw) ? Number(linesRaw) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        throw new HttpError(400, "InvalidRequestError", "lines must be an integer between 1 and 65535");
      }
      lines = parsed;
    }
    return { data: this.persistentPtyManager.read(sessionID, lines) };
  }

  removePersistentPty(id: string): void {
    this.persistentPtyManager.remove(id);
  }

  shutdownPersistentPtys(): void {
    this.persistentPtyManager.shutdown();
  }

  persistentPtyHandoff(): Record<string, unknown> {
    return { handoff: null };
  }

  issuePersistentPtyConnectToken(id: string, headerValue: string | undefined): Record<string, unknown> {
    if (headerValue !== "1") {
      throw new HttpError(403, "ForbiddenError", "Invalid persistent PTY connect token request");
    }
    return { data: this.persistentPtyManager.issueTicket(id) };
  }

  consumePersistentPtyTicket(ticket: string, id: string): boolean {
    return this.persistentPtyManager.consumeTicket(ticket, id);
  }

  attachPersistentPty(
    id: string,
    input: {
      cursor: number;
      attachmentID: string;
      role: "controller" | "observer";
      takeover: boolean;
      onEvent: (event: PersistentPtyStreamEvent) => void;
      onEnd: () => void;
    },
  ): PersistentPtyAttachment {
    return this.persistentPtyManager.attach(id, input);
  }

  controlPersistentPty(id: string, attachmentID: string, cols: number, rows: number): void {
    this.persistentPtyManager.control(id, attachmentID, cols, rows);
  }

  inputPersistentPty(id: string, attachmentID: string, cols: number, rows: number, data: Uint8Array): void {
    this.persistentPtyManager.input(id, attachmentID, cols, rows, data);
  }

  async listMcpResources(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    let trusted = false;
    try {
      trusted = binding.ctx.isProjectTrusted();
    } catch {
      trusted = false;
    }
    let registered: { name: string; config: Record<string, unknown> }[] = [];
    try {
      registered = (binding.pi.getMcpServers() ?? []).map((server) => ({
        name: server.name,
        config: isRecord(server.config) ? (server.config as Record<string, unknown>) : {},
      }));
    } catch {
      registered = [];
    }
    const data = await this.mcpResourceManager.listCatalog(binding.cwd, dirname(this.stateDir), trusted, registered);
    return { location: { directory: binding.cwd }, data };
  }

  listPlugins(): Record<string, unknown> {
    const binding = this.requireBinding();
    let settings: Record<string, unknown> = {};
    try {
      const raw = binding.pi.getSettings() as unknown;
      if (isRecord(raw)) settings = raw;
    } catch {
      settings = {};
    }
    const agentDir = dirname(this.stateDir);
    const data: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    const add = (key: string, entry: Record<string, unknown>) => {
      if (seen.has(key)) return;
      seen.add(key);
      data.push(entry);
    };
    const addLocal = (path: string) => {
      add(`local:${path}`, {
        id: pluginIdFromLocalPath(path),
        source: { type: "local", path },
        features: { server: true },
        state: { status: "active" },
      });
    };

    const extensions = Array.isArray(settings.extensions) ? settings.extensions : [];
    for (const ext of extensions) {
      if (typeof ext !== "string") continue;
      const value = ext.trim();
      if (!value || value.startsWith("-") || value.startsWith("!")) continue;
      if (value.startsWith("builtin:")) {
        const name = value.slice("builtin:".length).trim();
        if (!name) continue;
        add(`builtin:${name}`, {
          id: name,
          source: { type: "builtin" },
          features: { server: true },
          state: { status: "active" },
        });
        continue;
      }
      addLocal(resolveLocalPluginPath(value, binding.cwd, agentDir));
    }

    const packages = Array.isArray(settings.packages) ? settings.packages : [];
    for (const pkg of packages) {
      const targetValue = typeof pkg === "string" ? pkg : isRecord(pkg) ? asString(pkg.source) : undefined;
      const target = targetValue?.trim();
      if (!target) continue;
      if (!isPiPackageSource(target)) {
        addLocal(resolveLocalPluginPath(target, binding.cwd, agentDir));
        continue;
      }
      const installed = installedPackageDir(target, binding.cwd, agentDir);
      const manifest = installed ? readJsonObjectFile(join(installed, "package.json")) : undefined;
      const version = asString(manifest?.version)?.trim();
      const id = asString(manifest?.name)?.trim() || packageIdFromTarget(target);
      add(`package:${target}`, {
        id,
        source: { type: "package", target, ...(version ? { version } : {}) },
        features: { server: true },
        state: { status: "active" },
      });
    }
    return { location: { directory: binding.cwd }, data };
  }

  async listMcpServers(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    const servers = new Map<string, { name: string; status: Record<string, unknown> }>();
    try {
      const registered = binding.pi.getMcpServers() ?? [];
      for (const server of registered) {
        const config: Record<string, unknown> = isRecord(server.config) ? (server.config as Record<string, unknown>) : {};
        const disabled = config.enabled === false || config.disabled === true;
        servers.set(server.name, { name: server.name, status: disabled ? { status: "disabled" } : { status: "pending" } });
      }
    } catch {
      // Ignore registration errors.
    }
    const agentDir = dirname(this.stateDir);
    for (const file of [join(agentDir, "mcp.json"), join(binding.cwd, ".pi", "mcp.json")]) {
      try {
        if (!existsSync(file)) continue;
        const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
        const entries = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : undefined;
        if (!entries) continue;
        for (const [name, rawConfig] of Object.entries(entries)) {
          if (!isRecord(rawConfig)) continue;
          const disabled = rawConfig.enabled === false || rawConfig.disabled === true;
          if (disabled) {
            servers.set(name, { name, status: { status: "disabled" } });
          } else if (!servers.has(name)) {
            servers.set(name, { name, status: { status: "pending" } });
          }
        }
      } catch {
        // Ignore unreadable mcp.json files.
      }
    }
    let tools: any[] = [];
    try {
      tools = binding.pi.getAllTools() ?? [];
    } catch {
      tools = [];
    }
    for (const [name, server] of servers) {
      if (server.status.status === "disabled") continue;
      const toolPrefix = `mcp__${name.replace(/-/g, "_")}__`;
      if (tools.some((tool) => String(tool?.name ?? "").startsWith(toolPrefix))) {
        server.status = { status: "connected" };
      }
    }
    for (const [name, stored] of this.runtimeMcpConfigs) {
      if (stored.disabled && !servers.has(name)) {
        servers.set(name, { name, status: { status: "disabled" } });
      }
    }
    return { location: { directory: binding.cwd }, data: [...servers.values()] };
  }

  async listSkills(): Promise<Record<string, unknown>> {
    const binding = this.requireBinding();
    let commands: any[] = [];
    try {
      commands = binding.pi.getCommands() as unknown as any[];
    } catch {
      commands = [];
    }
    const seen = new Set<string>();
    const data: Record<string, unknown>[] = [];
    for (const command of commands) {
      if (command?.source !== "skill") continue;
      const rawName = String(command.name ?? "");
      const name = rawName.startsWith("skill:") ? rawName.slice("skill:".length) : rawName;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const path = String(command.sourceInfo?.path ?? "");
      let content = "";
      try {
        if (path && existsSync(path)) content = readFileSync(path, "utf8");
      } catch {
        content = "";
      }
      data.push({
        id: name,
        name,
        description: String(command.description ?? ""),
        autoinvoke: true,
        path,
        content,
      });
    }
    return { location: { directory: binding.cwd }, data };
  }

  async switchModel(sessionID: string, body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be an object");
    const ref = this.parseModelRef(body.model);
    const binding = await this.ensureActiveSession(sessionID);
    const model = await this.findSelectableModel(binding, ref.providerID, ref.id);
    if (!model) throw new HttpError(400, "InvalidRequestError", "Unknown or unavailable model");
    const variant = ref.variant === undefined ? undefined : normalizeVariant(ref.variant);
    if (ref.variant !== undefined && !variant) throw new HttpError(400, "InvalidRequestError", "Unknown model variant");
    const ok = await binding.pi.setModel(model as any);
    if (!ok) throw new HttpError(409, "ModelAuthError", "Authentication is not configured for this model");
    if (variant) binding.pi.setThinkingLevel(variant as any);
  }

  async runCommand(sessionID: string, body: unknown): Promise<void> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be an object");
    const name = asString(body.name)?.trim();
    if (!name) throw new HttpError(400, "InvalidRequestError", "name is required");
    if (name === COMMAND_NAME || name.startsWith(`${COMMAND_NAME}:`)) {
      throw new HttpError(400, "InvalidRequestError", "The remote-control command cannot be run from the API");
    }
    const binding = await this.ensureActiveSession(sessionID);
    let available: { name: string }[] = [];
    try {
      available = binding.pi.getCommands() as unknown as { name: string }[];
    } catch {
      available = [];
    }
    let resolvedName = available.some((command) => command.name === name) ? name : undefined;
    if (!resolvedName) {
      const skillName = `skill:${name}`;
      if (available.some((command) => command.name === skillName)) resolvedName = skillName;
    }
    if (!resolvedName) {
      throw new HttpError(404, "CommandNotFoundError", `Unknown command: ${name}`);
    }
    const text = asString(body.text) ?? "";
    const files = Array.isArray(body.files) ? body.files : [];
    const commandText = `/${resolvedName}${text ? ` ${text}` : ""}`;
    const prepared = await this.preparePromptContent(binding, commandText, files);
    const delivery = body.delivery === "queue" ? "followUp" : "steer";
    binding.pi.sendUserMessage(prepared.content as any, { expandPromptTemplates: true, deliverAs: delivery });
    this.scheduleGoalSync(binding);
    const second = setTimeout(() => this.syncGoalForBinding(binding), 150);
    second.unref?.();
  }

  markViewed(sessionID: string, body: unknown): void {
    const idle = isRecord(body) ? asNumber(body.idle) : undefined;
    if (idle === undefined) throw new HttpError(400, "InvalidRequestError", "idle must be a number");
    const id = toOpenCodeSessionId(toPiSessionId(sessionID));
    this.viewedAt.set(id, idle);
  }

  // ---------------------------------------------------------------------------
  // Forms and question providers
  // ---------------------------------------------------------------------------

  private sessionTitleFor(binding: PiBinding): string {
    try {
      const name = typeof binding.pi.getSessionName === "function" ? binding.pi.getSessionName() : undefined;
      const entries = binding.ctx.sessionManager.getBranch() as SessionEntry[];
      return sessionTitleFromEntries(entries, name ?? undefined) || "OpenCode";
    } catch {
      return "OpenCode";
    }
  }

  /** Attach the configured question providers to one Pi extension instance. */
  attachQuestionProviders(instanceId: number, pi: ExtensionAPI): () => void {
    const registry = new QuestionProviderRegistry(createDefaultQuestionProviders());
    const host: QuestionProviderHost = {
      prompt: (event) => this.onQuestionProviderPrompt(instanceId, event),
      close: (toolCallId) => this.onQuestionProviderClose(instanceId, toolCallId),
    };
    const detachProviders = registry.attach(pi, host);
    const detach = () => {
      detachProviders();
      const entry = this.questionRegistries.get(instanceId);
      if (entry?.registry === registry) this.questionRegistries.delete(instanceId);
    };
    this.questionRegistries.set(instanceId, { registry, detach });
    return detach;
  }

  private providerFor(record: PendingFormRecord): QuestionProvider {
    const provider = this.questionRegistries.get(record.providerInstanceId)?.registry.get(record.providerId);
    if (!provider) {
      throw new HttpError(503, "ServiceUnavailableError", `Question provider is not available: ${record.providerId}`);
    }
    return provider;
  }

  private providerForOptional(record: PendingFormRecord): QuestionProvider | undefined {
    return this.questionRegistries.get(record.providerInstanceId)?.registry.get(record.providerId);
  }

  private formVerdictError(verdict: QuestionVerdict, mode: "reply" | "cancel"): HttpError {
    if (verdict.code === "not_found") {
      return new HttpError(409, "FormAlreadySettledError", "Form is already settled");
    }
    if (mode === "reply" && (verdict.code === "invalid_answer" || verdict.code === "invalid_payload")) {
      return new HttpError(400, "FormInvalidAnswerError", verdict.reason ?? "Invalid form answer");
    }
    if (mode === "cancel") {
      return new HttpError(400, "InvalidRequestError", verdict.reason ?? "Form was not cancelled");
    }
    return new HttpError(409, "FormAlreadySettledError", verdict.reason ?? "Form was not accepted");
  }

  private openCodeFormField(question: QuestionSpec, index: number): Record<string, unknown> {
    const type = question.multiSelect === true ? "multiselect" : "string";
    const options = (question.options ?? []).map((option) => ({
      value: option.label,
      label: option.label,
      ...(option.description ? { description: option.description } : {}),
    }));
    return {
      key: `q${index}`,
      type,
      ...(question.header ? { title: question.header } : {}),
      description: question.question,
      required: true,
      custom: true,
      options,
    };
  }

  private formInfo(record: PendingFormRecord): Record<string, unknown> {
    return {
      id: record.id,
      sessionID: record.sessionID,
      title: record.title,
      metadata: record.metadata,
      fields: record.fields,
    };
  }

  private formDetail(record: PendingFormRecord, state: Record<string, unknown>): Record<string, unknown> {
    return { ...this.formInfo(record), state };
  }

  listPendingForms(directory?: string): Record<string, unknown> {
    const target = directory ? resolve(directory) : undefined;
    const data = [...this.pendingForms.values()]
      .filter((record) => !target || resolve(record.cwd) === target)
      .map((record) => this.formInfo(record));
    return { ...(target ? { location: { directory: target } } : {}), data };
  }

  listSessionForms(sessionID: string): Record<string, unknown> {
    const openCodeId = toOpenCodeSessionId(toPiSessionId(sessionID));
    const data = [...this.pendingForms.values()]
      .filter((record) => record.sessionID === openCodeId)
      .map((record) => this.formInfo(record));
    return { data };
  }

  getSessionForm(sessionID: string, formID: string): Record<string, unknown> {
    const openCodeId = toOpenCodeSessionId(toPiSessionId(sessionID));
    const record = this.pendingForms.get(formID);
    if (record && record.sessionID === openCodeId) {
      return { data: this.formDetail(record, { status: "pending" }) };
    }
    const settled = this.settledForms.get(formID);
    if (settled && settled.sessionID === openCodeId) return { data: settled.detail };
    throw new HttpError(404, "FormNotFoundError", "Form not found");
  }

  /** Generic OpenCode form answer validation, independent of the question provider. */
  private normalizeFormAnswer(record: PendingFormRecord, rawAnswer: unknown): Record<string, unknown> {
    if (!isRecord(rawAnswer)) throw new HttpError(400, "InvalidRequestError", "answer must be an object");
    const fields = new Map<string, Record<string, unknown>>();
    for (const field of record.fields) {
      const key = asString(field.key);
      if (key) fields.set(key, field);
    }
    for (const key of Object.keys(rawAnswer)) {
      if (!fields.has(key)) throw new HttpError(400, "FormInvalidAnswerError", `Unknown form field: ${key}`);
    }
    const normalized: Record<string, unknown> = {};
    for (const [key, field] of fields) {
      const value = rawAnswer[key];
      const type = asString(field.type) ?? "string";
      const required = field.required === true;
      if (type === "external") {
        if (value !== true) throw new HttpError(400, "FormInvalidAnswerError", `External form field must be acknowledged: ${key}`);
        normalized[key] = true;
        continue;
      }
      if (value === undefined || value === null) {
        if (required) throw new HttpError(400, "FormInvalidAnswerError", `Missing required form field: ${key}`);
        continue;
      }
      if (type === "string") {
        if (typeof value !== "string") throw new HttpError(400, "FormInvalidAnswerError", `Expected string for form field: ${key}`);
        if (required && value.length === 0) throw new HttpError(400, "FormInvalidAnswerError", `Missing required form field: ${key}`);
        const minLength = asNumber(field.minLength);
        const maxLength = asNumber(field.maxLength);
        if (minLength !== undefined && value.length < minLength) {
          throw new HttpError(400, "FormInvalidAnswerError", `Form field is too short: ${key}`);
        }
        if (maxLength !== undefined && value.length > maxLength) {
          throw new HttpError(400, "FormInvalidAnswerError", `Form field is too long: ${key}`);
        }
        const pattern = asString(field.pattern);
        if (pattern) {
          let valid = true;
          try {
            valid = new RegExp(pattern).test(value);
          } catch {
            valid = true;
          }
          if (!valid) throw new HttpError(400, "FormInvalidAnswerError", `Form field does not match pattern: ${key}`);
        }
        if (Array.isArray(field.options) && field.custom !== true) {
          const allowed = field.options
            .filter((option): option is Record<string, unknown> => isRecord(option))
            .map((option) => asString(option.value))
            .filter((option): option is string => option !== undefined);
          if (allowed.length > 0 && !allowed.includes(value)) {
            throw new HttpError(400, "FormInvalidAnswerError", `Invalid option for form field: ${key}`);
          }
        }
      } else if (type === "number" || type === "integer") {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new HttpError(400, "FormInvalidAnswerError", `Expected number for form field: ${key}`);
        }
        if (type === "integer" && !Number.isInteger(value)) {
          throw new HttpError(400, "FormInvalidAnswerError", `Expected integer for form field: ${key}`);
        }
        const minimum = asNumber(field.minimum);
        const maximum = asNumber(field.maximum);
        if (minimum !== undefined && value < minimum) {
          throw new HttpError(400, "FormInvalidAnswerError", `Form field is too small: ${key}`);
        }
        if (maximum !== undefined && value > maximum) {
          throw new HttpError(400, "FormInvalidAnswerError", `Form field is too large: ${key}`);
        }
      } else if (type === "boolean") {
        if (typeof value !== "boolean") throw new HttpError(400, "FormInvalidAnswerError", `Expected boolean for form field: ${key}`);
      } else if (type === "multiselect") {
        if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
          throw new HttpError(400, "FormInvalidAnswerError", `Expected string array for form field: ${key}`);
        }
        if (required && value.length === 0) {
          throw new HttpError(400, "FormInvalidAnswerError", `Missing required form field: ${key}`);
        }
        if (Array.isArray(field.options) && field.custom !== true) {
          const allowed = field.options
            .filter((option): option is Record<string, unknown> => isRecord(option))
            .map((option) => asString(option.value))
            .filter((option): option is string => option !== undefined);
          if (allowed.length > 0 && (value as string[]).some((item) => !allowed.includes(item))) {
            throw new HttpError(400, "FormInvalidAnswerError", `Invalid option for form field: ${key}`);
          }
        }
      } else {
        throw new HttpError(400, "FormInvalidAnswerError", `Unsupported form field type: ${type}`);
      }
      normalized[key] = value;
    }
    return normalized;
  }

  private settleForm(
    record: PendingFormRecord,
    outcome: { kind: "answered"; answer: Record<string, unknown> } | { kind: "cancelled" },
  ): void {
    this.pendingForms.delete(record.id);
    const state =
      outcome.kind === "answered"
        ? { status: "answered", answer: outcome.answer }
        : { status: "cancelled" };
    this.settledForms.set(record.id, { sessionID: record.sessionID, detail: this.formDetail(record, state) });
    if (this.settledForms.size > 200) {
      const oldest = this.settledForms.keys().next().value;
      if (oldest) this.settledForms.delete(oldest);
    }
    if (outcome.kind === "answered") {
      this.events.publish(
        "form.replied",
        { id: record.id, sessionID: record.sessionID, answer: outcome.answer },
        { directory: record.cwd },
      );
    } else {
      this.events.publish("form.cancelled", { id: record.id, sessionID: record.sessionID }, { directory: record.cwd });
    }
    this.push.clear([record.id], this.now());
  }

  async replyToForm(sessionID: string, formID: string, body: unknown): Promise<void> {
    const openCodeId = toOpenCodeSessionId(toPiSessionId(sessionID));
    const record = this.pendingForms.get(formID);
    if (!record) {
      const settled = this.settledForms.get(formID);
      if (settled && settled.sessionID === openCodeId) {
        throw new HttpError(409, "FormAlreadySettledError", "Form is already settled");
      }
      throw new HttpError(404, "FormNotFoundError", "Form not found");
    }
    if (record.sessionID !== openCodeId) throw new HttpError(404, "FormNotFoundError", "Form not found");
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const answers = this.normalizeFormAnswer(record, body.answer);
    const provider = this.providerFor(record);
    this.formSubmissions.add(record.id);
    let verdict: QuestionVerdict;
    try {
      verdict = await provider.submit({
        formId: record.id,
        ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
        sessionID: record.sessionID,
        questions: record.questions,
        answers,
      });
    } finally {
      this.formSubmissions.delete(record.id);
    }
    if (!verdict.ok) throw this.formVerdictError(verdict, "reply");
    if (this.pendingForms.has(record.id)) {
      this.settleForm(record, { kind: "answered", answer: answers });
    }
  }

  async cancelForm(sessionID: string, formID: string, message?: string): Promise<void> {
    const openCodeId = toOpenCodeSessionId(toPiSessionId(sessionID));
    const record = this.pendingForms.get(formID);
    if (!record) {
      const settled = this.settledForms.get(formID);
      if (settled && settled.sessionID === openCodeId) {
        throw new HttpError(409, "FormAlreadySettledError", "Form is already settled");
      }
      throw new HttpError(404, "FormNotFoundError", "Form not found");
    }
    if (record.sessionID !== openCodeId) throw new HttpError(404, "FormNotFoundError", "Form not found");
    const provider = this.providerFor(record);
    this.formSubmissions.add(record.id);
    let verdict: QuestionVerdict;
    try {
      verdict = await provider.cancel({
        formId: record.id,
        ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
        sessionID: record.sessionID,
        questions: record.questions,
        answers: {},
        ...(message ? { message } : {}),
      });
    } finally {
      this.formSubmissions.delete(record.id);
    }
    if (!verdict.ok) throw this.formVerdictError(verdict, "cancel");
    if (!this.pendingForms.has(record.id)) return;
    this.settleForm(record, { kind: "cancelled" });
  }

  /** Validate a programmatic OpenCode form created through POST /api/session/{id}/form. */
  private parseSystemFormFields(raw: unknown): { fields: Record<string, unknown>[]; questions: QuestionSpec[] } {
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new HttpError(400, "InvalidRequestError", "fields must be a non-empty array");
    }
    const allowedTypes = new Set(["string", "number", "integer", "boolean", "multiselect", "external"]);
    const keys = new Set<string>();
    const fields: Record<string, unknown>[] = [];
    const questions: QuestionSpec[] = [];
    for (const item of raw) {
      if (!isRecord(item)) throw new HttpError(400, "InvalidRequestError", "Each form field must be an object");
      const key = asString(item.key)?.trim();
      if (!key) throw new HttpError(400, "InvalidRequestError", "Each form field needs a key");
      if (keys.has(key)) throw new HttpError(400, "InvalidRequestError", `Duplicate form field key: ${key}`);
      keys.add(key);
      const type = asString(item.type);
      if (!type || !allowedTypes.has(type)) {
        throw new HttpError(400, "InvalidRequestError", `Unsupported form field type: ${String(item.type)}`);
      }
      const field: Record<string, unknown> = { ...item, key, type };
      if (type === "string" || type === "multiselect") {
        if (item.options !== undefined) {
          if (!Array.isArray(item.options)) {
            throw new HttpError(400, "InvalidRequestError", `Field ${key} options must be an array`);
          }
          field.options = item.options.map((option) => {
            if (!isRecord(option)) throw new HttpError(400, "InvalidRequestError", `Field ${key} has an invalid option`);
            const value = asString(option.value);
            if (!value) throw new HttpError(400, "InvalidRequestError", `Field ${key} option needs a value`);
            const label = asString(option.label) ?? value;
            const description = asString(option.description);
            return { value, label, ...(description ? { description } : {}) };
          });
        } else if (type === "multiselect") {
          field.options = [];
        }
      }
      if (type === "external") {
        const url = asString(item.url);
        if (!url) throw new HttpError(400, "InvalidRequestError", `External field ${key} needs a url`);
      }
      fields.push(field);
      const options = Array.isArray(field.options)
        ? (field.options as Record<string, unknown>[]).map((option) => ({
            label: asString(option.label) ?? asString(option.value) ?? "",
            ...(asString(option.description) ? { description: asString(option.description) } : {}),
          }))
        : [];
      const title = asString(field.title);
      const description = asString(field.description);
      questions.push({
        question: description ?? title ?? key,
        ...(title ? { header: title } : {}),
        ...(type === "multiselect" ? { multiSelect: true } : {}),
        options,
      });
    }
    return { fields, questions };
  }

  private registerPendingForm(
    binding: PiBinding,
    input: {
      id?: string;
      providerId: string;
      providerInstanceId: number;
      title: string;
      metadata?: Record<string, unknown>;
      fields: Record<string, unknown>[];
      questions: QuestionSpec[];
      toolCallId?: string;
      assistantMessageID?: string;
    },
  ): PendingFormRecord {
    const formID = input.id ?? `frm_${randomBase64Url(12)}`;
    if (this.pendingForms.has(formID) || this.settledForms.has(formID)) {
      throw new HttpError(409, "ConflictError", "A form with this ID already exists");
    }
    const rawSessionId = binding.sessionId;
    const openCodeId = toOpenCodeSessionId(rawSessionId);
    const metadata: Record<string, unknown> = {
      ...(input.metadata ?? {}),
      provider: input.providerId,
    };
    const record: PendingFormRecord = {
      id: formID,
      sessionID: openCodeId,
      rawSessionId,
      cwd: binding.cwd,
      title: input.title,
      metadata,
      fields: input.fields,
      questions: input.questions,
      providerId: input.providerId,
      providerInstanceId: input.providerInstanceId,
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(input.assistantMessageID ? { assistantMessageID: input.assistantMessageID } : {}),
      createdAt: this.now(),
    };
    this.pendingForms.set(formID, record);
    this.events.publish("form.created", { form: this.formInfo(record) }, { directory: binding.cwd });
    if (metadata.kind === "question") this.sendFormPush(record);
    return record;
  }

  private sendFormPush(record: PendingFormRecord): void {
    const first = record.fields[0] as Record<string, unknown>;
    const choices = first.type === "string" || first.type === "multiselect";
    const options = Array.isArray(first.options) ? (first.options as Record<string, unknown>[]) : [];
    const firstQuestion = record.questions[0];
    const tool = isRecord(record.metadata.tool) ? record.metadata.tool : undefined;
    const messageID = tool ? asString(tool.messageID) : undefined;
    const toolId = tool ? asString(tool.id) : undefined;
    this.push.send({
      id: record.id,
      type: "form",
      sessionID: record.sessionID,
      directory: record.cwd,
      time: this.now(),
      title: record.title,
      body: firstQuestion?.question || firstQuestion?.header || record.title,
      attention: true,
      data: {
        formID: record.id,
        replySessionID: record.sessionID,
        kind: "question",
        fieldCount: record.fields.length,
        ...(choices && record.fields.length === 1 ? { inlineReply: true } : {}),
        ...(messageID && toolId ? { source: { type: "tool", messageID, id: toolId } } : {}),
        fields: [
          {
            key: first.key,
            type: first.type,
            ...(first.title ? { title: first.title } : {}),
            ...(first.description ? { description: first.description } : {}),
            ...(first.custom ? { custom: true } : {}),
            ...(options.length > 0
              ? {
                  options: options.map((option) => {
                    const label = asString(option.label) ?? asString(option.value) ?? "";
                    const value = asString(option.value);
                    return {
                      label,
                      ...(value !== undefined && value !== label ? { value } : {}),
                      ...(asString(option.description) ? { description: asString(option.description) } : {}),
                    };
                  }),
                }
              : {}),
          },
        ],
      },
    });
  }

  async createSessionForm(sessionID: string, body: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Form body must be a JSON object");
    const title = asString(body.title)?.trim();
    if (!title) throw new HttpError(400, "InvalidRequestError", "title is required");
    const requestedId = body.id === undefined ? undefined : asString(body.id);
    if (body.id !== undefined && (!requestedId || !requestedId.startsWith("frm_"))) {
      throw new HttpError(400, "InvalidRequestError", "Form id must start with frm_");
    }
    let metadata: Record<string, unknown> | undefined;
    if (body.metadata !== undefined) {
      if (!isRecord(body.metadata)) throw new HttpError(400, "InvalidRequestError", "metadata must be an object");
      metadata = body.metadata;
    }
    const { fields, questions } = this.parseSystemFormFields(body.fields);
    const binding = await this.ensureActiveSession(sessionID);
    const record = this.registerPendingForm(binding, {
      ...(requestedId ? { id: requestedId } : {}),
      providerId: "system",
      providerInstanceId: binding.instanceId,
      title,
      ...(metadata ? { metadata } : {}),
      fields,
      questions,
    });
    return { data: this.formInfo(record) };
  }

  /** Host callback from an attached question provider. */
  onQuestionProviderPrompt(instanceId: number, event: QuestionProviderPrompt): void {
    const binding = this.binding;
    if (!binding || binding.instanceId !== instanceId) return;
    const questions = event.questions;
    if (!Array.isArray(questions) || questions.length === 0) return;
    if (event.toolCallId) {
      for (const [id, existing] of [...this.pendingForms]) {
        if (
          existing.toolCallId === event.toolCallId &&
          existing.rawSessionId === binding.sessionId &&
          existing.providerId === event.providerId
        ) {
          this.pendingForms.delete(id);
          this.push.clear([id], this.now());
        }
      }
    }
    const rawSessionId = binding.sessionId;
    let entries: SessionEntry[] = [];
    try {
      entries = binding.ctx.sessionManager.getBranch() as SessionEntry[];
    } catch {
      entries = [];
    }
    const assistantMessageID = event.toolCallId
      ? (this.toolContexts.get(event.toolCallId)?.assistantMessageID ??
        findAssistantMessageIdForToolCall(entries, event.toolCallId, { overrides: this.messageIds.forSession(rawSessionId) }) ??
        this.live.get(rawSessionId)?.messageID)
      : undefined;
    const metadata: Record<string, unknown> = { ...(event.metadata ?? {}) };
    if (event.toolCallId) {
      if (!metadata.kind) metadata.kind = "question";
      if (!isRecord(metadata.tool)) {
        metadata.tool = {
          messageID: assistantMessageID ?? `msg_${randomBase64Url(8)}`,
          id: event.toolCallId,
        };
      }
    }
    this.registerPendingForm(binding, {
      providerId: event.providerId,
      providerInstanceId: instanceId,
      title: event.title ?? this.sessionTitleFor(binding),
      metadata,
      fields: questions.map((question, index) => this.openCodeFormField(question, index)),
      questions,
      ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
      ...(assistantMessageID ? { assistantMessageID } : {}),
    });
  }

  /** Host callback when a provider reports a locally answered/cancelled questionnaire. */
  onQuestionProviderClose(instanceId: number, toolCallId: string): void {
    const binding = this.binding;
    if (!binding || binding.instanceId !== instanceId) return;
    for (const record of [...this.pendingForms.values()]) {
      if (
        record.rawSessionId === binding.sessionId &&
        record.toolCallId === toolCallId &&
        record.providerInstanceId === instanceId &&
        !this.formSubmissions.has(record.id)
      ) {
        this.settleForm(record, { kind: "cancelled" });
      }
    }
  }

  private async cancelPendingFormsForSession(rawSessionId: string, notifyProvider = true): Promise<void> {
    for (const record of [...this.pendingForms.values()]) {
      if (record.rawSessionId !== rawSessionId) continue;
      if (notifyProvider) {
        try {
          await this.providerForOptional(record)?.cancel({
            formId: record.id,
            ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
            sessionID: record.sessionID,
            questions: record.questions,
            answers: {},
          });
        } catch {
          // Best effort: still settle the local form.
        }
      }
      if (this.pendingForms.has(record.id)) this.settleForm(record, { kind: "cancelled" });
    }
  }

  private clearAllPendingForms(): void {
    for (const record of [...this.pendingForms.values()]) {
      this.pendingForms.delete(record.id);
      this.push.clear([record.id], this.now());
    }
  }

  // ---------------------------------------------------------------------------
  // Permissions
  // ---------------------------------------------------------------------------

  listSavedPermissions(projectID?: string): Record<string, unknown> {
    const binding = this.requireBinding();
    const currentProject = this.projectId(binding.cwd);
    if (projectID && projectID !== currentProject) return { data: [] };
    const entries = this.savedPermissions.get(binding.sessionId) ?? [];
    return {
      data: entries.map((entry) => ({
        id: entry.id,
        projectID: currentProject,
        sessionID: toOpenCodeSessionId(binding.sessionId),
        action: entry.action,
        resource: entry.resource,
        time: { created: entry.createdAt, updated: entry.updatedAt },
      })),
    };
  }

  private findSavedPermission(id: string): {
    rawSessionId: string;
    entries: { id: string; action: string; resource: string; createdAt: number; updatedAt: number }[];
    entry: { id: string; action: string; resource: string; createdAt: number; updatedAt: number };
  } | undefined {
    for (const [rawSessionId, entries] of this.savedPermissions) {
      const entry = entries.find((candidate) => candidate.id === id);
      if (entry) return { rawSessionId, entries, entry };
    }
    return undefined;
  }

  updateSavedPermission(id: string, body: unknown): Record<string, unknown> {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be a JSON object");
    const binding = this.requireBinding();
    const project = this.projectId(binding.cwd);
    const found = this.findSavedPermission(id);
    if (!found) throw new HttpError(404, "PermissionSavedNotFoundError", "Saved permission not found");
    const { rawSessionId, entries, entry } = found;
    const action = body.action === null || body.action === undefined ? entry.action : asString(body.action)?.trim();
    const resource = body.resource === null || body.resource === undefined ? entry.resource : asString(body.resource)?.trim();
    if (!action || !resource) throw new HttpError(400, "InvalidRequestError", "action and resource must be non-empty strings");
    if (entries.some((candidate) => candidate.id !== id && candidate.action === action && candidate.resource === resource)) {
      throw new HttpError(409, "ConflictError", "A saved permission with this action and resource already exists");
    }
    const previousAction = entry.action;
    entry.action = action;
    entry.resource = resource;
    entry.updatedAt = this.now();
    if (previousAction !== action) {
      const set = this.alwaysAllowed.get(rawSessionId);
      if (set) {
        set.delete(previousAction);
        set.add(action);
      }
    }
    this.saveSavedPermissions();
    return {
      data: {
        id: entry.id,
        projectID: project,
        sessionID: toOpenCodeSessionId(rawSessionId),
        action: entry.action,
        resource: entry.resource,
        time: { created: entry.createdAt, updated: entry.updatedAt },
      },
    };
  }

  removeSavedPermission(id: string): void {
    this.requireBinding();
    const found = this.findSavedPermission(id);
    if (!found) throw new HttpError(404, "PermissionSavedNotFoundError", "Saved permission not found");
    const { rawSessionId, entries, entry } = found;
    const index = entries.findIndex((candidate) => candidate.id === id);
    if (index >= 0) entries.splice(index, 1);
    this.alwaysAllowed.get(rawSessionId)?.delete(entry.action);
    if (entries.length === 0) this.savedPermissions.delete(rawSessionId);
    this.saveSavedPermissions();
  }

  private hasSavedPermission(rawSessionId: string, action: string): boolean {
    const entries = this.savedPermissions.get(rawSessionId) ?? [];
    return entries.some((entry) => entry.action === action);
  }

  private recordSavedPermission(rawId: string, action: string, resource: string): void {
    let entries = this.savedPermissions.get(rawId);
    if (!entries) {
      entries = [];
      this.savedPermissions.set(rawId, entries);
    }
    if (entries.some((entry) => entry.action === action && entry.resource === resource)) return;
    const now = this.now();
    entries.push({ id: `prm_${randomBase64Url(12)}`, action, resource, createdAt: now, updatedAt: now });
    this.saveSavedPermissions();
  }

  pendingPermissionRequests(sessionID?: string): Record<string, unknown>[] {
    const result: Record<string, unknown>[] = [];
    for (const pending of this.pendingPermissions.values()) {
      if (pending.settled) continue;
      if (sessionID && pending.sessionID !== sessionID) continue;
      result.push(pending.request);
    }
    return result;
  }

  replyToPermission(sessionID: string, requestID: string, body: unknown): void {
    if (!isRecord(body)) throw new HttpError(400, "InvalidRequestError", "Body must be an object");
    const decision = body.decision;
    if (decision !== "once" && decision !== "always" && decision !== "reject") {
      throw new HttpError(400, "InvalidRequestError", "decision must be once, always, or reject");
    }
    const pending = this.pendingPermissions.get(requestID);
    if (!pending || pending.sessionID !== sessionID) {
      throw new HttpError(404, "PermissionNotFoundError", "Permission request not found");
    }
    const message = asString(body.message);
    this.settlePermission(pending, decision, message);
  }

  private settlePermission(pending: PendingPermission, decision: PermissionDecision, message?: string): boolean {
    if (pending.settled) return false;
    pending.settled = true;
    clearTimeout(pending.timer);
    this.pendingPermissions.delete(String(pending.request.id));
    try {
      pending.abortCleanup?.();
    } catch {
      // Ignore listener cleanup failure.
    }
    try {
      pending.cancelDialog?.();
    } catch {
      // Ignore dialog cleanup failure.
    }
    const reply = decision === "once" || decision === "always" || decision === "reject" ? decision : "reject";
    this.events.publish(
      "permission.replied",
      { sessionID: pending.sessionID, requestID: pending.request.id, reply },
      { directory: this.binding?.cwd },
    );
    this.push.clear([String(pending.request.id)], this.now());
    pending.resolve({ decision, message });
    return true;
  }

  private async askPermission(
    binding: PiBinding,
    ctx: ExtensionContext,
    event: { toolCallId: string; toolName: string; input?: unknown },
  ): Promise<{ block: true; reason: string; terminate?: boolean } | undefined> {
    const toolName = event.toolName;
    const details = permissionRequestForToolCall(toolName, event.input, binding.cwd);
    const agent = this.agentForBinding(binding);
    const effect = evaluatePermission(agent, details.action, details.resources, this.permissionOptions());
    if (effect === "allow") return undefined;
    if (effect === "deny") {
      const reason =
        agent === PLAN_AGENT_ID && details.action === "edit"
          ? `Cannot use ${toolName} to modify files outside the Plan directory: ${PLAN_DIRECTORY}`
          : `Permission denied: ${details.action}`;
      return { block: true, reason };
    }
    if (this.events.subscriberCount() === 0 && !this.push.hasDevices()) return undefined;
    const rawId = binding.sessionId;
    const openCodeId = toOpenCodeSessionId(rawId);
    const action = details.action;
    const allowed = this.alwaysAllowed.get(rawId);
    if (allowed?.has(action) || this.hasSavedPermission(rawId, action)) return undefined;
    let entries: SessionEntry[] = [];
    try {
      entries = ctx.sessionManager.getBranch() as SessionEntry[];
    } catch {
      entries = [];
    }
    const assistantMessageID =
      this.toolContexts.get(event.toolCallId)?.assistantMessageID ??
      findAssistantMessageIdForToolCall(entries, event.toolCallId, { overrides: this.messageIds.forSession(rawId) }) ??
      this.live.get(rawId)?.messageID ??
      `msg_${randomBase64Url(8)}`;
    const requestID = `per_${randomBase64Url(12)}`;
    const request: Record<string, unknown> = {
      id: requestID,
      sessionID: openCodeId,
      action: details.action,
      resources: details.resources,
      save: details.save,
      metadata: details.metadata,
      source: { type: "tool", messageID: assistantMessageID, id: event.toolCallId },
    };

    const signal = ctx.signal;
    if (signal?.aborted) {
      return { block: true, reason: "Tool execution aborted" };
    }

    let resolveDecision!: (outcome: { decision: PermissionDecision; message?: string }) => void;
    const decisionPromise = new Promise<{ decision: PermissionDecision; message?: string }>((resolvePromise) => {
      resolveDecision = resolvePromise;
    });

    const pending: PendingPermission = {
      request,
      sessionID: openCodeId,
      rawSessionId: rawId,
      toolCallId: event.toolCallId,
      action: details.action,
      createdAt: this.now(),
      settled: false,
      resolve: resolveDecision,
      timer: setTimeout(() => this.settlePermission(pending, "timeout"), this.permissionTimeoutMs),
    };
    pending.timer.unref?.();
    this.pendingPermissions.set(requestID, pending);

    if (signal) {
      const onAbort = () => this.settlePermission(pending, "abort");
      signal.addEventListener("abort", onAbort, { once: true });
      pending.abortCleanup = () => signal.removeEventListener("abort", onAbort);
    }

    this.events.publish("permission.asked", request, { directory: binding.cwd });
    this.push.send({
      id: requestID,
      type: "permission",
      sessionID: openCodeId,
      directory: binding.cwd,
      time: this.now(),
      title: this.sessionTitleFor(binding),
      body: `Needs permission: ${details.action}`,
      attention: true,
      data: {
        requestID,
        replySessionID: openCodeId,
        action: details.action,
        resources: details.resources,
        ...(details.save.length > 0 ? { save: details.save } : {}),
        decisions: details.save.length > 0 ? ["once", "always", "reject"] : ["once", "reject"],
        source: { type: "tool", messageID: assistantMessageID, id: event.toolCallId },
      },
    });

    // Let the local TUI user answer too, racing the phone. This does not block Pi's
    // tool_call when the remote client is the only responder.
    if (ctx.hasUI && ctx.mode !== "print" && ctx.mode !== "json") {
      const dialogAbort = new AbortController();
      pending.cancelDialog = () => dialogAbort.abort();
      const summary = `${details.action}: ${details.resources.join(", ")}`.slice(0, 300);
      void (async () => {
        try {
          const ok = await ctx.ui.confirm(`Allow ${toolName}?`, summary, {
            signal: dialogAbort.signal,
            timeout: this.permissionTimeoutMs,
          });
          if (!pending.settled) this.settlePermission(pending, ok ? "once" : "reject");
        } catch {
          // Dialog was dismissed or cancelled; the phone can still answer.
        }
      })();
    }

    const outcome = await decisionPromise;
    if (outcome.decision === "once" || outcome.decision === "always") {
      if (outcome.decision === "always") {
        let set = this.alwaysAllowed.get(rawId);
        if (!set) {
          set = new Set();
          this.alwaysAllowed.set(rawId, set);
        }
        set.add(details.action);
        this.recordSavedPermission(rawId, details.action, "*");
      }
      return undefined;
    }
    if (outcome.decision === "reject") {
      const note = outcome.message?.trim();
      const reason = `The user rejected permission${note ? ` with the following feedback: ${note}` : ""}`;
      this.rejectedToolCalls.set(event.toolCallId, reason);
      return { block: true, reason };
    }
    if (outcome.decision === "timeout") {
      const reason = "The user rejected permission with the following feedback: Permission request timed out";
      this.rejectedToolCalls.set(event.toolCallId, reason);
      return { block: true, reason };
    }
    return { block: true, reason: "Tool execution aborted" };
  }

  // ---------------------------------------------------------------------------
  // Pi event translation
  // ---------------------------------------------------------------------------

  /**
   * Occurrence index of the message currently being announced. Some hosts append the message
   * to the session branch before emitting `message_start`; exclude that self entry so live and
   * REST IDs agree.
   */
  private occurrenceForMessage(binding: PiBinding, role: "user" | "assistant", message: any): number {
    const timestamp = asNumber(message?.timestamp);
    if (timestamp === undefined) return 0;
    let count = 0;
    let skippedSelf = false;
    let selfKey: string | undefined;
    try {
      selfKey = JSON.stringify(message?.content);
    } catch {
      selfKey = undefined;
    }
    try {
      for (const entry of binding.ctx.sessionManager.getBranch() as any[]) {
        if (entry?.type !== "message" || entry.message?.role !== role || entry.message?.timestamp !== timestamp) continue;
        if (!skippedSelf && selfKey !== undefined) {
          let entryKey: string | undefined;
          try {
            entryKey = JSON.stringify(entry.message?.content);
          } catch {
            entryKey = undefined;
          }
          if (entryKey === selfKey) {
            skippedSelf = true;
            continue;
          }
        }
        count += 1;
      }
    } catch {
      // Ignore.
    }
    return count;
  }

  private ensureLive(binding: PiBinding, message: any): LiveAssistant {
    const rawId = binding.sessionId;
    let live = this.live.get(rawId);
    const incomingTimestamp = asNumber(message?.timestamp);
    if (live) {
      // One agent run has several assistant messages (one per model step). A new timestamp starts
      // a new live message; keeping the first live object merges later steps into its message ID.
      if (incomingTimestamp === undefined || live.timestamp === incomingTimestamp) return live;
      this.closeOpenReasoning(binding, live);
      this.live.delete(rawId);
    }
    const timestamp = incomingTimestamp ?? this.now();
    const occurrence = this.occurrenceForMessage(binding, "assistant", message);
    const messageID = messageIdFor("assistant", timestamp, occurrence, this.messageIds.forSession(rawId));
    live = {
      rawSessionId: rawId,
      sessionID: toOpenCodeSessionId(rawId),
      messageID,
      timestamp,
      started: false,
      sawUpdate: false,
      textOrdinals: new Map(),
      textCount: 0,
      reasoningOrdinals: new Map(),
      reasoningCount: 0,
      reasoningTexts: new Map(),
      reasoningEnded: new Set(),
      toolIds: new Map(),
    };
    this.live.set(rawId, live);
    return live;
  }

  private startStep(binding: PiBinding, live: LiveAssistant): void {
    if (live.started) return;
    live.started = true;
    this.runHadStep.set(live.rawSessionId, true);
    const model = this.currentModelRef(binding) ?? { id: "unknown", providerID: "unknown" };
    this.events.publish(
      "session.step.started",
      {
        sessionID: live.sessionID,
        assistantMessageID: live.messageID,
        agent: this.agentForBinding(binding),
        model,
        started: live.timestamp,
        created: this.now(),
      },
      { directory: binding.cwd },
    );
  }

  private textOrdinal(live: LiveAssistant, contentIndex: number, publishStarted: boolean, binding: PiBinding): number {
    let ordinal = live.textOrdinals.get(contentIndex);
    if (ordinal === undefined) {
      ordinal = live.textCount;
      live.textCount += 1;
      live.textOrdinals.set(contentIndex, ordinal);
      if (publishStarted) {
        this.events.publish(
          "session.text.started",
          { sessionID: live.sessionID, assistantMessageID: live.messageID, ordinal },
          { directory: binding.cwd },
        );
      }
    }
    return ordinal;
  }

  private reasoningOrdinal(live: LiveAssistant, contentIndex: number, publishStarted: boolean, binding: PiBinding): number {
    let ordinal = live.reasoningOrdinals.get(contentIndex);
    if (ordinal === undefined) {
      ordinal = live.reasoningCount;
      live.reasoningCount += 1;
      live.reasoningOrdinals.set(contentIndex, ordinal);
      if (publishStarted) {
        this.events.publish(
          "session.reasoning.started",
          { sessionID: live.sessionID, assistantMessageID: live.messageID, ordinal },
          { directory: binding.cwd },
        );
      }
    }
    return ordinal;
  }

  /**
   * Finish a reasoning block. Providers may emit `thinking_end` only at the end of the whole
   * response, after text/tool blocks have already started; closing at the block transition keeps
   * the thought visible while the rest of the answer streams.
   */
  private closeReasoning(
    binding: PiBinding,
    live: LiveAssistant,
    contentIndex: number,
    finalText?: string,
  ): void {
    if (live.reasoningEnded.has(contentIndex)) return;
    const ordinal = this.reasoningOrdinal(live, contentIndex, true, binding);
    const text = finalText ?? live.reasoningTexts.get(contentIndex) ?? "";
    live.reasoningEnded.add(contentIndex);
    this.events.publish(
      "session.reasoning.ended",
      { sessionID: live.sessionID, assistantMessageID: live.messageID, ordinal, text },
      { directory: binding.cwd },
    );
  }

  private closeOpenReasoning(binding: PiBinding, live: LiveAssistant): void {
    for (const contentIndex of [...live.reasoningOrdinals.keys()]) {
      if (!live.reasoningEnded.has(contentIndex)) this.closeReasoning(binding, live, contentIndex);
    }
  }

  private toolInfo(live: LiveAssistant, contentIndex: number, partial: any): { id: string; name: string } {
    let info = live.toolIds.get(contentIndex);
    if (!info) {
      const block = Array.isArray(partial?.content) ? partial.content[contentIndex] : undefined;
      const id = isRecord(block) && typeof block.id === "string" && block.id ? block.id : `call_${live.messageID}_${contentIndex}`;
      const name = isRecord(block) && typeof block.name === "string" && block.name ? block.name : "tool";
      info = { id, name };
      live.toolIds.set(contentIndex, info);
    }
    return info;
  }

  private emitSyntheticParts(binding: PiBinding, live: LiveAssistant, message: any): void {
    const blocks = Array.isArray(message?.content) ? message.content : [];
    blocks.forEach((block: any, index: number) => {
      if (!isRecord(block)) return;
      if (block.type === "text" && typeof block.text === "string") {
        const ordinal = this.textOrdinal(live, index, true, binding);
        this.events.publish(
          "session.text.ended",
          { sessionID: live.sessionID, assistantMessageID: live.messageID, ordinal, text: block.text },
          { directory: binding.cwd },
        );
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        const ordinal = this.reasoningOrdinal(live, index, true, binding);
        this.events.publish(
          "session.reasoning.ended",
          { sessionID: live.sessionID, assistantMessageID: live.messageID, ordinal, text: block.thinking },
          { directory: binding.cwd },
        );
      } else if (block.type === "toolCall" && typeof block.id === "string") {
        const info = this.toolInfo(live, index, message);
        this.events.publish(
          "session.tool.input.started",
          { sessionID: live.sessionID, assistantMessageID: live.messageID, id: info.id, name: info.name },
          { directory: binding.cwd },
        );
        this.events.publish(
          "session.tool.input.ended",
          {
            sessionID: live.sessionID,
            assistantMessageID: live.messageID,
            id: info.id,
            text: JSON.stringify(normalizeSubagentToolInput(info.name, isRecord(block.arguments) ? block.arguments : {})),
          },
          { directory: binding.cwd },
        );
      }
    });
  }

  onPiEvent(instanceId: number, pi: ExtensionAPI, event: any, ctx: ExtensionContext): any {
    try {
      if (!event || typeof event !== "object") return undefined;
      this.touch(instanceId, ctx);
      const binding = this.binding && this.binding.instanceId === instanceId ? this.binding : null;

      switch (event.type) {
        case "session_info_changed": {
          if (!binding) return undefined;
          this.syncGoalForBinding(binding);
          let title: string | undefined = event.name;
          if (!title) {
            try {
              title = sessionTitleFromEntries(ctx.sessionManager.getBranch() as SessionEntry[], undefined);
            } catch {
              title = "New session";
            }
          }
          this.events.publish(
            "session.renamed",
            { sessionID: toOpenCodeSessionId(binding.sessionId), title: makeTitle(title) },
            { directory: binding.cwd },
          );
          return undefined;
        }

        case "model_select": {
          if (!binding) return undefined;
          const model = toModelRef(event.model as ModelLike, thinkingLevelToVariant(ctx.thinkingLevel));
          const previous = event.previousModel ? toModelRef(event.previousModel as ModelLike) : undefined;
          this.events.publish(
            "session.model.selected",
            {
              sessionID: toOpenCodeSessionId(binding.sessionId),
              model,
              ...(previous ? { previous } : {}),
            },
            { directory: binding.cwd },
          );
          return undefined;
        }

        case "agent_start": {
          if (!binding) return undefined;
          const rawId = binding.sessionId;
          this.busyStart.set(rawId, this.now());
          this.lastRunError.delete(rawId);
          this.runHadStep.set(rawId, false);
          this.live.delete(rawId);
          this.syncGoalForBinding(binding);
          this.events.publish(
            "session.execution.started",
            { sessionID: toOpenCodeSessionId(rawId) },
            { directory: binding.cwd },
          );
          return undefined;
        }

        case "agent_settled": {
          if (!binding) return undefined;
          const rawId = binding.sessionId;
          const sessionID = toOpenCodeSessionId(rawId);
          const aborted = event.aborted === true;
          const runError = this.lastRunError.get(rawId);
          const ran = this.runHadStep.get(rawId) === true;
          const live = this.live.get(rawId);
          if (live) this.closeOpenReasoning(binding, live);
          try {
            this.snapshots.endTurn(rawId, binding.cwd);
          } catch {
            // Snapshot end capture is best effort.
          }
          if (aborted) {
            this.lastOutcome.set(rawId, "interrupted");
            this.events.publish("session.execution.interrupted", { sessionID, reason: "user" }, { directory: binding.cwd });
          } else if (runError) {
            this.lastOutcome.set(rawId, "failed");
            this.events.publish("session.execution.failed", { sessionID, error: runError }, { directory: binding.cwd });
          } else {
            this.lastOutcome.set(rawId, "succeeded");
            this.events.publish("session.execution.succeeded", { sessionID }, { directory: binding.cwd });
          }
          if (!aborted) {
            const outcome = runError ? "failed" : "succeeded";
            if (outcome === "failed" || ran) {
              const summary = ran ? this.lastTurnAssistant(binding, rawId, sessionID, live?.messageID) : {};
              this.push.send({
                id: sessionID,
                type: "turn",
                sessionID,
                directory: binding.cwd,
                time: this.now(),
                title: this.sessionTitleFor(binding),
                body: outcome === "failed" ? "Failed" : "Finished",
                attention: false,
                data: {
                  outcome,
                  ...(summary.messageID ? { messageID: summary.messageID } : {}),
                  idleMessageID: summary.messageID ?? live?.messageID ?? sessionID,
                  ...(summary.text ? { text: summary.text } : {}),
                  ...(runError ? { error: { type: runError.type, message: runError.message } } : {}),
                },
              });
            }
          }
          this.busyStart.delete(rawId);
          this.idleAt.set(rawId, this.now());
          this.clearLiveSession(rawId);
          this.runHadStep.delete(rawId);
          const deferredMove = this.pendingMoves.get(rawId);
          if (deferredMove) {
            this.pendingMoves.delete(rawId);
            const wasAborted = aborted;
            void (async () => {
              try {
                await this.performSessionMove(rawId, deferredMove);
              } catch {
                // A deferred move can fail if its destination disappeared after it was accepted.
                return;
              }
              const fresh = this.binding;
              if (!fresh || fresh.sessionId !== rawId) return;
              if (wasAborted) {
                this.syncGoalForBinding(fresh);
                this.scheduleGoalSync(fresh);
                if (this.resumeAfterAbort.delete(rawId)) this.triggerResume(fresh);
                return;
              }
              this.resumeAfterAbort.delete(rawId);
              const queue = this.pendingPrompts.get(rawId);
              if (queue) {
                for (const entry of [...queue]) {
                  if (!entry.sent) continue;
                  this.dropPendingPrompt(rawId, entry.id, true, fresh.cwd);
                }
              }
              this.deliverNextQueuedPrompt(fresh);
              this.syncGoalForBinding(fresh);
              this.scheduleGoalSync(fresh);
            })();
            return undefined;
          }
          if (aborted) {
            this.syncGoalForBinding(binding);
            this.scheduleGoalSync(binding);
            if (this.resumeAfterAbort.delete(rawId)) this.triggerResume(binding);
            return undefined;
          }
          this.resumeAfterAbort.delete(rawId);
          const queue = this.pendingPrompts.get(rawId);
          if (queue) {
            for (const entry of [...queue]) {
              if (!entry.sent) continue;
              this.dropPendingPrompt(rawId, entry.id, true, binding.cwd);
            }
          }
          this.deliverNextQueuedPrompt(binding);
          this.syncGoalForBinding(binding);
          this.scheduleGoalSync(binding);
          return undefined;
        }

        case "message_start": {
          if (!binding) return undefined;
          const message = event.message;
          if (!message || typeof message !== "object") return undefined;
          const rawId = binding.sessionId;
          const sessionID = toOpenCodeSessionId(rawId);
          if (message.role === "custom" && message.customType === "opencode-synthetic") {
            const details = isRecord(message.details) ? message.details : {};
            const id = asString(details.id);
            if (id) {
              this.inboxItems.get(rawId)?.delete(id);
              this.events.publish(
                "session.inbox.delivered",
                { sessionID, inboxID: id },
                { directory: binding.cwd },
              );
            }
            return undefined;
          }
          if (message.role === "user") {
            const ts = asNumber(message.timestamp) ?? this.now();
            const occurrence = this.occurrenceForMessage(binding, "user", message);
            const { text, files } = userContentToOpenCode(message.content);
            const queue = this.pendingPrompts.get(rawId) ?? [];
            let matchedIndex = queue.findIndex((entry) => entry.text === text);
            if (matchedIndex < 0) {
              matchedIndex = queue.findIndex((entry) => entry.text.trim() === text.trim());
            }
            if (matchedIndex >= 0) {
              const [matched] = queue.splice(matchedIndex, 1);
              this.inboxItems.get(rawId)?.delete(matched!.id);
              this.messageIds.set(rawId, messageKey("user", ts, occurrence), matched!.id);
              if (matched!.metadata) this.messageMetadata.set(rawId, matched!.id, matched!.metadata);
              this.events.publish(
                "session.inbox.delivered",
                { sessionID, inboxID: matched!.id },
                { directory: binding.cwd },
              );
            } else {
              const id = messageIdFor("user", ts, occurrence, this.messageIds.forSession(rawId));
              const item: Record<string, unknown> = {
                id,
                sessionID,
                time: { created: ts },
                type: "user",
                delivery: "steer",
                payload: { text, ...(files.length > 0 ? { files } : {}) },
              };
              this.events.publish("session.inbox.enqueued", { sessionID, inboxID: id, item }, { directory: binding.cwd });
              this.events.publish("session.inbox.delivered", { sessionID, inboxID: id }, { directory: binding.cwd });
            }
          } else if (message.role === "assistant") {
            const live = this.ensureLive(binding, message);
            this.startStep(binding, live);
          }
          return undefined;
        }

        case "message_update": {
          if (!binding) return undefined;
          const message = event.message;
          if (!message || message.role !== "assistant") return undefined;
          const live = this.ensureLive(binding, message);
          this.startStep(binding, live);
          live.sawUpdate = true;
          const update = event.assistantMessageEvent;
          if (!update || typeof update !== "object") return undefined;
          const contentIndex = asNumber(update.contentIndex) ?? 0;
          const directory = binding.cwd;

          switch (update.type) {
            case "text_start": {
              this.closeOpenReasoning(binding, live);
              this.textOrdinal(live, contentIndex, true, binding);
              break;
            }
            case "text_delta": {
              this.closeOpenReasoning(binding, live);
              const ordinal = this.textOrdinal(live, contentIndex, true, binding);
              this.events.publish(
                "session.text.delta",
                { sessionID: live.sessionID, assistantMessageID: live.messageID, ordinal, delta: String(update.delta ?? "") },
                { directory },
              );
              break;
            }
            case "text_end": {
              this.closeOpenReasoning(binding, live);
              const ordinal = this.textOrdinal(live, contentIndex, true, binding);
              this.events.publish(
                "session.text.ended",
                { sessionID: live.sessionID, assistantMessageID: live.messageID, ordinal, text: String(update.content ?? "") },
                { directory },
              );
              break;
            }
            case "thinking_start": {
              this.reasoningOrdinal(live, contentIndex, true, binding);
              if (!live.reasoningTexts.has(contentIndex)) live.reasoningTexts.set(contentIndex, "");
              break;
            }
            case "thinking_delta": {
              const ordinal = this.reasoningOrdinal(live, contentIndex, true, binding);
              const delta = String(update.delta ?? "");
              live.reasoningTexts.set(contentIndex, (live.reasoningTexts.get(contentIndex) ?? "") + delta);
              if (!live.reasoningEnded.has(contentIndex)) {
                this.events.publish(
                  "session.reasoning.delta",
                  { sessionID: live.sessionID, assistantMessageID: live.messageID, ordinal, delta },
                  { directory },
                );
              }
              break;
            }
            case "thinking_end": {
              const text = String(update.content ?? live.reasoningTexts.get(contentIndex) ?? "");
              live.reasoningTexts.set(contentIndex, text);
              this.closeReasoning(binding, live, contentIndex, text);
              break;
            }
            case "toolcall_start": {
              this.closeOpenReasoning(binding, live);
              const info = this.toolInfo(live, contentIndex, update.partial);
              this.toolContexts.set(info.id, {
                rawSessionId: live.rawSessionId,
                sessionID: live.sessionID,
                assistantMessageID: live.messageID,
                name: info.name,
              });
              this.events.publish(
                "session.tool.input.started",
                { sessionID: live.sessionID, assistantMessageID: live.messageID, id: info.id, name: info.name },
                { directory },
              );
              break;
            }
            case "toolcall_delta": {
              this.closeOpenReasoning(binding, live);
              const info = this.toolInfo(live, contentIndex, update.partial);
              this.events.publish(
                "session.tool.input.delta",
                {
                  sessionID: live.sessionID,
                  assistantMessageID: live.messageID,
                  id: info.id,
                  delta: String(update.delta ?? ""),
                },
                { directory },
              );
              break;
            }
            case "toolcall_end": {
              this.closeOpenReasoning(binding, live);
              const toolCall = update.toolCall ?? {};
              const info = this.toolInfo(live, contentIndex, update.partial);
              const id = asString(toolCall.id) ?? info.id;
              const name = asString(toolCall.name) ?? info.name;
              live.toolIds.set(contentIndex, { id, name });
              this.toolContexts.set(id, {
                rawSessionId: live.rawSessionId,
                sessionID: live.sessionID,
                assistantMessageID: live.messageID,
                name,
                args: toolCall.arguments,
              });
              this.events.publish(
                "session.tool.input.ended",
                {
                  sessionID: live.sessionID,
                  assistantMessageID: live.messageID,
                  id,
                  text: JSON.stringify(normalizeSubagentToolInput(name, isRecord(toolCall.arguments) ? toolCall.arguments : {})),
                },
                { directory },
              );
              break;
            }
            default:
              break;
          }
          return undefined;
        }

        case "message_end": {
          if (!binding) return undefined;
          const message = event.message;
          if (!message || message.role !== "assistant") return undefined;
          const rawId = binding.sessionId;
          const live = this.ensureLive(binding, message);
          this.startStep(binding, live);
          if (!live.sawUpdate) {
            live.sawUpdate = true;
            this.emitSyntheticParts(binding, live, message);
          }
          this.closeOpenReasoning(binding, live);
          const stopReason = asString(message.stopReason);
          const tokens = toOpenCodeTokens(message.usage) ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
          const cost = usageCostTotal(message.usage);
          if (stopReason === "error" || stopReason === "aborted") {
            const error =
              stopReason === "aborted"
                ? { type: "aborted", message: asString(message.errorMessage) ?? "Aborted" }
                : { type: "error", message: asString(message.errorMessage) ?? "Model request failed" };
            this.lastRunError.set(rawId, error);
            this.events.publish(
              "session.step.failed",
              {
                sessionID: live.sessionID,
                assistantMessageID: live.messageID,
                error,
                ...(stopReason === "error" ? { finish: "error" } : {}),
                cost,
                tokens,
              },
              { directory: binding.cwd },
            );
          } else {
            const finish = finishReason(stopReason) ?? "stop";
            this.lastRunError.delete(rawId);
            this.events.publish(
              "session.step.ended",
              {
                sessionID: live.sessionID,
                assistantMessageID: live.messageID,
                finish,
                cost,
                tokens,
                ...(stopReason ? { rawFinish: stopReason } : {}),
              },
              { directory: binding.cwd },
            );
          }
          this.syncGoalForBinding(binding);
          this.scheduleGoalSync(binding);
          return undefined;
        }

        case "tool_execution_start": {
          if (!binding) return undefined;
          const rawId = binding.sessionId;
          const sessionID = toOpenCodeSessionId(rawId);
          const toolCallId = asString(event.toolCallId) ?? "";
          const toolName = asString(event.toolName) ?? "tool";
          let assistantMessageID = this.toolContexts.get(toolCallId)?.assistantMessageID;
          if (!assistantMessageID && event.parentToolCallId) {
            assistantMessageID = this.toolContexts.get(String(event.parentToolCallId))?.assistantMessageID;
          }
          if (!assistantMessageID) {
            try {
              assistantMessageID = findAssistantMessageIdForToolCall(
                ctx.sessionManager.getBranch() as SessionEntry[],
                toolCallId,
                { overrides: this.messageIds.forSession(rawId) },
              );
            } catch {
              assistantMessageID = undefined;
            }
          }
          if (!assistantMessageID) assistantMessageID = this.live.get(rawId)?.messageID ?? `msg_${randomBase64Url(8)}`;
          const info: ToolExecInfo = {
            rawSessionId: rawId,
            sessionID,
            assistantMessageID,
            name: toolName,
            toolName,
            args: event.args,
          };
          this.toolExec.set(toolCallId, info);
          this.events.publish(
            "session.tool.called",
            {
              sessionID,
              assistantMessageID,
              id: toolCallId,
              name: toolName,
              input: normalizeSubagentToolInput(toolName, isRecord(event.args) ? event.args : {}),
              executed: true,
            },
            { directory: binding.cwd },
          );
          if (toolName === "bash" && toolCallId) {
            const args = isRecord(event.args) ? event.args : {};
            const command = asString(args.command) ?? "";
            const existing = this.findToolShell(toolCallId);
            if (existing) {
              if (command) existing.command = command;
              existing.cwd = binding.cwd;
            } else {
              this.prepareBashShell(toolCallId, command, binding.cwd);
            }
          }
          return undefined;
        }

        case "tool_execution_update": {
          if (!binding) return undefined;
          const toolCallId = asString(event.toolCallId) ?? "";
          const shellId = this.toolShells.get(toolCallId);
          if (shellId) {
            const shell = this.shells.get(shellId);
            if (shell && !shell.rawOutput) {
              const partial = event.partialResult;
              const output = extractText(isRecord(partial) ? partial.content : undefined);
              if (output) {
                shell.output = output;
                try {
                  writeFileSync(shell.file, output, "utf8");
                } catch {
                  // Best effort.
                }
              }
            }
          }
          const info = this.toolExec.get(toolCallId) ?? this.toolContexts.get(toolCallId);
          if (!info) return undefined;
          const partial = event.partialResult;
          const output = extractText(isRecord(partial) ? partial.content : undefined);
          const metadata = toolDetailsToMetadata(info.name, info.args, isRecord(partial) ? partial.details : undefined, binding.cwd) ?? {};
          if (output) metadata.output = output;
          if (this.toolExec.has(toolCallId)) {
            const execInfo = this.toolExec.get(toolCallId)!;
            execInfo.metadata = metadata;
          }
          this.events.publish(
            "session.tool.progress",
            {
              sessionID: info.sessionID,
              assistantMessageID: info.assistantMessageID,
              id: toolCallId,
              metadata,
              ...(output ? { output } : {}),
            },
            { directory: binding.cwd },
          );
          return undefined;
        }

        case "tool_execution_end": {
          if (!binding) return undefined;
          const rawId = binding.sessionId;
          const sessionID = toOpenCodeSessionId(rawId);
          const toolCallId = asString(event.toolCallId) ?? "";
          const toolName = asString(event.toolName) ?? this.toolExec.get(toolCallId)?.name ?? "tool";
          const info = this.toolExec.get(toolCallId) ?? this.toolContexts.get(toolCallId);
          const assistantMessageID = info?.assistantMessageID ?? this.live.get(rawId)?.messageID ?? `msg_${randomBase64Url(8)}`;
          const result = event.result;
          const isError = event.isError === true;
          const shellId = this.toolShells.get(toolCallId);
          if (shellId) {
            this.toolShells.delete(toolCallId);
            const shell = this.shells.get(shellId);
            if (shell) {
              const details = isRecord(result) && isRecord(result.details) ? result.details : {};
              const movedToBackground =
                shell.background === true || details.background === true || asString(details.shellID) === shell.id;
              if (movedToBackground) {
                // The tool call returned while the process keeps running; completeBashShell
                // will publish shell.exited and send the background-result notification later.
                shell.background = true;
                shell.metadata = { ...shell.metadata, background: true };
                shell.promote = undefined;
              } else {
                const output = extractText(isRecord(result) ? result.content : undefined);
                if (output && !shell.rawOutput) {
                  shell.output = output;
                  try {
                    writeFileSync(shell.file, output, "utf8");
                  } catch {
                    // Best effort.
                  }
                }
                const exit = asNumber(details.exitCode) ?? asNumber(details.exit);
                shell.status = "exited";
                if (exit !== undefined) shell.exit = exit;
                else if (isError) shell.exit = 1;
                shell.completed = this.now();
                shell.abort = undefined;
                shell.promote = undefined;
                this.finishShell(shell);
              }
            }
          }
          const content = mapToolResultContent(isRecord(result) ? result.content : undefined);
          const text = extractText(isRecord(result) ? result.content : undefined);
          const metadata = toolDetailsToMetadata(toolName, info?.args, isRecord(result) ? result.details : undefined, binding.cwd);
          if (metadata && this.toolExec.has(toolCallId)) {
            this.toolExec.get(toolCallId)!.metadata = metadata;
          }
          const directory = binding.cwd;

          if (isError) {
            const rejection = this.rejectedToolCalls.get(toolCallId);
            const error = classifyToolResultError(toolName, rejection ?? (text || `${toolName} failed`), true)!;
            this.events.publish(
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
              { directory },
            );
          } else {
            this.events.publish(
              "session.tool.success",
              {
                sessionID,
                assistantMessageID,
                id: toolCallId,
                content: content.length > 0 ? content : [{ type: "text", text: "" }],
                ...(metadata ? { metadata } : {}),
                executed: true,
              },
              { directory },
            );
            if (toolName === "write" || toolName === "edit") {
              const args = isRecord(info?.args) ? info!.args : {};
              const file = asString(args.path) ?? asString(args.file_path);
              if (file) {
                this.events.publish("filesystem.changed", { file, event: "change" }, { directory });
              }
            }
          }
          this.rejectedToolCalls.delete(toolCallId);
          this.toolExec.delete(toolCallId);
          this.toolContexts.delete(toolCallId);
          return undefined;
        }

        case "tool_call": {
          if (!binding) return undefined;
          return this.askPermission(binding, ctx, {
            toolCallId: String(event.toolCallId ?? ""),
            toolName: String(event.toolName ?? "tool"),
            input: event.input,
          });
        }

        default:
          return undefined;
      }
    } catch (error) {
      // Never let a translation bug break the Pi session. A permission gate failure fails closed.
      void error;
      if (event?.type === "tool_call") {
        return { block: true, reason: "Remote permission check failed" };
      }
      return undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Push notifications
  // ---------------------------------------------------------------------------

  pushInfo(): Record<string, unknown> {
    return { data: this.push.info() };
  }

  pushRegisterDevice(deviceID: string, body: unknown): Record<string, unknown> {
    return { data: this.push.register(deviceID, body) };
  }

  pushRemoveDevice(deviceID: string): void {
    this.push.remove(deviceID);
  }

  pushUpdateDevice(deviceID: string, body: unknown): Record<string, unknown> {
    return { data: this.push.update(deviceID, body) };
  }

  pushSetDeviceBell(deviceID: string, sessionID: string, body: unknown): Record<string, unknown> {
    return { data: this.push.setDeviceBell(deviceID, sessionID, body) };
  }

  pushRemoveDeviceBell(deviceID: string, sessionID: string): void {
    this.push.removeDeviceBell(deviceID, sessionID);
  }

  pushSetSessionBell(sessionID: string, body: unknown): Record<string, unknown> {
    return { data: this.push.setSessionBell(sessionID, body) };
  }

  pushRemoveSessionBell(sessionID: string): void {
    this.push.removeSessionBell(sessionID);
  }

  pushSetSettings(body: unknown): Record<string, unknown> {
    return { data: this.push.setSettings(body) };
  }

  // ---------------------------------------------------------------------------
  // Info / health
  // ---------------------------------------------------------------------------

  info(): Record<string, unknown> {
    const running = this.running;
    const urls: string[] = [];
    if (running) {
      if (running.urls.length > 0) urls.push(...running.urls);
      else urls.push(running.bindUrl);
    }
    return {
      version: this.version,
      pid: this.pid,
      hostname: this.hostname,
      urls: [...new Set(urls)],
      paths: { tmp: this.tmpDir },
      capabilities: { persistentPty: true },
    };
  }

  health(): Record<string, unknown> {
    return { healthy: true, ...this.info() };
  }

  // ---------------------------------------------------------------------------
  // Helpers used by API layer
  // ---------------------------------------------------------------------------

  nowMs(): number {
    return this.now();
  }

  cwd(): string {
    return this.requireBinding().cwd;
  }

  openCodeSessionId(): string {
    return toOpenCodeSessionId(this.requireBinding().sessionId);
  }

  isSessionRunning(sessionID: string): boolean {
    const binding = this.binding;
    if (!binding) return false;
    if (binding.sessionId !== toPiSessionId(sessionID)) return false;
    try {
      return !binding.ctx.isIdle();
    } catch {
      return false;
    }
  }

  async sessionExists(sessionID: string): Promise<boolean> {
    const rawId = toPiSessionId(sessionID);
    if (this.binding?.sessionId === rawId) return true;
    return Boolean(await this.findStoredSession(rawId));
  }

  tokenTtlMs(): number {
    return TOKEN_TTL_MS;
  }
}
