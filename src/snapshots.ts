import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, resolve, sep } from "node:path";
import { parseUnifiedDiff, type FileDiffInfo } from "./git.ts";
import { HttpError, asNumber, isRecord, randomBase64Url, sha256Hex } from "./util.ts";

export interface TurnSnapshot {
  id: string;
  cwd: string;
  startTree?: string;
  endTree?: string;
  userMessageIds: string[];
  startedAt: number;
  endedAt?: number;
}

interface GitRun {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

const FULL_CONTEXT = 1_000_000;
const MAX_TURNS_PER_SESSION = 100;
const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

function runGitSync(cwd: string, args: string[], env?: NodeJS.ProcessEnv): GitRun {
  const result = spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(env ?? {}) },
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout ?? ""),
    stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr ?? ""),
  };
}

function isInside(parent: string, child: string): boolean {
  const p = resolve(parent);
  const c = resolve(child);
  return c === p || c.startsWith(`${p}${sep}`);
}

export class SnapshotManager {
  private readonly stateDir: string;
  private readonly now: () => number;
  private readonly sessions = new Map<string, TurnSnapshot[]>();
  private readonly activeTurns = new Map<string, string>();
  private readonly repoCache = new Map<string, string | null>();

  constructor(stateDir: string, now: () => number = Date.now) {
    this.stateDir = stateDir;
    this.now = now;
    this.load();
  }

  private file(): string {
    return join(this.stateDir, "snapshots.json");
  }

  private load(): void {
    try {
      if (!existsSync(this.file())) return;
      const raw = JSON.parse(readFileSync(this.file(), "utf8")) as unknown;
      if (!isRecord(raw) || !isRecord(raw.sessions)) return;
      for (const [rawId, list] of Object.entries(raw.sessions)) {
        if (!rawId || !Array.isArray(list)) continue;
        const turns: TurnSnapshot[] = [];
        for (const item of list) {
          if (!isRecord(item)) continue;
          const id = typeof item.id === "string" ? item.id : undefined;
          const cwd = typeof item.cwd === "string" ? item.cwd : undefined;
          if (!id || !cwd) continue;
          const userMessageIds = Array.isArray(item.userMessageIds)
            ? item.userMessageIds.filter((value): value is string => typeof value === "string")
            : [];
          turns.push({
            id,
            cwd,
            ...(typeof item.startTree === "string" ? { startTree: item.startTree } : {}),
            ...(typeof item.endTree === "string" ? { endTree: item.endTree } : {}),
            userMessageIds,
            startedAt: asNumber(item.startedAt) ?? this.now(),
            ...(asNumber(item.endedAt) !== undefined ? { endedAt: asNumber(item.endedAt) } : {}),
          });
        }
        if (turns.length > 0) this.sessions.set(rawId, turns);
      }
    } catch {
      // Snapshot index is best effort; unreadable history simply yields no turn diffs.
    }
  }

  private save(): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const temp = `${this.file()}.${randomBase64Url(6)}.tmp`;
      writeFileSync(
        temp,
        JSON.stringify({ version: 1, sessions: Object.fromEntries(this.sessions) }, null, 2),
        { encoding: "utf8", mode: 0o600 },
      );
      renameSync(temp, this.file());
    } catch {
      // Persistence is best effort.
    }
  }

  private avoidsSnapshots(cwd: string): boolean {
    const normalized = resolve(cwd);
    const root = parse(normalized).root;
    if (normalized === root) return true;
    if (normalized === resolve(homedir())) return true;
    if (isInside(normalized, this.stateDir)) return true;
    return false;
  }

  private shadowRepo(cwd: string): string | undefined {
    const normalized = resolve(cwd);
    if (this.avoidsSnapshots(normalized)) return undefined;
    if (this.repoCache.has(normalized)) return this.repoCache.get(normalized) ?? undefined;
    const git = runGitSync(normalized, ["rev-parse", "--is-inside-work-tree"]);
    if (!git.ok || git.stdout.trim() !== "true") {
      this.repoCache.set(normalized, null);
      return undefined;
    }
    const shadow = join(this.stateDir, "snapshots", sha256Hex(normalized).slice(0, 24));
    if (!existsSync(join(shadow, "HEAD"))) {
      try {
        mkdirSync(shadow, { recursive: true });
        const init = spawnSync("git", ["init", "--bare", shadow], {
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          encoding: "utf8",
          timeout: GIT_TIMEOUT_MS,
        });
        if (init.status !== 0) {
          this.repoCache.set(normalized, null);
          return undefined;
        }
      } catch {
        this.repoCache.set(normalized, null);
        return undefined;
      }
    }
    this.repoCache.set(normalized, shadow);
    return shadow;
  }

  private gitEnv(shadow: string, cwd: string): NodeJS.ProcessEnv {
    return { GIT_DIR: shadow, GIT_WORK_TREE: resolve(cwd) };
  }

  /** Capture the current working tree of `cwd` into the shadow repository. */
  capture(cwd: string): string | undefined {
    const normalized = resolve(cwd);
    const shadow = this.shadowRepo(normalized);
    if (!shadow) return undefined;
    const env = this.gitEnv(shadow, normalized);
    const added = runGitSync(normalized, ["add", "-A"], env);
    if (!added.ok) return undefined;
    const tree = runGitSync(normalized, ["write-tree"], env);
    const value = tree.stdout.trim();
    if (!tree.ok || !/^[0-9a-f]{40,64}$/.test(value)) return undefined;
    return value;
  }

  beginTurn(rawSessionId: string, messageId: string, cwd: string): void {
    const turns = this.sessions.get(rawSessionId) ?? [];
    const activeId = this.activeTurns.get(rawSessionId);
    if (activeId) {
      const active = turns.find((turn) => turn.id === activeId);
      if (active && active.endedAt === undefined) {
        if (!active.userMessageIds.includes(messageId)) active.userMessageIds.push(messageId);
        this.save();
        return;
      }
    }
    const startTree = this.capture(cwd);
    const turn: TurnSnapshot = {
      id: `turn_${randomBase64Url(9)}`,
      cwd: resolve(cwd),
      ...(startTree ? { startTree } : {}),
      userMessageIds: [messageId],
      startedAt: this.now(),
    };
    turns.push(turn);
    if (turns.length > MAX_TURNS_PER_SESSION) turns.splice(0, turns.length - MAX_TURNS_PER_SESSION);
    this.sessions.set(rawSessionId, turns);
    this.activeTurns.set(rawSessionId, turn.id);
    this.save();
  }

  abortTurn(rawSessionId: string, messageId: string): void {
    const activeId = this.activeTurns.get(rawSessionId);
    const turns = this.sessions.get(rawSessionId);
    if (!activeId || !turns) return;
    const active = turns.find((turn) => turn.id === activeId);
    if (!active) {
      this.activeTurns.delete(rawSessionId);
      return;
    }
    active.userMessageIds = active.userMessageIds.filter((id) => id !== messageId);
    if (active.userMessageIds.length === 0) {
      this.sessions.set(
        rawSessionId,
        turns.filter((turn) => turn.id !== active.id),
      );
      this.activeTurns.delete(rawSessionId);
      this.save();
    }
  }

  endTurn(rawSessionId: string, cwd?: string): void {
    const activeId = this.activeTurns.get(rawSessionId);
    if (!activeId) return;
    this.activeTurns.delete(rawSessionId);
    const turns = this.sessions.get(rawSessionId);
    const turn = turns?.find((candidate) => candidate.id === activeId);
    if (!turn) return;
    const endTree = this.capture(cwd ?? turn.cwd);
    if (endTree) turn.endTree = endTree;
    turn.endedAt = this.now();
    this.save();
  }

  removeSession(rawSessionId: string): void {
    this.activeTurns.delete(rawSessionId);
    if (this.sessions.delete(rawSessionId)) this.save();
  }

  resetActive(): void {
    this.activeTurns.clear();
  }

  private diffTrees(cwd: string, fromTree: string, toTree: string, context: number): FileDiffInfo[] {
    if (fromTree === toTree) return [];
    const shadow = this.shadowRepo(cwd);
    if (!shadow) return [];
    const env = this.gitEnv(shadow, cwd);
    const names = runGitSync(cwd, ["diff", "--name-status", "-z", "--no-renames", fromTree, toTree], env);
    if (!names.ok) return [];
    const numbers = runGitSync(cwd, ["diff", "--numstat", "-z", "--no-renames", fromTree, toTree], env);
    const patches = runGitSync(
      cwd,
      [
        "-c",
        "core.quotepath=false",
        "diff",
        "--no-ext-diff",
        "--no-renames",
        "--no-color",
        `--unified=${context}`,
        fromTree,
        toTree,
      ],
      env,
    );
    if (!patches.ok) return [];

    const statuses: { file: string; status: "added" | "deleted" | "modified" }[] = [];
    const statusTokens = names.stdout.split("\0");
    for (let index = 0; index + 1 < statusTokens.length; index += 2) {
      const code = statusTokens[index] ?? "";
      const file = statusTokens[index + 1];
      if (!file) continue;
      statuses.push({
        file,
        status: code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified",
      });
    }

    const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
    for (const entry of numbers.stdout.split("\0")) {
      if (!entry) continue;
      const first = entry.indexOf("\t");
      const second = entry.indexOf("\t", first + 1);
      if (first < 0 || second < 0) continue;
      const additions = entry.slice(0, first);
      const deletions = entry.slice(first + 1, second);
      const file = entry.slice(second + 1);
      const binary = additions === "-" || deletions === "-";
      stats.set(file, {
        binary,
        additions: binary ? 0 : Number.parseInt(additions, 10) || 0,
        deletions: binary ? 0 : Number.parseInt(deletions, 10) || 0,
      });
    }

    const parsed = parseUnifiedDiff(patches.stdout);
    const patchByFile = new Map(parsed.map((entry) => [entry.file, entry.patch]));
    return statuses.map(({ file, status }) => {
      const stat = stats.get(file);
      return {
        file,
        patch: stat?.binary ? "" : (patchByFile.get(file) ?? ""),
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        status,
      };
    });
  }

  diffTurn(
    rawSessionId: string,
    input: { from?: string; to?: string; context?: number; running?: boolean },
  ): FileDiffInfo[] {
    const turns = this.sessions.get(rawSessionId) ?? [];
    if (turns.length === 0) return [];
    const context = input.context ?? FULL_CONTEXT;
    const findTurnIndex = (messageId: string) =>
      turns.findIndex((turn) => turn.userMessageIds.includes(messageId));

    let fromIndex: number;
    if (input.from) {
      fromIndex = findTurnIndex(input.from);
      if (fromIndex < 0) return [];
    } else {
      fromIndex = turns.length - 1;
      for (let index = turns.length - 1; index >= 0; index -= 1) {
        if (turns[index]!.userMessageIds.length > 0) {
          fromIndex = index;
          break;
        }
      }
    }
    let toIndex = fromIndex;
    if (input.to) {
      toIndex = findTurnIndex(input.to);
      if (toIndex < 0) return [];
      if (toIndex < fromIndex) {
        throw new HttpError(400, "InvalidRequestError", `Message ${input.to} precedes ${input.from ?? turns[fromIndex]!.userMessageIds[0]}`);
      }
    }
    const range = turns.slice(fromIndex, toIndex + 1);
    if (range.length === 0) return [];
    const cwd = range[0]!.cwd;
    if (range.some((turn) => resolve(turn.cwd) !== resolve(cwd))) {
      throw new HttpError(400, "InvalidRequestError", "Turn range spans a location change");
    }
    const fromTree = range[0]!.startTree;
    if (!fromTree) return [];
    let toTree = range[range.length - 1]!.endTree;
    if (!toTree) {
      const last = range[range.length - 1]!;
      const active = this.activeTurns.get(rawSessionId) === last.id;
      if (!active || !input.running) return [];
      toTree = this.capture(last.cwd);
      if (!toTree) return [];
    }
    return this.diffTrees(cwd, fromTree, toTree, context);
  }
}
