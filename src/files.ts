import { mkdir, open, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { HttpError } from "./util.ts";

export interface FsEntry {
  path: string;
  type: "file" | "directory";
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".cache",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".tox",
  ".idea",
  ".DS_Store",
]);

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

async function realRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch {
    return resolve(root);
  }
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

export async function resolveWithinRoot(
  root: string,
  candidate: string,
  options: { mustExist?: boolean } = {},
): Promise<{ absolute: string; root: string; relative: string }> {
  const rootReal = await realRoot(root);
  const lexical = isAbsolute(candidate) ? resolve(candidate) : resolve(rootReal, candidate);
  let absolute = lexical;
  let exists = true;
  try {
    absolute = await realpath(lexical);
  } catch {
    exists = false;
    if (options.mustExist !== false) {
      throw new HttpError(404, "NotFoundError", "Path not found");
    }
  }
  if (!isInside(rootReal, absolute)) {
    throw new HttpError(403, "ForbiddenError", "Path escapes the project root");
  }
  if (options.mustExist !== false && !exists) {
    throw new HttpError(404, "NotFoundError", "Path not found");
  }
  return { absolute, root: rootReal, relative: toPosix(relative(rootReal, absolute)) };
}

export async function listDirectory(
  root: string,
  pathParam: string | undefined,
  options: { allowOutside?: boolean } = {},
): Promise<FsEntry[]> {
  const rootReal = await realRoot(root);
  const requested = pathParam && pathParam.length > 0 ? pathParam : ".";
  let directory: string;
  if (options.allowOutside) {
    // OpenCode's fs.list resolves `path` from the location directory and lets navigation
    // leave it (absolute paths or `..`); entries stay relative to the location root.
    const lexical = isAbsolute(requested) ? resolve(requested) : resolve(rootReal, requested);
    try {
      directory = await realpath(lexical);
    } catch {
      throw new HttpError(404, "NotFoundError", "Path not found");
    }
  } else {
    directory = (await resolveWithinRoot(root, requested)).absolute;
  }
  const info = await stat(directory);
  if (!info.isDirectory()) throw new HttpError(400, "InvalidRequestError", "Path is not a directory");
  const boundaryRoot = isInside(rootReal, directory) ? rootReal : directory;
  const dirents = await readdir(directory, { withFileTypes: true });
  const entries: FsEntry[] = [];
  for (const dirent of dirents) {
    const absoluteChild = resolve(directory, dirent.name);
    const rel = toPosix(relative(rootReal, absoluteChild)) || ".";
    if (dirent.isDirectory()) {
      entries.push({ path: rel, type: "directory" });
    } else if (dirent.isFile()) {
      entries.push({ path: rel, type: "file" });
    } else if (dirent.isSymbolicLink()) {
      try {
        const resolved = await realpath(absoluteChild);
        if (!isInside(boundaryRoot, resolved)) continue;
        const childInfo = await stat(resolved);
        entries.push({ path: rel, type: childInfo.isDirectory() ? "directory" : "file" });
      } catch {
        // Broken or escaping symlink: hide it.
      }
    }
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
  return entries;
}

export async function findFiles(
  root: string,
  query: string,
  type: "file" | "directory" | undefined,
  limit: number,
): Promise<FsEntry[]> {
  const rootReal = await realRoot(root);
  const needle = query.trim().toLowerCase();
  const max = Math.min(Math.max(Math.trunc(limit), 1), 200);
  const results: FsEntry[] = [];
  const queue: string[] = [rootReal];
  let visited = 0;
  const maxVisited = 25_000;

  while (queue.length > 0 && results.length < max && visited < maxVisited) {
    const current = queue.shift()!;
    let dirents;
    try {
      dirents = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      visited += 1;
      if (visited > maxVisited) break;
      const absoluteChild = resolve(current, dirent.name);
      let kind: "file" | "directory" | undefined;
      if (dirent.isDirectory()) kind = "directory";
      else if (dirent.isFile()) kind = "file";
      else if (dirent.isSymbolicLink()) {
        try {
          const resolved = await realpath(absoluteChild);
          if (!isInside(rootReal, resolved)) continue;
          const info = await stat(resolved);
          kind = info.isDirectory() ? "directory" : "file";
        } catch {
          continue;
        }
      }
      if (!kind) continue;
      if (kind === "directory" && SKIP_DIRS.has(dirent.name)) continue;
      const rel = toPosix(relative(rootReal, absoluteChild));
      if ((!type || type === kind) && (!needle || rel.toLowerCase().includes(needle))) {
        results.push({ path: rel, type: kind });
        if (results.length >= max) break;
      }
      if (kind === "directory") queue.push(absoluteChild);
    }
  }
  return results;
}

const MIME_TYPES: Record<string, string> = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".zip": "application/zip",
};

export function contentTypeForPath(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export interface FileReadResult {
  status: 200 | 206;
  buffer: Buffer;
  contentType: string;
  contentRange?: string;
  totalSize: number;
}

const MAX_READ_BYTES = 16 * 1024 * 1024;

export async function readFileContent(root: string, pathSegments: string[], rangeHeader: string | undefined): Promise<FileReadResult> {
  const joined = pathSegments.join("/");
  const target = await resolveWithinRoot(root, joined);
  const info = await stat(target.absolute);
  if (!info.isFile()) throw new HttpError(400, "InvalidRequestError", "Path is not a file");
  const total = info.size;
  let start = 0;
  let end = Math.min(total - 1, MAX_READ_BYTES - 1);
  let status: 200 | 206 = 200;
  let contentRange: string | undefined;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const rawStart = match[1];
      const rawEnd = match[2];
      if (rawStart === "" && rawEnd !== "") {
        const suffix = Number.parseInt(rawEnd, 10);
        start = Math.max(0, total - suffix);
        end = total - 1;
      } else {
        start = rawStart ? Number.parseInt(rawStart, 10) : 0;
        end = rawEnd ? Math.min(Number.parseInt(rawEnd, 10), total - 1) : total - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        throw new HttpError(416, "RangeNotSatisfiableError", "Requested range not satisfiable");
      }
      end = Math.min(end, start + MAX_READ_BYTES - 1, total - 1);
      status = 206;
      contentRange = `bytes ${start}-${end}/${total}`;
    }
  } else if (total > MAX_READ_BYTES) {
    status = 206;
    contentRange = `bytes ${start}-${end}/${total}`;
  }

  const length = total === 0 ? 0 : Math.max(0, end - start + 1);
  const buffer = Buffer.alloc(length);
  if (length > 0) {
    const handle = await open(target.absolute, "r");
    try {
      await handle.read(buffer, 0, length, start);
    } finally {
      await handle.close();
    }
  }
  return {
    status,
    buffer,
    contentType: contentTypeForPath(target.absolute),
    contentRange,
    totalSize: total,
  };
}

/**
 * Store a client-uploaded attachment under `<tmpDir>/uploads/`. The mobile app builds paths as
 * `<tmp>/uploads/<uuid>/<filename>`; anything outside that directory is rejected, including
 * symlink escapes.
 */
export async function writeUploadFile(tmpDir: string, targetPath: string, data: Buffer): Promise<string> {
  if (!isAbsolute(targetPath)) {
    throw new HttpError(400, "InvalidRequestError", "Upload path must be absolute");
  }
  const uploadsRoot = resolve(tmpDir, "uploads");
  const candidate = resolve(targetPath);
  if (candidate === uploadsRoot || !isInside(uploadsRoot, candidate)) {
    throw new HttpError(403, "ForbiddenError", "Upload path must be inside the uploads directory");
  }
  await mkdir(dirname(candidate), { recursive: true });
  const [rootReal, parentReal] = await Promise.all([realpath(uploadsRoot), realpath(dirname(candidate))]);
  if (parentReal !== rootReal && !isInside(rootReal, parentReal)) {
    throw new HttpError(403, "ForbiddenError", "Upload path escapes the uploads directory");
  }
  try {
    const existingReal = await realpath(candidate);
    if (!isInside(rootReal, existingReal)) {
      throw new HttpError(403, "ForbiddenError", "Upload path escapes the uploads directory");
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    // The file does not exist yet, which is the normal case.
  }
  await writeFile(candidate, data);
  return candidate;
}

/** True when `targetPath` is an existing regular file inside the uploads directory. */
export async function isStoredUpload(tmpDir: string, targetPath: string): Promise<boolean> {
  try {
    if (!isAbsolute(targetPath)) return false;
    const uploadsRoot = resolve(tmpDir, "uploads");
    const candidate = resolve(targetPath);
    if (!isInside(uploadsRoot, candidate)) return false;
    const [rootReal, fileReal] = await Promise.all([realpath(uploadsRoot), realpath(candidate)]);
    if (!isInside(rootReal, fileReal)) return false;
    return (await stat(fileReal)).isFile();
  } catch {
    return false;
  }
}


/** True when `candidate` names the project's own opencode.json config document. */
export function isProjectOpenCodeConfig(cwd: string, candidate: string): boolean {
  const expected = resolve(join(cwd, "opencode.json"));
  const target = isAbsolute(candidate) ? resolve(candidate) : resolve(cwd, candidate);
  return target === expected;
}

/** Atomically write the project's opencode.json (used by mobile's artifact Restore). */
export async function writeProjectOpenCodeConfig(cwd: string, data: Buffer): Promise<string> {
  const target = join(cwd, "opencode.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "InvalidRequestError", "opencode.json must contain valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "InvalidRequestError", "opencode.json must contain a JSON object");
  }
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, data, { mode: 0o600 });
  await rename(temp, target);
  return target;
}
