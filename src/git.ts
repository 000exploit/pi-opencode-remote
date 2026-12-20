import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

const GIT_MAX_BUFFER = 16 * 1024 * 1024;

function runGit(cwd: string, args: string[], timeoutMs = 5000): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: GIT_MAX_BUFFER, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
        });
      },
    );
  });
}

export async function isGitRepository(cwd: string): Promise<boolean> {
  const result = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return result.ok && result.stdout.trim() === "true";
}

async function defaultBranch(cwd: string): Promise<string | undefined> {
  const remoteHead = await runGit(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (remoteHead.ok) {
    const value = remoteHead.stdout.trim().replace(/^origin\//, "");
    if (value) return value;
  }
  const branches = await runGit(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
  if (branches.ok) {
    const names = branches.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
    if (names.includes("main")) return "main";
    if (names.includes("master")) return "master";
    if (names.length === 1) return names[0];
  }
  return undefined;
}

export interface VcsInfoResult {
  provider?: string;
  branch: { current?: string; default?: string };
}

export async function getVcsInfo(cwd: string): Promise<VcsInfoResult> {
  if (!(await isGitRepository(cwd))) return { branch: {} };
  const current = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const currentName = current.ok ? current.stdout.trim() : "";
  const def = await defaultBranch(cwd);
  return {
    provider: "git",
    branch: {
      ...(currentName && currentName !== "HEAD" ? { current: currentName } : {}),
      ...(def ? { default: def } : {}),
    },
  };
}

export interface VcsFileStatus {
  file: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

function statusFromPorcelain(code: string): "added" | "deleted" | "modified" {
  if (code === "??" || code.includes("A")) return "added";
  if (code.includes("D")) return "deleted";
  return "modified";
}

function parseNumstat(stdout: string): Map<string, { additions: number; deletions: number }> {
  const map = new Map<string, { additions: number; deletions: number }>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const additions = parts[0] === "-" ? 0 : Number.parseInt(parts[0]!, 10) || 0;
    const deletions = parts[1] === "-" ? 0 : Number.parseInt(parts[1]!, 10) || 0;
    // Renames may look like `old => new` or `dir/{a => b}`; keep the path part after the last tab.
    const file = parts.slice(2).join("\t");
    map.set(file, { additions, deletions });
  }
  return map;
}

async function countFileLines(path: string): Promise<number> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return 0;
    const buffer = await readFile(path);
    if (buffer.includes(0)) return 0;
    const text = buffer.toString("utf8");
    if (!text) return 0;
    return text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
  } catch {
    return 0;
  }
}

export async function getVcsStatus(cwd: string): Promise<VcsFileStatus[]> {
  if (!(await isGitRepository(cwd))) return [];
  const status = await runGit(cwd, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (!status.ok) return [];
  const numstat = await runGit(cwd, ["diff", "--numstat", "HEAD"]);
  const stats = numstat.ok ? parseNumstat(numstat.stdout) : new Map<string, { additions: number; deletions: number }>();

  const tokens = status.stdout.split("\0");
  const entries: VcsFileStatus[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.length < 4) continue;
    const code = token.slice(0, 2);
    const file = token.slice(3);
    if (code.includes("R") || code.includes("C")) {
      // Rename/copy: the next NUL-separated token is the original path.
      i += 1;
    }
    const kind = statusFromPorcelain(code);
    let additions = stats.get(file)?.additions ?? 0;
    let deletions = stats.get(file)?.deletions ?? 0;
    if (code === "??") {
      additions = await countFileLines(join(cwd, file));
      deletions = 0;
    }
    entries.push({ file, additions, deletions, status: kind });
  }
  return entries;
}

export interface FileDiffInfo {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "deleted" | "modified";
}

export function parseUnifiedDiff(diff: string): FileDiffInfo[] {
  const files: FileDiffInfo[] = [];
  if (!diff) return files;
  const lines = diff.split("\n");
  let current: { file: string; patchLines: string[]; additions: number; deletions: number; oldNull: boolean; newNull: boolean } | null = null;

  const flush = () => {
    if (!current) return;
    const status: FileDiffInfo["status"] = current.oldNull ? "added" : current.newNull ? "deleted" : "modified";
    files.push({
      file: current.file,
      patch: current.patchLines.join("\n"),
      additions: current.additions,
      deletions: current.deletions,
      status,
    });
    current = null;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      current = {
        file: match ? match[2]! : "",
        patchLines: [line],
        additions: 0,
        deletions: 0,
        oldNull: false,
        newNull: false,
      };
      continue;
    }
    if (!current) continue;
    current.patchLines.push(line);
    if (line.startsWith("--- ")) {
      if (line.trim() === "--- /dev/null") current.oldNull = true;
      else if (!current.file) current.file = line.slice(4).replace(/^a\//, "").split("\t")[0]!;
    } else if (line.startsWith("+++ ")) {
      if (line.trim() === "+++ /dev/null") current.newNull = true;
      else current.file = line.slice(4).replace(/^b\//, "").split("\t")[0]!;
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      current.additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      current.deletions += 1;
    }
  }
  flush();
  return files;
}

async function untrackedDiffs(cwd: string, limit = 50): Promise<FileDiffInfo[]> {
  const result = await runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!result.ok) return [];
  const files = result.stdout.split("\0").filter(Boolean).slice(0, limit);
  const diffs: FileDiffInfo[] = [];
  for (const file of files) {
    try {
      const full = join(cwd, file);
      const info = await stat(full);
      if (!info.isFile() || info.size > 512 * 1024) continue;
      const buffer = await readFile(full);
      if (buffer.includes(0)) continue;
      const text = buffer.toString("utf8");
      const lines = text.split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
      const patchLines = [
        `diff --git a/${file} b/${file}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${file}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`),
      ];
      diffs.push({ file, patch: patchLines.join("\n"), additions: lines.length, deletions: 0, status: "added" });
    } catch {
      // Skip unreadable files.
    }
  }
  return diffs;
}

export type VcsDiffMode = "working" | "branch" | "committed";

export async function getVcsDiff(
  cwd: string,
  mode: VcsDiffMode,
  options: { base?: string; context?: number; untracked?: "files" | "folders" } = {},
): Promise<FileDiffInfo[]> {
  if (!(await isGitRepository(cwd))) return [];
  const context = Math.min(Math.max(Math.trunc(options.context ?? 12), 0), 100);
  const unified = `--unified=${context}`;
  const base = options.base?.trim() || (await defaultBranch(cwd)) || "HEAD";

  let diffArgs: string[] | undefined;
  if (mode === "working") {
    diffArgs = ["diff", "--no-color", unified, "HEAD"];
  } else if (mode === "committed") {
    diffArgs = ["diff", "--no-color", unified, `${base}...HEAD`];
  } else {
    const mergeBase = await runGit(cwd, ["merge-base", base, "HEAD"]);
    const ref = mergeBase.ok ? mergeBase.stdout.trim() : base;
    diffArgs = ["diff", "--no-color", unified, ref];
  }

  let result = await runGit(cwd, diffArgs, 8000);
  if (!result.ok && mode === "working") {
    // Repository without commits: show staged content against the empty tree.
    result = await runGit(cwd, ["diff", "--no-color", unified, "--cached"], 8000);
  }
  if (!result.ok) return [];

  const parsed = parseUnifiedDiff(result.stdout);
  if (mode === "working" && options.untracked !== "folders") {
    const existing = new Set(parsed.map((entry) => entry.file));
    const untracked = await untrackedDiffs(cwd);
    for (const entry of untracked) {
      if (!existing.has(entry.file)) parsed.push(entry);
    }
  }
  return parsed;
}

export async function listVcsBranches(cwd: string, search?: string): Promise<string[]> {
  if (!(await isGitRepository(cwd))) return [];
  const result = await runGit(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]);
  if (!result.ok) return [];
  const names = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((name) => name && !name.endsWith("/HEAD"));
  const needle = search?.trim().toLowerCase();
  const filtered = needle ? names.filter((name) => name.toLowerCase().includes(needle)) : names;
  return [...new Set(filtered)];
}
