import { Type } from "typebox";
import { join } from "node:path";
import {
  createBashToolDefinition,
  createLocalBashOperations,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { buildPairingView, PairingOverlayComponent, type PairingPresentation } from "./pairing-view.ts";
import {
  backgroundShellResultText,
  COMMAND_NAME,
  INTERNAL_PREFIX,
  RemoteService,
  toOpenCodeSessionId,
  type RemoteMode,
  type StartOptions,
} from "./service.ts";
import { errorMessage } from "./util.ts";

const REGISTRY_KEY = Symbol.for("pi-opencode-remote.registry.v1");
const STATUS_KEY = "opencode-remote";
// A fresh symbol per module evaluation lets getSharedService notice that Pi reloaded the
// extension code and replace the old service instance (which still runs the old code).
const MODULE_TOKEN = Symbol("pi-opencode-remote.module");

interface Registry {
  service?: RemoteService;
  serviceToken?: symbol;
  instanceCounter: number;
  reloadStates: Map<string, { mode: RemoteMode; port: number }>;
}

function registry(): Registry {
  const globalObject =
    /* SAFETY: REGISTRY_KEY is a module-private symbol; only this module stores and reads Registry under it. */
    globalThis as unknown as Record<symbol, Registry | undefined>;
  let value = globalObject[REGISTRY_KEY];
  if (!value) {
    value = { instanceCounter: 0, reloadStates: new Map() };
    globalObject[REGISTRY_KEY] = value;
  }
  if (!value.reloadStates) value.reloadStates = new Map();
  return value;
}

export function getSharedService(): RemoteService {
  const stateDir = join(getAgentDir(), "opencode-remote");
  const reg = registry();
  // Reuse the running service across Pi session replacements (new/resume/fork/switch),
  // even when the extension module is evaluated again for the new session runtime.
  // Explicit `/reload` clears reg.service in session_shutdown first, so a fresh service
  // with the new code is created there.
  if (!reg.service || reg.service.stateDir !== stateDir) {
    reg.service = new RemoteService({ stateDir });
  }
  reg.serviceToken = MODULE_TOKEN;
  return reg.service;
}

/** Test helper: detach the process-global service so each test gets a fresh instance. */
export async function resetSharedServiceForTests(): Promise<void> {
  const reg = registry();
  const service = reg.service;
  reg.service = undefined;
  reg.serviceToken = undefined;
  reg.instanceCounter = 0;
  reg.reloadStates.clear();
  if (service) await service.stop("reset");
}

interface ParsedStartArgs {
  mode?: RemoteMode;
  port?: number;
  error?: string;
}

function parseStartArgs(tokens: string[]): ParsedStartArgs {
  let local = false;
  let lan = false;
  let remote = false;
  let port: number | undefined;
  for (let index = 0; index < tokens.length; index += 1) {
    const original = tokens[index]!;
    // Old `--lan` / `--remote` spellings remain accepted as aliases.
    const token = original.startsWith("--") ? original.slice(2) : original;
    const lower = token.toLowerCase();
    if (lower === "local") local = true;
    else if (lower === "lan") lan = true;
    else if (lower === "remote") remote = true;
    else if (lower === "port" || lower.startsWith("port=")) {
      const raw = lower === "port" ? tokens[++index] : token.slice("port=".length);
      if (!raw || !/^\d+$/.test(raw)) return { error: "port needs an integer between 0 and 65535 (0 picks a free port)" };
      const value = Number(raw);
      if (!Number.isInteger(value) || value < 0 || value > 65535) {
        return { error: "port needs an integer between 0 and 65535 (0 picks a free port)" };
      }
      port = value;
    } else if (/^\d+$/.test(lower)) {
      const value = Number(lower);
      if (!Number.isInteger(value) || value < 0 || value > 65535) {
        return { error: "port needs an integer between 0 and 65535 (0 picks a free port)" };
      }
      port = value;
    } else {
      return { error: `Unknown option: ${original}` };
    }
  }
  if (local && (lan || remote)) return { error: "local cannot be combined with lan or remote" };
  let mode: RemoteMode = "local";
  // `remote` always includes the LAN/Tailscale listener as well as the OpenTunnel route.
  if (remote) mode = "remote";
  else if (lan) mode = "lan";
  return { mode, port };
}

function usage(): string {
  return [
    "Usage:",
    "  /opencode-remote                      show status (and a fresh pairing QR if running)",
    "  /opencode-remote remote|lan|local     start in the chosen mode",
    "  /opencode-remote stop",
    "  /opencode-remote rotate               sign out all paired clients",
  ].join("\n");
}

function updateStatusLine(ctx: ExtensionContext, service: RemoteService): void {
  try {
    const status = service.status();
    if (!status.running) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    ctx.ui.setStatus(STATUS_KEY, `OC Remote: ${status.mode} · /opencode-remote for QR`);
  } catch {
    // Status updates are best effort.
  }
}

async function presentPairing(
  ctx: ExtensionCommandContext,
  service: RemoteService,
  created: PairingPresentation,
): Promise<void> {
  if (created.urls.length === 0) {
    const status = service.status();
    ctx.ui.notify(
      `OpenCode Remote is listening on ${status.bindUrl} (loopback only). A phone cannot reach a loopback address on another machine; ` +
        "restart with /opencode-remote lan or /opencode-remote remote to generate a phone-reachable QR code.",
      "warning",
    );
    return;
  }
  updateStatusLine(ctx, service);
  const view = buildPairingView(created);
  const summary =
    `OpenCode Remote is ready. Scan the QR with OpenCode Mobile (one-time code expires in 5 minutes). ` +
    `URLs: ${created.urls.join(", ")}`;

  if (ctx.mode === "tui" && ctx.hasUI) {
    try {
      // The chat-area widget is height-limited and truncates a full QR, so show a real modal overlay instead.
      await ctx.ui.custom<void>(
        (_tui, _theme, _kb, done) => new PairingOverlayComponent(view, () => done()),
        {
          overlay: true,
          overlayOptions: { anchor: "center", width: view.width, maxHeight: view.height },
        },
      );
      ctx.ui.notify(`${summary} Run /opencode-remote to show the QR again.`, "info");
      return;
    } catch {
      // Fall through to a notification when custom overlays are unavailable.
    }
  }

  ctx.ui.notify(`${summary}\n\n${view.text}\n\nPayload: ${JSON.stringify(created.payload)}`, "info");
}

async function handleStart(service: RemoteService, tokens: string[], ctx: ExtensionCommandContext): Promise<void> {
  const parsed = parseStartArgs(tokens);
  if (parsed.error || !parsed.mode) {
    ctx.ui.notify(parsed.error ?? usage(), "error");
    return;
  }
  if (service.isRunning()) {
    ctx.ui.notify(`OpenCode Remote is already running.\n${service.statusReport()}`, "warning");
    const created = service.createPairing();
    await presentPairing(ctx, service, created);
    return;
  }

  const gate = await service.checkProviderGate(ctx);
  if (!gate.ok) {
    ctx.ui.notify(
      "Cannot start OpenCode Remote: no OpenCode provider credential is configured in Pi. " +
        "Run /login opencode or /login opencode-go first (or set OPENCODE_API_KEY).",
      "error",
    );
    return;
  }

  const options: StartOptions = { mode: parsed.mode, ...(parsed.port !== undefined ? { port: parsed.port } : {}) };
  if (parsed.mode === "remote") {
    ctx.ui.notify(
      "Remote mode exposes this Pi process through OpenTunnel and also listens on LAN/Tailscale interfaces. Anyone who obtains the " +
        "pairing code can control Pi — send prompts, modify files, and execute tools. Keep the QR code private.",
      "warning",
    );
  } else if (parsed.mode === "lan") {
    ctx.ui.notify(
      "LAN mode listens on all network interfaces. Pairing and HTTP Basic auth protect the API, but anyone on your network " +
        "who obtains a pairing code or token can control this Pi process.",
      "warning",
    );
  }

  try {
    await service.start(options);
  } catch (error) {
    ctx.ui.notify(`OpenCode Remote failed to start: ${errorMessage(error)}`, "error");
    return;
  }

  try {
    const created = service.createPairing();
    await presentPairing(ctx, service, created);
  } catch (error) {
    ctx.ui.notify(`OpenCode Remote started, but pairing failed: ${errorMessage(error)}`, "error");
  }
}

async function handleCommand(
  service: RemoteService,
  _instanceId: number,
  rawArgs: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const args = rawArgs.trim();

  if (args.startsWith(INTERNAL_PREFIX)) {
    const token = args.slice(INTERNAL_PREFIX.length).trim();
    await service.handleInternalCommand(token, ctx);
    return;
  }

  const tokens = args.length > 0 ? args.split(/\s+/) : [];
  if (tokens.length === 0) {
    // Bare command: show status; if running, also offer a fresh pairing QR.
    updateStatusLine(ctx, service);
    ctx.ui.notify(service.statusReport(), "info");
    if (!service.isRunning()) return;
    try {
      await presentPairing(ctx, service, service.createPairing());
    } catch (error) {
      ctx.ui.notify(`Could not create a pairing code: ${errorMessage(error)}`, "error");
    }
    return;
  }
  const subcommand = tokens.shift()!.toLowerCase();

  switch (subcommand) {
    case "status": {
      updateStatusLine(ctx, service);
      ctx.ui.notify(service.statusReport(), "info");
      return;
    }
    case "start": {
      await handleStart(service, tokens, ctx);
      return;
    }
    case "local":
    case "lan":
    case "remote": {
      await handleStart(service, [subcommand, ...tokens], ctx);
      return;
    }
    case "pair": {
      if (!service.isRunning()) {
        ctx.ui.notify("OpenCode Remote is not running. Start it with /opencode-remote.", "warning");
        return;
      }
      try {
        await presentPairing(ctx, service, service.createPairing());
      } catch (error) {
        ctx.ui.notify(`Could not create a pairing code: ${errorMessage(error)}`, "error");
      }
      return;
    }
    case "stop": {
      if (!service.isRunning()) {
        ctx.ui.notify("OpenCode Remote is already stopped.", "info");
        return;
      }
      await service.stop("command");
      updateStatusLine(ctx, service);
      ctx.ui.notify("OpenCode Remote stopped. The listener, SSE clients, and tunnel are closed.", "info");
      return;
    }
    case "rotate": {
      service.rotateTokens();
      updateStatusLine(ctx, service);
      ctx.ui.notify("Rotated the server auth secret and signed out all paired clients. Pair again to reconnect.", "info");
      return;
    }
    case "help":
    case "--help":
    case "-h": {
      ctx.ui.notify(usage(), "info");
      return;
    }
    default: {
      ctx.ui.notify(`Unknown subcommand: ${subcommand}\n${usage()}`, "error");
    }
  }
}

const COMPLETIONS = ["remote", "lan", "local", "stop", "rotate"];

export function createExtension(service: RemoteService): (pi: ExtensionAPI) => void {
  return function extension(pi: ExtensionAPI): void {
    const reg = registry();
    const instanceId = ++reg.instanceCounter;
    service.registerInstance(instanceId, pi);

    pi.registerCommand(COMMAND_NAME, {
      description: "Expose this Pi session to the OpenCode Mobile app over LAN or OpenTunnel",
      getArgumentCompletions(prefix: string) {
        const filtered = COMPLETIONS.filter((item) => item.startsWith(prefix));
        return filtered.length > 0 ? filtered.map((value) => ({ value, label: value })) : null;
      },
      handler: async (args, ctx) => {
        try {
          await handleCommand(service, instanceId, args, ctx);
        } catch (error) {
          try {
            ctx.ui.notify(`OpenCode Remote error: ${errorMessage(error)}`, "error");
          } catch {
            // Never let a notification failure escape the command handler.
          }
        }
      },
    });

    // Override Pi's built-in bash tool so a foreground timeout moves the command to the
    // background instead of killing it, and so the model can explicitly start background
    // commands. Completion is reported back as a <background-result> synthetic message.
    const baseBashTool = createBashToolDefinition(process.cwd());
    pi.registerTool({
      ...baseBashTool,
      name: "bash",
      label: baseBashTool.label ?? "bash",
      description:
        "Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to the last lines/bytes and the full output is saved to a file when truncated. Commands still running after their timeout (default 120 seconds, max 600) move to the background and you will be notified when they finish. Use background: true to start a long-running command in the background and return immediately.",
      parameters: Type.Object({
        command: Type.String({ description: "Shell command to execute" }),
        timeout: Type.Optional(
          Type.Number({
            description:
              "Foreground wait in seconds (default 120, max 600). After that the command moves to the background and you are notified when it finishes. With background: true an explicit timeout stops the command.",
          }),
        ),
        background: Type.Optional(
          Type.Boolean({
            description:
              "Run the command in the background and return immediately (useful for dev servers and long-running builds). You will be notified when it completes.",
          }),
        ),
      }),
      async execute(toolCallId: string, params: any, signal?: AbortSignal, onUpdate?: any, ctx?: any) {
        const command = typeof params?.command === "string" ? params.command : "";
        if (!command) throw new Error("command is required");
        const background = params?.background === true;
        const rawTimeout = params?.timeout;
        if (
          rawTimeout !== undefined &&
          (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout < 0)
        ) {
          throw new Error("Invalid timeout: must be a non-negative number of seconds");
        }
        const requestedMs = rawTimeout !== undefined ? rawTimeout * 1000 : undefined;
        const waitMs = Math.min(requestedMs !== undefined && requestedMs > 0 ? requestedMs : 120_000, 600_000);
        const stopMs = background && requestedMs !== undefined && requestedMs > 0 ? requestedMs : undefined;
        const shell = service.prepareBashShell(toolCallId, command, ctx?.cwd);
        const shellAbort = new AbortController();
        service.registerBashAbort(shell.id, shellAbort);
        const onToolAbort = () => {
          try {
            shellAbort.abort();
          } catch {
            // Already aborted.
          }
        };
        if (signal) {
          if (signal.aborted) shellAbort.abort();
          else signal.addEventListener("abort", onToolAbort, { once: true });
        }
        let foreground = true;
        let promoteResolve: ((reason: "user" | "timeout" | "background") => void) | undefined;
        const promotion = new Promise<"user" | "timeout" | "background">((resolve) => {
          promoteResolve = resolve;
        });
        const promote = (reason: "user" | "timeout" | "background") => {
          if (!promoteResolve) return;
          const resolve = promoteResolve;
          promoteResolve = undefined;
          resolve(reason);
        };
        service.registerBashPromote(shell.id, promote);
        const localOps = createLocalBashOperations();
        const operations = {
          exec: (cmd: string, cwd: string, opts: any) =>
            localOps.exec(cmd, cwd, {
              ...opts,
              signal: shellAbort.signal,
              timeout: undefined,
              onData: (data: Buffer) => {
                try {
                  service.appendBashShellOutput(shell.id, data.toString("utf8"));
                } catch {
                  // Output capture is best effort.
                }
                opts.onData(data);
              },
            }),
        };
        const definition = createBashToolDefinition(ctx?.cwd || process.cwd(), { operations });
        const execution = definition
          .execute(
            toolCallId,
            { command, timeout: undefined },
            shellAbort.signal,
            (partial: any) => {
              if (foreground) onUpdate?.(partial);
            },
            ctx,
          )
          .then(
            (result: any) => ({ ok: true as const, result }),
            (error: unknown) => ({ ok: false as const, error }),
          );
        const detach = () => {
          if (signal) signal.removeEventListener("abort", onToolAbort);
        };
        let stopTimer: NodeJS.Timeout | undefined;
        let stopTimedOut = false;
        const clearStopTimer = () => {
          if (stopTimer) {
            clearTimeout(stopTimer);
            stopTimer = undefined;
          }
        };
        const enterBackground = (reason: "user" | "timeout" | "background") => {
          if (!foreground) return undefined;
          foreground = false;
          detach();
          service.markBashBackground(shell.id);
          const timeoutNotice = reason === "timeout" ? waitMs : undefined;
          void execution.then((settled) => {
            clearStopTimer();
            if (settled.ok) {
              const result = settled.result;
              const details =
                result && typeof result === "object" && result.details && typeof result.details === "object"
                  ? result.details
                  : {};
              const structured =
                result && typeof result === "object" && result.structuredContent && typeof result.structuredContent === "object"
                  ? result.structuredContent
                  : {};
              const exit =
                typeof details.exitCode === "number"
                  ? details.exitCode
                  : typeof details.exit === "number"
                    ? details.exit
                    : typeof structured.exit_code === "number"
                      ? structured.exit_code
                      : undefined;
              service.completeBashShell(shell.id, {
                ...(exit !== undefined ? { exit } : result?.isError ? { exit: 1 } : {}),
              });
            } else {
              service.completeBashShell(shell.id, {
                error: errorMessage(settled.error),
                timedOut: stopTimedOut,
                ...(stopTimedOut && stopMs !== undefined ? { timedOutMs: stopMs } : {}),
              });
            }
          });
          return {
            content: [{ type: "text", text: backgroundShellResultText(shell, timeoutNotice) }],
            details: {
              shellID: shell.id,
              background: true,
              status: "running",
              fullOutputPath: shell.file,
              ...(timeoutNotice !== undefined ? { timeout: timeoutNotice } : {}),
            },
          };
        };
        if (background) {
          if (stopMs !== undefined) {
            stopTimer = setTimeout(() => {
              stopTimedOut = true;
              try {
                shellAbort.abort();
              } catch {
                // Already gone.
              }
            }, stopMs);
            stopTimer.unref?.();
          }
          return enterBackground("background");
        }
        const timer = setTimeout(() => promote("timeout"), waitMs);
        timer.unref?.();
        const winner = await Promise.race([
          execution.then((settled) => ({ kind: "exec" as const, settled })),
          promotion.then((reason) => ({ kind: "promote" as const, reason })),
        ]);
        clearTimeout(timer);
        if (winner.kind === "promote") {
          return enterBackground(winner.reason);
        }
        foreground = false;
        detach();
        service.clearBashControl(shell.id);
        if (!winner.settled.ok) throw winner.settled.error;
        const result = winner.settled.result;
        if (result && typeof result === "object") {
          const structured =
            result.structuredContent && typeof result.structuredContent === "object" ? result.structuredContent : {};
          const exit = typeof structured.exit_code === "number" ? structured.exit_code : undefined;
          const details = result.details && typeof result.details === "object" ? result.details : {};
          if (exit !== undefined && typeof details.exitCode !== "number") {
            return { ...result, details: { ...details, exitCode: exit } };
          }
        }
        return result;
      },
    } as any);

    pi.registerTool({
      name: "artifact_create",
      label: "Publish Artifact",
      description: "Publish a small page (HTML/CSS/JS) as a local artifact the OpenCode Mobile app shows on the session card.",
      promptSnippet: "artifact_create: publish an HTML/CSS/JS page as an artifact for the phone",
      parameters: Type.Object({
        title: Type.String({ description: "Human-readable artifact title" }),
        files: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "UTF-8 file map keyed by relative path, e.g. index.html" })),
        entry: Type.Optional(Type.String({ description: "Entry file relative to the artifact root; defaults to index.html" })),
      }),
      async execute(_toolCallId: string, params: any) {
        const binding = service.requireBinding();
        const created = await service.createArtifact({
          title: params.title,
          files: params.files ?? {},
          ...(params.entry ? { entry: params.entry } : {}),
          sessionID: toOpenCodeSessionId(binding.sessionId),
        });
        const info = created.data as Record<string, unknown>;
        return {
          content: [{ type: "text", text: `Published ${String(info.title)} (${String(info.id)}): ${String(info.url)}` }],
          details: info,
        };
      },
    } as any);

    pi.registerTool({
      name: "artifact_update",
      label: "Update Artifact",
      description: "Replace an existing local artifact's files or title at the same ID and URL.",
      promptSnippet: "artifact_update: replace files or title of an existing artifact",
      parameters: Type.Object({
        id: Type.String({ description: "Artifact ID (art_...)" }),
        title: Type.Optional(Type.String()),
        files: Type.Optional(Type.Record(Type.String(), Type.String())),
        entry: Type.Optional(Type.String()),
      }),
      async execute(_toolCallId: string, params: any) {
        const updated = await service.updateArtifact(params.id, {
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.files !== undefined ? { files: params.files } : {}),
          ...(params.entry !== undefined ? { entry: params.entry } : {}),
        });
        const info = updated.data as Record<string, unknown>;
        return {
          content: [{ type: "text", text: `Updated ${String(info.title)} (${String(info.id)}): ${String(info.url)}` }],
          details: info,
        };
      },
    } as any);

    pi.registerTool({
      name: "artifact_delete",
      label: "Delete Artifact",
      description: "Delete a local artifact and its stored files.",
      parameters: Type.Object({ id: Type.String({ description: "Artifact ID (art_...)" }) }),
      async execute(_toolCallId: string, params: any) {
        await service.deleteArtifact(params.id);
        return { content: [{ type: "text", text: `Deleted ${String(params.id)}` }], details: { id: params.id, deleted: true } };
      },
    } as any);

    pi.on("before_agent_start", async (event, ctx) => {
      let rawId: string | undefined;
      try {
        rawId = ctx.sessionManager.getSessionId();
      } catch {
        rawId = undefined;
      }
      const agentExtra = service.agentModeInstructions(ctx);
      const entries = rawId ? service.instructions.forSession(rawId) : {};
      const keys = Object.keys(entries);
      const adapterExtra = service.extensionInstructions();
      if (keys.length === 0 && !agentExtra && !adapterExtra) return undefined;
      let extra = "";
      if (keys.length > 0) {
        const lines = keys.map((key) => {
          const value = entries[key];
          return typeof value === "string" ? value : JSON.stringify(value);
        });
        extra += `\n\n<session-instructions>\n${lines.join("\n\n")}\n</session-instructions>`;
        if ("artifact-rules" in entries) {
          extra +=
            "\n\nPi artifact tools: use the `artifact_create` tool (title and a files map of relative path to UTF-8 text, e.g. index.html) to publish a page, `artifact_update` (id plus files/title) to update it, and `artifact_delete` (id) to remove it. Do not use tools.opencode.* or execute for artifacts.";
        }
      }
      if (agentExtra) extra += `\n\n<agent-mode>\n${agentExtra}\n</agent-mode>`;
      if (adapterExtra) extra += `\n\n<opencode-remote>\n${adapterExtra}\n</opencode-remote>`;
      if (!extra) return undefined;
      return { systemPrompt: event.systemPrompt + extra };
    });

    const forward = (event: unknown, ctx: Parameters<Parameters<ExtensionAPI["on"]>[1]>[1]): undefined => {
      service.onPiEvent(instanceId, pi, event, ctx as never);
      return undefined;
    };

    let disposeQuestionProviders: (() => void) | undefined = service.attachQuestionProviders(instanceId, pi);
    const disposeQuestionProvidersOnce = () => {
      const dispose = disposeQuestionProviders;
      disposeQuestionProviders = undefined;
      dispose?.();
    };

    pi.on("session_start", async (event, ctx) => {
      if (!disposeQuestionProviders) disposeQuestionProviders = service.attachQuestionProviders(instanceId, pi);
      service.onSessionStart(instanceId, pi, ctx, event as { reason?: string });
      service.ensureGoalCommand(pi);
      const reg = registry();
      const pending = reg.reloadStates.get(service.stateDir);
      if (pending) {
        reg.reloadStates.delete(service.stateDir);
        try {
          await service.start({ mode: pending.mode, port: pending.port });
          updateStatusLine(ctx, service);
          ctx.ui.notify(
            `OpenCode Remote restarted after reload.\n${service.statusReport()}`,
            "info",
          );
        } catch (error) {
          ctx.ui.notify(`OpenCode Remote could not restart after reload: ${errorMessage(error)}`, "error");
        }
      } else if (!service.isRunning()) {
        const saved = service.savedStartOptions();
        if (saved) {
          const gate = await service.checkProviderGate(ctx);
          if (gate.ok) {
            try {
              await service.start(saved);
              updateStatusLine(ctx, service);
              ctx.ui.notify(
                `OpenCode Remote auto-started (${saved.mode}, port ${saved.port}). Run /opencode-remote for a pairing QR.`,
                "info",
              );
            } catch (error) {
              ctx.ui.notify(`OpenCode Remote could not auto-start: ${errorMessage(error)}`, "error");
            }
          }
        }
      }
    });
    pi.on("session_shutdown", async (event) => {
      const reason = (event as { reason?: string } | undefined)?.reason;
      disposeQuestionProvidersOnce();
      if (reason === "reload") {
        // Pi reloads extension code from scratch; the old service instance keeps old routes
        // and classes, so stop it and let the next module evaluation create a fresh service.
        const running = service.runningInfo();
        if (running) {
          registry().reloadStates.set(service.stateDir, { mode: running.mode, port: running.port });
        }
        await service.stop("reload");
        const reg = registry();
        if (reg.service === service) {
          reg.service = undefined;
          reg.serviceToken = undefined;
        }
        return;
      }
      await service.onSessionShutdown(instanceId, event as { reason?: string });
    });
    pi.on("session_before_compact", async (event, ctx) => {
      service.onCompactionStarted(instanceId, ctx, event);
      return undefined;
    });
    pi.on("session_compact", async (event, ctx) => {
      service.onCompactionEnded(instanceId, ctx, event);
      return undefined;
    });
    pi.on("session_compact_failed", async (event, ctx) => {
      service.onCompactionFailed(instanceId, ctx, event);
      return undefined;
    });
    pi.on("session_info_changed", async (event, ctx) => forward(event, ctx));
    pi.on("model_select", async (event, ctx) => forward(event, ctx));
    pi.on("agent_start", async (event, ctx) => forward(event, ctx));
    pi.on("agent_settled", async (event, ctx) => forward(event, ctx));
    pi.on("message_start", async (event, ctx) => forward(event, ctx));
    pi.on("message_update", async (event, ctx) => forward(event, ctx));
    pi.on("message_end", async (event, ctx) => forward(event, ctx));
    pi.on("tool_execution_start", async (event, ctx) => forward(event, ctx));
    pi.on("tool_execution_update", async (event, ctx) => forward(event, ctx));
    pi.on("tool_execution_end", async (event, ctx) => forward(event, ctx));
    pi.on("tool_call", async (event, ctx) => {
      return service.onPiEvent(instanceId, pi, event, ctx);
    });
  };
}

export default function (pi: ExtensionAPI): void {
  // Background subagent runners host child sessions in a detached process; the parent
  // Pi already owns the remote service and discovers children from their session files.
  if (process.env.PI_SUBAGENT_RUNNER_PID === String(process.pid)) return;
  createExtension(getSharedService())(pi);
}
