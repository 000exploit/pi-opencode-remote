import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { HttpError, asString, errorMessage, isRecord, randomBase64Url } from "./util.ts";

export interface WorktreeEntry {
  directory: string;
  strategy?: string;
}

export interface WorktreeCreateInput {
  projectID: string;
  from?: string;
  branch?: string;
  directory?: string;
  name?: string;
}

export interface WorktreeRemoveInput {
  projectID: string;
  directory: string;
  force: boolean;
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runGit(cwd: string, args: string[], timeoutMs = 15_000): Promise<GitResult> {
  return new Promise((resolveResult) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolveResult({
          ok: !error,
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
        });
      },
    );
  });
}

export function projectNotFoundError(projectID: string): HttpError {
  return new HttpError(404, "ProjectNotFoundError", `Project not found: ${projectID}`, { projectID });
}

export function worktreeError(message: string, forceRequired?: boolean): HttpError {
  return new HttpError(400, "WorktreeError", message, {
    message,
    ...(forceRequired ? { forceRequired: true } : {}),
  });
}

function canonicalPath(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch {
    return resolve(directory);
  }
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

function isDirectory(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

async function isGitWorkTree(directory: string): Promise<boolean> {
  const result = await runGit(directory, ["rev-parse", "--is-inside-work-tree"]);
  return result.ok && result.stdout.trim() === "true";
}

async function commonGitDir(directory: string): Promise<string | undefined> {
  const result = await runGit(directory, ["rev-parse", "--git-common-dir"]);
  if (!result.ok) return undefined;
  const raw = result.stdout.trim();
  if (!raw) return undefined;
  return canonicalPath(isAbsolute(raw) ? raw : resolve(directory, raw));
}

function validateWorktreeName(raw: string | undefined): string {
  const requested = raw?.trim();
  if (!requested) return `wt-${randomBase64Url(4).replace(/[^A-Za-z0-9]/g, "").slice(0, 6)}`;
  if (
    requested === "." ||
    requested === ".." ||
    requested.includes("/") ||
    requested.includes("\\") ||
    requested.includes("\0") ||
    /[\r\n]/.test(requested)
  ) {
    throw worktreeError(`Invalid worktree directory: ${requested}`);
  }
  return requested;
}

async function runSetupCommand(
  command: string,
  cwd: string,
  sourceDirectory: string,
): Promise<void> {
  await new Promise<void>((resolveResult, rejectResult) => {
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env: {
        ...process.env,
        OPENCODE_WORKTREE_BASE: sourceDirectory,
        OPENCODE_WORKTREE_PATH: cwd,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: Buffer | string) => {
      if (output.length >= 64 * 1024) return;
      output = (output + chunk.toString()).slice(0, 64 * 1024);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore.
      }
      rejectResult(new Error("Worktree setup command timed out"));
    }, 300_000);
    timer.unref?.();
    child.once("error", (error) => {
      clearTimeout(timer);
      rejectResult(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolveResult();
        return;
      }
      const detail = output.trim();
      const status = code !== null ? `exit ${code}` : signal ? `signal ${signal}` : "unknown status";
      rejectResult(new Error(`Worktree setup command failed (${status})${detail ? `: ${detail}` : ""}`));
    });
  });
}

function serializeEntries(entries: WorktreeEntry[]): string {
  return JSON.stringify(
    entries.map((entry) => ({
      directory: entry.directory,
      ...(entry.strategy ? { strategy: entry.strategy } : {}),
    })),
  );
}

export class WorktreeManager {
  private readonly stateDir: string;
  private readonly now: () => number;
  private readonly changed: (projectID: string) => void;
  private readonly projects = new Map<string, WorktreeEntry[]>();

  constructor(stateDir: string, now: () => number = Date.now, changed: (projectID: string) => void = () => undefined) {
    this.stateDir = stateDir;
    this.now = now;
    this.changed = changed;
    this.load();
  }

  private file(): string {
    return join(this.stateDir, "worktrees.json");
  }

  private load(): void {
    try {
      if (!existsSync(this.file())) return;
      const raw = JSON.parse(readFileSync(this.file(), "utf8")) as unknown;
      if (!isRecord(raw) || !isRecord(raw.projects)) return;
      for (const [projectID, list] of Object.entries(raw.projects)) {
        if (!projectID || !Array.isArray(list)) continue;
        const entries: WorktreeEntry[] = [];
        const seen = new Set<string>();
        for (const item of list) {
          if (!isRecord(item)) continue;
          const directory = asString(item.directory);
          if (!directory) continue;
          const normalized = resolve(directory);
          if (seen.has(normalized)) continue;
          seen.add(normalized);
          const strategy = asString(item.strategy);
          entries.push({ directory: normalized, ...(strategy ? { strategy } : {}) });
        }
        if (entries.length > 0) this.projects.set(projectID, entries);
      }
    } catch {
      // Unreadable inventory starts empty and can be refreshed.
    }
  }

  private save(): void {
    try {
      mkdirSync(this.stateDir, { recursive: true });
      const temp = `${this.file()}.${randomBase64Url(6)}.tmp`;
      const projects: Record<string, WorktreeEntry[]> = {};
      for (const [projectID, entries] of this.projects) projects[projectID] = entries;
      writeFileSync(temp, JSON.stringify({ version: 1, projects }, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(temp, this.file());
    } catch {
      // Persistence is best effort.
    }
  }

  registerProject(projectID: string, canonicalDirectory: string): void {
    const canonical = resolve(canonicalDirectory);
    const existing = this.projects.get(projectID) ?? [];
    const rootIndex = existing.findIndex((entry) => !entry.strategy);
    let next: WorktreeEntry[];
    if (rootIndex >= 0) {
      if (samePath(existing[rootIndex]!.directory, canonical) && existing.length > 0) return;
      next = existing.map((entry, index) =>
        index === rootIndex ? { directory: canonical } : entry,
      );
    } else {
      next = [{ directory: canonical }, ...existing];
    }
    this.projects.set(projectID, next);
    this.save();
  }

  isKnownProject(projectID: string): boolean {
    return this.projects.has(projectID);
  }

  entries(projectID: string): WorktreeEntry[] {
    return (this.projects.get(projectID) ?? []).map((entry) => ({
      directory: entry.directory,
      ...(entry.strategy ? { strategy: entry.strategy } : {}),
    }));
  }

  directories(projectID: string): string[] {
    return (this.projects.get(projectID) ?? []).map((entry) => entry.directory);
  }

  allDirectories(): string[] {
    const out: string[] = [];
    for (const entries of this.projects.values()) {
      for (const entry of entries) out.push(entry.directory);
    }
    return out;
  }

  registeredDirectories(): { projectID: string; directory: string }[] {
    const out: { projectID: string; directory: string }[] = [];
    for (const [projectID, entries] of this.projects) {
      for (const entry of entries) out.push({ projectID, directory: entry.directory });
    }
    return out;
  }

  list(projectID: string, canonicalDirectory: string): WorktreeEntry[] {
    this.registerProject(projectID, canonicalDirectory);
    return this.entries(projectID);
  }

  private async destinationFor(
    projectID: string,
    name: string,
    requestedDirectory: string | undefined,
  ): Promise<string> {
    const parent = requestedDirectory
      ? resolve(requestedDirectory)
      : join(this.stateDir, "worktrees", projectID.slice(0, 6));
    if (existsSync(parent)) {
      if (!isDirectory(parent)) throw worktreeError(`Worktree directory unavailable: ${parent}`);
    } else {
      try {
        mkdirSync(parent, { recursive: true });
      } catch (error) {
        throw worktreeError(`Worktree directory unavailable: ${parent}: ${errorMessage(error)}`);
      }
    }
    let destination = join(parent, name);
    let suffix = 1;
    while (existsSync(destination)) {
      suffix += 1;
      if (suffix > 10) throw worktreeError(`Worktree destination already exists: ${destination}`);
      destination = join(parent, `${name}-${suffix}`);
    }
    return destination;
  }

  async create(
    input: WorktreeCreateInput,
    canonicalDirectory: string,
    setupCommand?: string,
  ): Promise<{ directory: string }> {
    const canonical = resolve(canonicalDirectory);
    if (!isDirectory(canonical)) throw worktreeError(`Worktree directory unavailable: ${canonical}`);
    const source = input.from ? resolve(canonical, input.from) : canonical;
    if (!isDirectory(source)) {
      throw worktreeError(
        `Cannot create a worktree from ${source}: it is not a checkout of this project that supports worktrees, such as a git repository`,
      );
    }
    const canonicalCommon = await commonGitDir(canonical);
    const sourceCommon = await commonGitDir(source);
    if (
      !canonicalCommon ||
      !sourceCommon ||
      !(await isGitWorkTree(canonical)) ||
      !(await isGitWorkTree(source)) ||
      canonicalCommon !== sourceCommon
    ) {
      throw worktreeError(
        `Cannot create a worktree from ${source}: it is not a checkout of this project that supports worktrees, such as a git repository`,
      );
    }
    const name = validateWorktreeName(input.name);
    const destination = await this.destinationFor(input.projectID, name, input.directory);
    let ref = "HEAD";
    const requestedRef = input.branch?.trim();
    if (requestedRef) {
      if (requestedRef.startsWith("-") || /[\0\r\n]/.test(requestedRef)) {
        throw worktreeError(`Invalid worktree base ref: ${requestedRef}`);
      }
      const verified = await runGit(source, ["rev-parse", "--verify", "--quiet", `${requestedRef}^{commit}`]);
      if (!verified.ok) {
        throw worktreeError(`Invalid worktree base ref: ${requestedRef}`);
      }
      ref = requestedRef;
    } else {
      const head = await runGit(source, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
      if (!head.ok) {
        throw worktreeError(`Cannot create a worktree from ${source}: the repository has no commits`);
      }
    }
    const added = await runGit(source, ["worktree", "add", "--detach", destination, ref]);
    if (!added.ok) {
      if (existsSync(destination)) {
        try {
          rmSync(destination, { recursive: true, force: true });
        } catch {
          // Best effort cleanup.
        }
      }
      await runGit(canonical, ["worktree", "prune"]);
      const message = added.stderr.trim() || added.stdout.trim() || "git worktree add failed";
      throw worktreeError(message);
    }
    const directory = canonicalPath(destination);
    const command = setupCommand?.trim();
    if (command) {
      try {
        await runSetupCommand(command, directory, source);
      } catch (error) {
        await runGit(source, ["worktree", "remove", "--force", destination]);
        if (existsSync(destination)) {
          try {
            rmSync(destination, { recursive: true, force: true });
          } catch {
            // Best effort cleanup.
          }
        }
        await runGit(canonical, ["worktree", "prune"]);
        throw worktreeError(`Worktree setup failed: ${errorMessage(error)}`);
      }
    }
    const current = this.projects.get(input.projectID) ?? [{ directory: canonical }];
    if (!current.some((entry) => !entry.strategy)) current.unshift({ directory: canonical });
    if (!current.some((entry) => samePath(entry.directory, directory))) {
      current.push({ directory, strategy: "git" });
      this.projects.set(input.projectID, current);
      this.save();
      this.changed(input.projectID);
    }
    return { directory };
  }

  async refresh(projectID: string, canonicalDirectory: string): Promise<void> {
    const canonical = resolve(canonicalDirectory);
    if (!isDirectory(canonical)) {
      throw worktreeError(`Worktree directory unavailable: ${canonical}`);
    }
    if (!(await isGitWorkTree(canonical))) {
      throw worktreeError(
        `Cannot refresh worktrees for ${canonical}: it is not a checkout that supports worktrees`,
      );
    }
    const listed = await runGit(canonical, ["worktree", "list", "--porcelain"]);
    if (!listed.ok) {
      throw worktreeError(listed.stderr.trim() || listed.stdout.trim() || "git worktree list failed");
    }
    const discovered: WorktreeEntry[] = [];
    const seen = new Set<string>();
    const blocks = listed.stdout.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      let directory: string | undefined;
      let bare = false;
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) directory = line.slice("worktree ".length).trim();
        else if (line.trim() === "bare") bare = true;
      }
      if (!directory || bare) continue;
      const resolved = canonicalPath(directory);
      if (!isDirectory(resolved) || seen.has(resolved)) continue;
      seen.add(resolved);
      if (resolved === canonical) {
        discovered.unshift({ directory: resolved });
      } else {
        discovered.push({ directory: resolved, strategy: "git" });
      }
    }
    if (!seen.has(canonical)) discovered.unshift({ directory: canonical });
    const previous = serializeEntries(this.entries(projectID));
    const next = serializeEntries(discovered);
    this.projects.set(projectID, discovered);
    if (previous !== next) {
      this.save();
      this.changed(projectID);
    } else {
      this.save();
    }
  }

  async remove(input: WorktreeRemoveInput, canonicalDirectory: string): Promise<void> {
    const canonical = resolve(canonicalDirectory);
    const directory = resolve(input.directory);
    const entries = this.projects.get(input.projectID) ?? [];
    const entry = entries.find((candidate) => samePath(candidate.directory, directory));
    if (!entry?.strategy || samePath(directory, canonical)) {
      throw worktreeError(`Invalid worktree directory: ${directory}`);
    }
    const repositoryMissing = !isDirectory(canonical);
    if (repositoryMissing) {
      if (!input.force) {
        throw worktreeError(`Cannot check ${directory} for changes because its repository is missing`, true);
      }
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        throw worktreeError(`Could not remove worktree: ${errorMessage(error)}`);
      }
    } else {
      if (isDirectory(directory)) {
        const status = await runGit(directory, ["status", "--porcelain"]);
        if (status.ok && status.stdout.trim() && !input.force) {
          throw worktreeError("Worktree has uncommitted changes", true);
        }
      }
      const args = ["worktree", "remove"];
      if (input.force) args.push("--force");
      args.push(directory);
      const removed = await runGit(canonical, args);
      if (!removed.ok) {
        if (input.force) {
          try {
            rmSync(directory, { recursive: true, force: true });
          } catch (error) {
            throw worktreeError(`Could not remove worktree: ${errorMessage(error)}`);
          }
          await runGit(canonical, ["worktree", "prune"]);
        } else {
          const message = removed.stderr.trim() || removed.stdout.trim() || "git worktree remove failed";
          const forceRequired = /modified or untracked|contains modified/i.test(message);
          throw worktreeError(message, forceRequired);
        }
      }
    }
    const next = entries.filter((candidate) => !samePath(candidate.directory, directory));
    if (!next.some((candidate) => !candidate.strategy)) next.unshift({ directory: canonical });
    this.projects.set(input.projectID, next);
    this.save();
    this.changed(input.projectID);
  }
}
