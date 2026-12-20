import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createExtension } from "../../src/index.ts";
import { RemoteService } from "../../src/service.ts";
import type { ModelLike } from "../../src/mapping.ts";

export interface TestModel extends ModelLike {
  name: string;
  provider: string;
  reasoning?: boolean;
  input?: string[];
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  contextWindow?: number;
  maxTokens?: number;
}

export const TEST_MODELS: TestModel[] = [
  {
    id: "kimi-k3",
    name: "Kimi K3",
    provider: "opencode-go",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
    contextWindow: 200_000,
    maxTokens: 16_384,
  },
  {
    id: "deepseek-v4",
    name: "DeepSeek V4",
    provider: "opencode-go",
    reasoning: false,
    input: ["text"],
    cost: { input: 0.2, output: 0.8, cacheRead: 0.02, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  },
  {
    id: "console-model",
    name: "Console Model",
    provider: "opencode",
    reasoning: false,
    input: ["text"],
    cost: { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 4_096,
  },
  {
    id: "gpt-x",
    name: "GPT X",
    provider: "openai-codex",
    reasoning: true,
    input: ["text"],
    cost: { input: 1, output: 3, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 4_096,
  },
  {
    id: "deepseek-chat",
    name: "DeepSeek Chat",
    provider: "deepseek",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  },
];

export interface Notification {
  message: string;
  level: string;
}

export interface FakeHarnessOptions {
  root?: string;
  models?: TestModel[];
  auth?: string[];
  cwd?: string;
  tunnelConnector?: ConstructorParameters<typeof RemoteService>[0]["tunnelConnector"];
  discoverOrigins?: ConstructorParameters<typeof RemoteService>[0]["discoverOrigins"];
  pushFetch?: typeof fetch;
  pushRetryDelayMs?: number;
}

export interface SubmittedPrompt {
  content: string | Record<string, unknown>[];
  options?: { deliverAs?: string; expandPromptTemplates?: boolean };
}

type Handler = (event: any, ctx: any) => any;

let harnessCounter = 0;

export class FakePiHarness {
  readonly root: string;
  readonly cwd: string;
  activeCwd: string;
  readonly agentDir: string;
  readonly stateDir: string;
  readonly service: RemoteService;
  readonly models: TestModel[];
  readonly auth: Set<string>;
  readonly notifications: Notification[] = [];
  readonly widgets = new Map<string, string[] | undefined>();
  readonly submittedPrompts: SubmittedPrompt[] = [];
  readonly instances: FakeInstance[] = [];
  current!: FakeInstance;
  confirmResult: boolean | (() => Promise<boolean>) = false;
  hasUI = false;
  customComponent: any;
  customShown = 0;
  nextCompaction: { summary?: string; error?: string; aborted?: boolean } = {};
  nextCompletion: { text?: string; error?: string; usage?: Record<string, unknown> } = {};
  readonly completions: { model: any; context: any; options: any }[] = [];
  readonly usageRecords: any[] = [];
  skills: { name: string; description?: string; path: string; content?: string }[] = [];
  mcpServers: { name: string; config?: Record<string, unknown> }[] = [];
  settings: Record<string, unknown> = {};
  tools: any[] = [];
  systemPrompt = "";
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  private timestampCounter = 1_800_000_000_000;
  private extensionFactory: (pi: ExtensionAPI) => void;
  private readonly originalAgentDir: string | undefined;

  constructor(options: FakeHarnessOptions = {}) {
    harnessCounter += 1;
    this.originalAgentDir = process.env.PI_CODING_AGENT_DIR;
    this.root = options.root ?? mkdtempSync(join(tmpdir(), `pi-oc-remote-${harnessCounter}-`));
    this.cwd = options.cwd ?? join(this.root, "project");
    this.activeCwd = this.cwd;
    this.agentDir = join(this.root, "agent");
    this.stateDir = join(this.agentDir, "opencode-remote");
    process.env.PI_CODING_AGENT_DIR = this.agentDir;
    mkdirSync(this.cwd, { recursive: true });
    this.models = options.models ?? TEST_MODELS;
    this.auth = new Set(options.auth ?? ["opencode-go"]);
    this.service = new RemoteService({
      stateDir: this.stateDir,
      pid: 4242,
      hostname: "testbox",
      tmpDir: join(this.root, "tmp"),
      tunnelConnector: options.tunnelConnector,
      discoverOrigins: options.discoverOrigins,
      ...(options.pushFetch ? { pushFetch: options.pushFetch } : {}),
      ...(options.pushRetryDelayMs !== undefined ? { pushRetryDelayMs: options.pushRetryDelayMs } : {}),
    });
    this.extensionFactory = createExtension(this.service);
    const sm = SessionManager.create(this.cwd);
    const model = this.models.find((candidate) => this.auth.has(candidate.provider)) ?? this.models[0];
    this.addInstance(sm, model);
  }

  private addInstance(sm: SessionManager, model: TestModel | undefined): FakeInstance {
    const instance = new FakeInstance(this, sm, model);
    this.instances.push(instance);
    this.current = instance;
    this.extensionFactory(instance.pi);
    return instance;
  }

  async start(): Promise<void> {
    await this.current.emit({ type: "session_start", reason: "startup" });
  }

  async dispose(): Promise<void> {
    await this.service.stop("test");
    try {
      this.current?.markStale();
    } catch {
      // ignore
    }
    if (this.originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = this.originalAgentDir;
    rmSync(this.root, { recursive: true, force: true });
  }

  nextTimestamp(): number {
    this.timestampCounter += 1;
    return this.timestampCounter;
  }

  hasProviderAuth(provider: string): boolean {
    if (this.auth.has(provider)) return true;
    try {
      const file = join(this.agentDir, "auth.json");
      if (!existsSync(file)) return false;
      const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      return Boolean(data && typeof data === "object" && provider in data);
    } catch {
      return false;
    }
  }

  async emit(event: Record<string, unknown>): Promise<any[]> {
    return this.current.emit(event);
  }

  async runCommand(args: string): Promise<void> {
    const command = this.current.commands.get("opencode-remote");
    if (!command) throw new Error("command not registered");
    await command.handler(args, this.current.commandContext());
  }

  async startRemote(mode: "local" | "lan" | "remote" = "local", port = 0): Promise<void> {
    await this.start();
    await this.runCommand(`start ${mode} ${port}`);
    const error = this.notifications.filter((n) => n.level === "error").map((n) => n.message).join("\n");
    if (!this.service.isRunning()) throw new Error(`start failed: ${error}`);
  }

  async replaceSession(reason: "new" | "resume", path?: string, withSession?: (ctx: ExtensionCommandContext) => Promise<void>): Promise<void> {
    const old = this.current;
    const previousSessionFile = old.sm.getSessionFile();
    await old.emit({ type: "session_shutdown", reason, ...(path ? { targetSessionFile: path } : {}) });
    old.markStale();
    const sm = reason === "new" ? SessionManager.create(this.activeCwd) : SessionManager.open(path!);
    if (reason === "resume") this.activeCwd = sm.getCwd();
    const model = old.model ?? this.models.find((candidate) => this.auth.has(candidate.provider));
    const fresh = this.addInstance(sm, model);
    fresh.thinkingLevel = old.thinkingLevel;
    await fresh.emit({ type: "session_start", reason, previousSessionFile });
    if (withSession) await withSession(fresh.commandContext());
  }

  /** Simulate Pi's /reload: old extension shuts down, a fresh extension instance starts. */
  async reloadExtension(): Promise<void> {
    const old = this.current;
    await old.emit({ type: "session_shutdown", reason: "reload" });
    old.markStale();
    const fresh = this.addInstance(old.sm, old.model);
    fresh.thinkingLevel = old.thinkingLevel;
    await fresh.emit({ type: "session_start", reason: "reload" });
  }

  async forkFromEntry(
    entryId: string,
    options?: { position?: "before" | "at" },
  ): Promise<{ cancelled: boolean; selectedText?: string }> {
    const old = this.current;
    const sm = old.sm;
    const selected = sm.getEntry(entryId) as any;
    if (!selected) throw new Error("Invalid entry ID for forking");
    const position = options?.position ?? "before";
    let targetLeafId: string | null;
    let selectedText: string | undefined;
    if (position === "at") {
      targetLeafId = selected.id;
    } else {
      if (selected.type !== "message" || selected.message?.role !== "user") {
        throw new Error("Invalid entry ID for forking");
      }
      targetLeafId = selected.parentId ?? null;
      const content = selected.message.content;
      selectedText =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter((block: any) => block?.type === "text")
                .map((block: any) => String(block.text ?? ""))
                .join("")
            : "";
    }
    const currentFile = sm.getSessionFile();
    const previousSessionFile = currentFile;
    let freshSm: SessionManager;
    if (currentFile && existsSync(currentFile)) {
      const manager = SessionManager.open(currentFile, undefined, this.cwd);
      const forkedPath = targetLeafId ? manager.createBranchedSession(targetLeafId) : undefined;
      if (forkedPath) {
        freshSm = SessionManager.open(forkedPath, undefined, this.cwd);
      } else {
        freshSm = SessionManager.create(this.cwd);
        freshSm.newSession({ parentSession: currentFile });
      }
    } else {
      freshSm = SessionManager.create(this.cwd);
      if (currentFile) freshSm.newSession({ parentSession: currentFile });
    }
    await old.emit({ type: "session_shutdown", reason: "fork", targetSessionFile: freshSm.getSessionFile() });
    old.markStale();
    const fresh = this.addInstance(freshSm, old.model);
    fresh.thinkingLevel = old.thinkingLevel;
    await fresh.emit({ type: "session_start", reason: "fork", previousSessionFile });
    return { cancelled: false, ...(selectedText !== undefined ? { selectedText } : {}) };
  }

  async navigateTreeTo(targetId: string): Promise<{ cancelled: boolean }> {
    const sm = this.current.sm;
    const entry = sm.getEntry(targetId) as any;
    if (!entry) throw new Error(`Entry ${targetId} not found`);
    if (entry.type === "message" && entry.message?.role === "user") {
      if (entry.parentId) sm.branch(entry.parentId);
      else sm.resetLeaf();
    } else {
      sm.branch(entry.id);
    }
    return { cancelled: false };
  }

  async performCompaction(
    instance: FakeInstance,
    options?: { onComplete?: (result: unknown) => void; onError?: (error: Error) => void },
  ): Promise<void> {
    const config = this.nextCompaction;
    this.nextCompaction = {};
    const reason = "manual";
    await instance.emit({
      type: "session_before_compact",
      reason,
      preparation: {},
      branchEntries: [],
      willRetry: false,
      signal: new AbortController().signal,
    });
    if (config.error || config.aborted) {
      await instance.emit({
        type: "session_compact_failed",
        reason,
        ...(config.error ? { errorMessage: config.error } : {}),
        aborted: Boolean(config.aborted),
        willRetry: false,
        fromExtension: false,
      });
      options?.onError?.(new Error(config.error ?? "Compaction aborted"));
      return;
    }
    const summary = config.summary ?? "Compaction summary";
    const entryId = instance.sm.appendCompaction(summary, "", 1000, undefined, false, {
      input: 100,
      output: 20,
      total: 0.01,
    } as any);
    const entry = instance.sm.getEntries().find((candidate: any) => candidate.id === entryId);
    await instance.emit({
      type: "session_compact",
      compactionEntry: entry,
      fromExtension: false,
      reason,
      willRetry: false,
    });
    options?.onComplete?.({
      summary,
      firstKeptEntryId: entryId,
      tokensBefore: 1000,
      estimatedTokensAfter: 100,
      usage: { input: 100, output: 20 },
    });
  }

  /** Deliver the next prompt that was handed to pi.sendUserMessage() as a Pi user message. */
  async deliverNextUserMessage(): Promise<any> {
    const submission = this.submittedPrompts.shift();
    if (!submission) throw new Error("No submitted prompt to deliver");
    const parkedIndex = this.current.parkedSubmissions.indexOf(submission);
    if (parkedIndex >= 0) this.current.parkedSubmissions.splice(parkedIndex, 1);
    return this.deliverUserMessage(submission.content);
  }

  async deliverUserMessage(content: string | Record<string, unknown>[]): Promise<any> {
    const message = {
      role: "user",
      content,
      timestamp: this.nextTimestamp(),
    };
    const sm = this.current.sm;
    sm.appendMessage(message as any);
    await this.current.emit({ type: "message_start", message });
    await this.current.emit({ type: "message_end", message });
    return message;
  }

  async agentStart(): Promise<void> {
    this.current.isIdleFlag = false;
    this.current.abortController = new AbortController();
    await this.current.emit({ type: "agent_start" });
  }

  async agentSettled(aborted = false): Promise<void> {
    this.current.isIdleFlag = true;
    await this.current.emit({ type: "agent_settled", aborted });
    this.current.abortController = undefined;
  }

  async assistantMessage(options: {
    text?: string;
    reasoning?: string;
    toolCalls?: { id: string; name: string; arguments?: Record<string, unknown> }[];
    stopReason?: string;
    errorMessage?: string;
    usage?: Record<string, unknown>;
    stream?: boolean;
    timestamp?: number;
  }): Promise<any> {
    const instance = this.current;
    const timestamp = options.timestamp ?? this.nextTimestamp();
    const blocks: Record<string, unknown>[] = [];
    if (options.reasoning !== undefined) blocks.push({ type: "thinking", thinking: options.reasoning });
    if (options.text !== undefined) blocks.push({ type: "text", text: options.text });
    for (const call of options.toolCalls ?? []) {
      blocks.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments ?? {} });
    }
    const model = instance.model ?? this.models[0]!;
    const baseMessage: Record<string, unknown> = {
      role: "assistant",
      content: [],
      api: "openai-completions",
      provider: model.provider,
      model: model.id,
      usage: options.usage ?? {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
      },
      stopReason: "pending",
      timestamp,
    };

    await instance.emit({ type: "message_start", message: baseMessage });

    if (options.stream !== false) {
      let contentIndex = 0;
      if (options.reasoning !== undefined) {
        const partial = { ...baseMessage, content: [...blocks.slice(0, contentIndex), { type: "thinking", thinking: "" }] };
        await instance.emit({ type: "message_update", message: partial, assistantMessageEvent: { type: "thinking_start", contentIndex, partial } });
        const chunks = splitChunks(options.reasoning);
        for (const delta of chunks) {
          await instance.emit({
            type: "message_update",
            message: partial,
            assistantMessageEvent: { type: "thinking_delta", contentIndex, delta, partial },
          });
        }
        await instance.emit({
          type: "message_update",
          message: partial,
          assistantMessageEvent: { type: "thinking_end", contentIndex, content: options.reasoning, partial },
        });
        contentIndex += 1;
      }
      if (options.text !== undefined) {
        const partial = { ...baseMessage, content: [...blocks.slice(0, contentIndex), { type: "text", text: "" }] };
        await instance.emit({ type: "message_update", message: partial, assistantMessageEvent: { type: "text_start", contentIndex, partial } });
        for (const delta of splitChunks(options.text)) {
          await instance.emit({
            type: "message_update",
            message: partial,
            assistantMessageEvent: { type: "text_delta", contentIndex, delta, partial },
          });
        }
        await instance.emit({
          type: "message_update",
          message: partial,
          assistantMessageEvent: { type: "text_end", contentIndex, content: options.text, partial },
        });
        contentIndex += 1;
      }
      for (const call of options.toolCalls ?? []) {
        const partial = {
          ...baseMessage,
          content: [...blocks.slice(0, contentIndex), { type: "toolCall", id: call.id, name: call.name, arguments: {} }],
        };
        await instance.emit({ type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_start", contentIndex, partial } });
        const json = JSON.stringify(call.arguments ?? {});
        for (const delta of splitChunks(json)) {
          await instance.emit({
            type: "message_update",
            message: partial,
            assistantMessageEvent: { type: "toolcall_delta", contentIndex, delta, partial },
          });
        }
        await instance.emit({
          type: "message_update",
          message: partial,
          assistantMessageEvent: {
            type: "toolcall_end",
            contentIndex,
            toolCall: { id: call.id, name: call.name, arguments: call.arguments ?? {} },
            partial,
          },
        });
        contentIndex += 1;
      }
    }

    const stopReason = options.stopReason ?? ((options.toolCalls?.length ?? 0) > 0 ? "toolUse" : "stop");
    const finalMessage = {
      ...baseMessage,
      content: blocks,
      stopReason,
      ...(options.errorMessage ? { errorMessage: options.errorMessage } : {}),
    };
    instance.sm.appendMessage(finalMessage as any);
    await instance.emit({ type: "message_end", message: finalMessage });
    return finalMessage;
  }

  async toolExecutionStart(call: { id: string; name: string; arguments?: Record<string, unknown> }): Promise<void> {
    await this.current.emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments ?? {} });
  }

  emitToolCall(call: { id: string; name: string; arguments?: Record<string, unknown> }): Promise<any> {
    return this.current.emit({ type: "tool_call", toolCallId: call.id, toolName: call.name, input: call.arguments ?? {} }).then((results) => results[0]);
  }

  async toolExecutionUpdate(call: { id: string; name: string; arguments?: Record<string, unknown> }, partialResult: Record<string, unknown>): Promise<void> {
    await this.current.emit({
      type: "tool_execution_update",
      toolCallId: call.id,
      toolName: call.name,
      args: call.arguments ?? {},
      partialResult,
    });
  }

  async toolExecutionEnd(
    call: { id: string; name: string; arguments?: Record<string, unknown> },
    result: { content?: Record<string, unknown>[]; details?: Record<string, unknown>; isError?: boolean },
  ): Promise<void> {
    const toolResult = {
      role: "toolResult",
      toolCallId: call.id,
      toolName: call.name,
      content: result.content ?? [{ type: "text", text: "ok" }],
      details: result.details,
      isError: result.isError === true,
      timestamp: this.nextTimestamp(),
    };
    this.current.sm.appendMessage(toolResult as any);
    await this.current.emit({ type: "message_start", message: toolResult });
    await this.current.emit({ type: "message_end", message: toolResult });
    await this.current.emit({
      type: "tool_execution_end",
      toolCallId: call.id,
      toolName: call.name,
      result: { content: toolResult.content, details: toolResult.details },
      isError: toolResult.isError,
      durationMs: 5,
    });
  }
}

function splitChunks(text: string): string[] {
  if (text.length <= 4) return [text];
  const chunks: string[] = [];
  const size = Math.max(2, Math.ceil(text.length / 3));
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size));
  }
  return chunks;
}

export class FakeInstance {
  readonly harness: FakePiHarness;
  readonly sm: SessionManager;
  readonly pi: ExtensionAPI;
  readonly commands = new Map<string, { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void }>();
  readonly registeredTools = new Map<string, any>();
  readonly handlers = new Map<string, Handler[]>();
  readonly busHandlers = new Map<string, Set<(data: unknown) => void>>();
  readonly parkedSubmissions: SubmittedPrompt[] = [];
  model: TestModel | undefined;
  thinkingLevel = "medium";
  isIdleFlag = true;
  abortController: AbortController | undefined;
  abortCalled = false;
  stale = false;

  constructor(harness: FakePiHarness, sm: SessionManager, model: TestModel | undefined) {
    this.harness = harness;
    this.sm = sm;
    this.model = model;
    this.pi = this.buildPi();
  }

  markStale(): void {
    this.stale = true;
  }

  private assertLive(): void {
    if (this.stale) throw new Error("This extension ctx is stale after session replacement or reload.");
  }

  private buildPi(): ExtensionAPI {
    const instance = this;
    const pi = {
      on(event: string, handler: Handler) {
        const list = instance.handlers.get(event) ?? [];
        list.push(handler);
        instance.handlers.set(event, list);
        return () => {
          const current = instance.handlers.get(event) ?? [];
          instance.handlers.set(
            event,
            current.filter((candidate) => candidate !== handler),
          );
        };
      },
      registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void }) {
        let resolvedName = name;
        let suffix = 1;
        while (instance.commands.has(resolvedName)) {
          resolvedName = `${name}:${suffix}`;
          suffix += 1;
        }
        instance.commands.set(resolvedName, options);
      },
      registerTool(tool: any) {
        instance.registeredTools.set(tool.name, tool);
      },
      registerShortcut() {},
      registerFlag() {},
      getFlag() {
        return undefined;
      },
      registerMessageRenderer() {},
      registerMarkdownTransformer() {},
      registerEntryRenderer() {},
      registerToolRenderer() {},
      sendMessage(
        message: { customType: string; content: unknown; display?: boolean; details?: unknown },
        options?: { triggerTurn?: boolean; deliverAs?: string },
      ) {
        instance.assertLive();
        const appMessage = {
          role: "custom",
          customType: message.customType,
          content: message.content,
          display: message.display,
          details: message.details,
          timestamp: instance.harness.nextTimestamp(),
        };
        instance.sm.appendCustomMessageEntry(message.customType, message.content as any, message.display ?? true, message.details);
        void (async () => {
          await instance.emit({ type: "message_start", message: appMessage });
          await instance.emit({ type: "message_end", message: appMessage });
          if (options?.triggerTurn && instance.isIdleFlag) {
            await instance.harness.agentStart();
            // Pi drains parked steering input at the start of a new run.
            const parked = instance.parkedSubmissions.splice(0);
            for (const submission of parked) {
              const index = instance.harness.submittedPrompts.indexOf(submission);
              if (index >= 0) instance.harness.submittedPrompts.splice(index, 1);
              await instance.harness.deliverUserMessage(submission.content);
            }
          }
        })();
      },
      sendUserMessage(content: string | Record<string, unknown>[], options?: { deliverAs?: string; expandPromptTemplates?: boolean }) {
        instance.assertLive();
        if (typeof content === "string" && options?.expandPromptTemplates && content.startsWith("/")) {
          const rest = content.slice(1);
          const space = rest.indexOf(" ");
          const name = space < 0 ? rest : rest.slice(0, space);
          const args = space < 0 ? "" : rest.slice(space + 1);
          const command = instance.commands.get(name);
          if (command) {
            void Promise.resolve(command.handler(args, instance.commandContext())).catch(() => undefined);
            return;
          }
        }
        const submission = { content, options };
        instance.harness.submittedPrompts.push(submission);
        if (!instance.isIdleFlag && (options?.deliverAs === "steer" || options?.deliverAs === "followUp")) {
          instance.parkedSubmissions.push(submission);
        }
      },
      appendEntry(customType: string, data?: unknown) {
        instance.assertLive();
        try {
          instance.sm.appendCustomEntry(customType, data);
        } catch {
          // Best effort in the fake session manager.
        }
      },
      appendUsage(record: any) {
        instance.assertLive();
        instance.harness.usageRecords.push(record);
        try {
          instance.sm.appendUsage(record.kind, record.provider, record.model, record.usage, record.note);
        } catch {
          // Best effort in the fake session manager.
        }
      },
      setSessionName(name: string) {
        instance.assertLive();
        instance.sm.appendSessionInfo(name);
        void instance.emit({ type: "session_info_changed", name });
      },
      getSessionName() {
        return instance.sm.getSessionName();
      },
      setLabel() {},
      exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false, truncated: false }),
      getActiveTools() {
        return ["read", "bash", "edit", "write"];
      },
      getAllTools() {
        return instance.harness.tools;
      },
      getSettings() {
        return instance.harness.settings;
      },
      setActiveTools() {},
      getCommands() {
        const commands: any[] = [...instance.commands.entries()].map(([name, command]) => ({
          name,
          description: command.description,
          source: "extension",
          sourceInfo: { path: "test", source: "test", scope: "user", origin: "top-level" },
        }));
        for (const skill of instance.harness.skills) {
          commands.push({
            name: `skill:${skill.name}`,
            description: skill.description ?? "",
            source: "skill",
            sourceInfo: { path: skill.path, source: "skill", scope: "user", origin: "top-level" },
          });
        }
        return commands;
      },
      async setModel(model: TestModel) {
        instance.assertLive();
        if (!instance.harness.hasProviderAuth(model.provider)) return false;
        const previous = instance.model;
        instance.model = model;
        instance.sm.appendModelChange(model.provider, model.id);
        await instance.emit({ type: "model_select", model, previousModel: previous, source: "set" });
        return true;
      },
      getThinkingLevel() {
        return instance.thinkingLevel;
      },
      setThinkingLevel(level: string) {
        const previous = instance.thinkingLevel;
        instance.thinkingLevel = level;
        void instance.emit({ type: "thinking_level_select", level, previousLevel: previous });
      },
      registerProvider() {},
      unregisterProvider() {},
      registerVirtualModel() {},
      unregisterVirtualModel() {},
      registerMcpServer() {},
      unregisterMcpServer() {},
      getMcpServers() {
        return instance.harness.mcpServers.map((server) => ({
          name: server.name,
          config: server.config ?? { url: "https://example.test/mcp" },
          extensionPath: "test",
        }));
      },
      events: {
        on(channel: string, handler: (data: unknown) => void) {
          const set = instance.busHandlers.get(channel) ?? new Set();
          set.add(handler);
          instance.busHandlers.set(channel, set);
          return () => {
            set.delete(handler);
            if (set.size === 0) instance.busHandlers.delete(channel);
          };
        },
        emit(channel: string, data: unknown) {
          for (const handler of [...(instance.busHandlers.get(channel) ?? [])]) handler(data);
        },
      },
    };
    return pi as unknown as ExtensionAPI;
  }

  context(): ExtensionContext {
    const instance = this;
    const harness = this.harness;
    const ui = {
      notify(message: string, level?: string) {
        harness.notifications.push({ message, level: level ?? "info" });
      },
      setWidget(key: string, content: string[] | undefined) {
        harness.widgets.set(key, content);
      },
      confirm(_title: string, _message: string) {
        const result = harness.confirmResult;
        return typeof result === "function" ? result() : Promise.resolve(result);
      },
      select: async () => undefined,
      input: async () => undefined,
      editor: async () => undefined,
      custom: (factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: unknown) => void) => unknown) =>
        new Promise((resolve) => {
          harness.customShown += 1;
          const tui = { requestRender() {} };
          const theme = { fg: (_color: string, text: string) => text };
          const done = (value: unknown) => resolve(value);
          Promise.resolve(factory(tui, theme, {}, done)).then((component) => {
            harness.customComponent = component;
          });
        }),
      setStatus() {},
      setTitle() {},
      setEditorText() {},
      getEditorText() {
        return "";
      },
      pasteToEditor() {},
      addAutocompleteProvider() {},
      setEditorComponent() {},
      getEditorComponent() {
        return undefined;
      },
      get theme() {
        return {};
      },
      getAllThemes() {
        return [];
      },
      getTheme() {
        return undefined;
      },
      setTheme() {
        return { success: true };
      },
      getToolsExpanded() {
        return false;
      },
      setToolsExpanded() {},
      setWorkingMessage() {},
      setWorkingVisible() {},
      setWorkingIndicator() {},
      setHiddenThinkingLabel() {},
      setFooter() {},
      setHeader() {},
      onTerminalInput() {
        return () => undefined;
      },
    };
    const registry = {
      async getProviderAuth(provider: string) {
        instance.assertLive();
        if (!harness.hasProviderAuth(provider)) return undefined;
        return { auth: { apiKey: "sk-test-secret-do-not-leak" }, source: "test" };
      },
      getAvailable() {
        instance.assertLive();
        return harness.models.filter((model) => harness.hasProviderAuth(model.provider));
      },
      find(provider: string, id: string) {
        return harness.models.find((model) => model.provider === provider && model.id === id);
      },
      getProvider(id: string) {
        const known = id === "opencode" || id === "opencode-go" || harness.models.some((model) => model.provider === id);
        return known ? { id, name: id, auth: { apiKey: {} } } : undefined;
      },
      getProviderDisplayName(id: string) {
        return id;
      },
      async refresh() {
        instance.assertLive();
        return { errors: new Map() };
      },
      async complete(model: any, context: any, options: any) {
        instance.assertLive();
        instance.harness.completions.push({ model, context, options });
        const config = instance.harness.nextCompletion;
        instance.harness.nextCompletion = {};
        if (config.error) throw new Error(config.error);
        const usage = config.usage ?? {
          input: 10,
          output: 4,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 14,
          cost: { total: 0.01 },
        };
        return {
          role: "assistant",
          content: [{ type: "text", text: config.text ?? "Side answer" }],
          api: model.api ?? "openai-completions",
          provider: model.provider,
          model: model.id,
          usage,
          stopReason: "stop",
          timestamp: Date.now(),
        };
      },
      hasConfiguredAuth(model: ModelLike) {
        return harness.hasProviderAuth(model.provider);
      },
    };
    return {
      get ui() {
        instance.assertLive();
        return ui as any;
      },
      get mode() {
        instance.assertLive();
        return harness.hasUI ? "tui" : "print";
      },
      get hasUI() {
        instance.assertLive();
        return harness.hasUI;
      },
      get cwd() {
        instance.assertLive();
        return harness.activeCwd;
      },
      get sessionManager() {
        instance.assertLive();
        return instance.sm as any;
      },
      get modelRegistry() {
        instance.assertLive();
        return registry as any;
      },
      get model() {
        instance.assertLive();
        return instance.model as any;
      },
      get scopedModels() {
        instance.assertLive();
        return [];
      },
      get thinkingLevel() {
        instance.assertLive();
        return instance.thinkingLevel as any;
      },
      isIdle: () => {
        instance.assertLive();
        return instance.isIdleFlag;
      },
      isProjectTrusted: () => true,
      get signal() {
        instance.assertLive();
        return instance.abortController?.signal;
      },
      abort: () => {
        instance.assertLive();
        instance.abortCalled = true;
        instance.abortController?.abort();
      },
      hasPendingMessages: () => instance.parkedSubmissions.length > 0,
      shutdown: () => undefined,
      getContextUsage: () => instance.harness.contextUsage,
      compact: (options?: { onComplete?: (result: unknown) => void; onError?: (error: Error) => void }) => {
        instance.assertLive();
        void instance.harness.performCompaction(instance, options);
      },
      getSystemPrompt: () => instance.harness.systemPrompt,
    } as ExtensionContext;
  }

  commandContext(): ExtensionCommandContext {
    const instance = this;
    const base = this.context();
    const command = {
      getSystemPromptOptions: () => ({}),
      waitForIdle: async () => undefined,
      newSession: async (options?: { withSession?: (ctx: ExtensionCommandContext) => Promise<void> }) => {
        instance.assertLive();
        await instance.harness.replaceSession("new", undefined, options?.withSession);
        return { cancelled: false };
      },
      fork: async (entryId: string, options?: { position?: "before" | "at" }) => {
        instance.assertLive();
        return instance.harness.forkFromEntry(entryId, options);
      },
      navigateTree: async (targetId: string) => {
        instance.assertLive();
        return instance.harness.navigateTreeTo(targetId);
      },
      switchSession: async (path: string, options?: { withSession?: (ctx: ExtensionCommandContext) => Promise<void> }) => {
        instance.assertLive();
        await instance.harness.replaceSession("resume", path, options?.withSession);
        return { cancelled: false };
      },
      reload: async () => undefined,
    };
    return new Proxy(base as any, {
      get(target, prop, receiver) {
        if (prop in command) return (command as any)[prop];
        return Reflect.get(target, prop, receiver);
      },
    }) as ExtensionCommandContext;
  }

  async emit(event: Record<string, unknown>): Promise<any[]> {
    const list = [...(this.handlers.get(String(event.type)) ?? [])];
    const results: any[] = [];
    const ctx = event.type === "tool_call" ? this.context() : this.context();
    for (const handler of list) {
      results.push(await handler(event, ctx));
    }
    return results;
  }
}

export async function httpRequest(
  baseUrl: string,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: Headers; json: any; text: string }> {
  const headers: Record<string, string> = { Connection: "close", ...(options.headers ?? {}) };
  if (options.token) headers.Authorization = `Basic ${Buffer.from(`opencode:${options.token}`).toString("base64")}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body });
  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, json, text };
}

export async function pairHarness(harness: FakePiHarness): Promise<{ token: string; code: string; baseUrl: string }> {
  const created = harness.service.createPairing();
  const info = harness.service.runningInfo();
  if (!info) throw new Error("service not running");
  const baseUrl = info.bindUrl;
  const response = await httpRequest(baseUrl, "GET", `/auth/connect/${created.code}`, { headers: { Accept: "application/json" } });
  if (response.status !== 200) throw new Error(`pair failed: ${response.status} ${response.text}`);
  return { token: response.json.token, code: created.code, baseUrl };
}
