import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { asString, isRecord } from "./util.ts";

export interface SessionFileHeader {
  type: "session";
  id: string;
  cwd?: string;
  parentSession?: string;
  timestamp?: string;
  [key: string]: unknown;
}

export interface SubagentLink {
  path?: string;
  sessionID?: string;
  rawId?: string;
  agent?: string;
  description?: string;
  background?: boolean;
  running?: boolean;
}

export function isSubagentToolName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "subagent" || lower === "task";
}

export function normalizeSubagentToolInput(toolName: string, input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {};
  if (!isSubagentToolName(toolName)) return input;
  const normalized: Record<string, unknown> = { ...input };
  const agent = asString(normalized.agent) ?? asString(normalized.subagent_type);
  if (agent && !asString(normalized.agent)) normalized.agent = agent;
  const existingDescription = asString(normalized.description)?.trim();
  const label = asString(normalized.label)?.trim();
  const task = asString(normalized.task)?.trim();
  const prompt = asString(normalized.prompt)?.trim();
  if (!existingDescription) {
    const description = label || previewText(task || prompt || "");
    if (description) normalized.description = description;
  }
  if (!prompt && task) normalized.prompt = task;
  return normalized;
}

function previewText(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= 60) return collapsed;
  return `${collapsed.slice(0, 59).trimEnd()}…`;
}

function openCodeSessionId(rawId: string): string {
  return rawId.startsWith("ses_") ? rawId : `ses_${rawId}`;
}

export function readSessionHeader(filePath: string): SessionFileHeader | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(64 * 1024);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes <= 0) return undefined;
    const firstLine = buffer.subarray(0, bytes).toString("utf8").split("\n", 1)[0];
    if (!firstLine) return undefined;
    const parsed = JSON.parse(firstLine) as unknown;
    if (!isRecord(parsed) || parsed.type !== "session" || typeof parsed.id !== "string" || !parsed.id) return undefined;
    return parsed as SessionFileHeader;
  } catch {
    return undefined;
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

export function sessionIdForFile(filePath: string): string | undefined {
  const header = readSessionHeader(filePath);
  return header?.id;
}

export function subagentSessionRoot(parentSessionFile: string): string {
  return join(dirname(parentSessionFile), basename(parentSessionFile, ".jsonl"));
}

export function isSubagentSessionPath(childPath: string, parentSessionFile: string | undefined): boolean {
  if (!parentSessionFile) return false;
  const root = resolve(subagentSessionRoot(parentSessionFile));
  const child = resolve(childPath);
  return child.startsWith(`${root}${sep}`);
}

export function scanSubagentSessions(
  parentSessionFile: string,
  limit = 1000,
): { path: string; header: SessionFileHeader }[] {
  const root = subagentSessionRoot(parentSessionFile);
  if (!existsSync(root)) return [];
  const parentResolved = resolve(parentSessionFile);
  const results: { path: string; header: SessionFileHeader }[] = [];
  const seenIds = new Set<string>();
  const queue: { directory: string; depth: number }[] = [{ directory: root, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < limit) {
    const current = queue.shift()!;
    if (current.depth > 6) continue;
    let entries;
    try {
      entries = readdirSync(current.directory, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      visited += 1;
      if (visited > limit) break;
      const path = join(current.directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "subagent-artifacts" || entry.name === "node_modules") continue;
        queue.push({ directory: path, depth: current.depth + 1 });
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const header = readSessionHeader(path);
      if (!header?.parentSession) continue;
      if (resolve(header.parentSession) !== parentResolved) continue;
      if (seenIds.has(header.id)) continue;
      seenIds.add(header.id);
      results.push({ path, header });
    }
  }
  return results.sort((a, b) => {
    const ta = Date.parse(a.header.timestamp ?? "") || 0;
    const tb = Date.parse(b.header.timestamp ?? "") || 0;
    return ta - tb || a.path.localeCompare(b.path);
  });
}

interface ChildRef {
  path?: string;
  sessionID?: string;
  rawId?: string;
  agent?: string;
  background?: boolean;
  running?: boolean;
}

function fromFileCandidate(
  file: string,
  cwd: string | undefined,
  agent: string | undefined,
  background: boolean,
): ChildRef | undefined {
  const trimmed = file.trim();
  if (!trimmed || !trimmed.toLowerCase().endsWith(".jsonl")) return undefined;
  const path = resolve(cwd ?? process.cwd(), trimmed);
  const rawId = sessionIdForFile(path);
  return {
    path,
    ...(rawId ? { rawId, sessionID: openCodeSessionId(rawId) } : {}),
    ...(agent ? { agent } : {}),
    ...(background ? { background: true } : {}),
  };
}

function readJsonFile(file: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function asyncStatusRefs(asyncDir: string, cwd: string | undefined): ChildRef[] {
  const directory = resolve(cwd ?? process.cwd(), asyncDir);
  const status = readJsonFile(join(directory, "status.json"));
  if (!status) return [];
  const refs: ChildRef[] = [];
  const state = asString(status.state)?.toLowerCase();
  const running = state === "running" || state === "queued";
  const collect = (value: unknown, agentHint?: string) => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item, agentHint);
      return;
    }
    if (!isRecord(value)) return;
    const agent = asString(value.agent) ?? agentHint;
    const file = asString(value.sessionFile) ?? asString(value.sessionPath);
    if (file) {
      const ref = fromFileCandidate(file, cwd, agent, true);
      if (ref) {
        if (running) ref.running = running;
        refs.push(ref);
      }
    }
    if (Array.isArray(value.steps)) collect(value.steps, agent);
    if (Array.isArray(value.results)) collect(value.results, agent);
    if (Array.isArray(value.children)) collect(value.children, agent);
  };
  collect(status);
  for (const ref of refs) ref.background = true;
  return refs;
}

function detailRefs(details: Record<string, unknown>, cwd: string | undefined): ChildRef[] {
  const refs: ChildRef[] = [];
  const seen = new Set<string>();
  const backgroundHint =
    typeof details.asyncId === "string" ||
    typeof details.asyncDir === "string" ||
    details.background === true;
  const push = (ref: ChildRef | undefined) => {
    if (!ref) return;
    const key = ref.path ? `p:${ref.path}` : ref.sessionID ? `s:${ref.sessionID}` : "";
    if (!key || seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  const visit = (value: unknown, depth: number, agentHint?: string, background = backgroundHint) => {
    if (depth > 5 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 200)) visit(item, depth + 1, agentHint, background);
      return;
    }
    if (!isRecord(value)) return;
    const agent = asString(value.agent) ?? asString(value.subagent) ?? agentHint;
    const file = asString(value.sessionFile) ?? asString(value.sessionPath);
    if (file) {
      const ref = fromFileCandidate(
        file,
        cwd,
        agent,
        background || value.async === true || value.background === true,
      );
      if (ref) push(ref);
    }
    for (const key of ["results", "progress", "steps", "children", "workflowChildren", "runs", "agents"]) {
      if (value[key] !== undefined) visit(value[key], depth + 1, agent, background);
    }
  };
  visit(details, 0);
  const asyncDir = asString(details.asyncDir);
  if (asyncDir) {
    for (const ref of asyncStatusRefs(asyncDir, cwd)) push(ref);
  }
  return refs;
}

export function extractSubagentChildRefs(details: unknown, cwd?: string): ChildRef[] {
  if (!isRecord(details)) return [];
  return detailRefs(details, cwd);
}

export function subagentToolMetadata(
  toolName: string,
  input: unknown,
  details: unknown,
  cwd?: string,
): Record<string, unknown> | undefined {
  if (!isSubagentToolName(toolName)) return undefined;
  const normalized = normalizeSubagentToolInput(toolName, input);
  const refs = isRecord(details) ? extractSubagentChildRefs(details, cwd) : [];
  const selected = refs.find((ref) => ref.path || ref.sessionID) ?? refs[0];
  const agent = asString(normalized.agent) ?? asString(normalized.subagent_type) ?? selected?.agent;
  const asyncFlag =
    normalized.async === true ||
    (isRecord(details) &&
      (typeof details.asyncId === "string" ||
        typeof details.asyncDir === "string" ||
        details.background === true)) ||
    refs.some((ref) => ref.background);
  const meta: Record<string, unknown> = {};
  if (selected?.sessionID) meta.sessionID = selected.sessionID;
  else if (selected?.rawId) meta.sessionID = openCodeSessionId(selected.rawId);
  if (agent) meta.agent = agent;
  if (asyncFlag) meta.background = true;
  return Object.keys(meta).length > 0 ? meta : undefined;
}

export function collectSubagentLinks(entries: readonly unknown[], cwd?: string): SubagentLink[] {
  const links: SubagentLink[] = [];
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>();
  const addLink = (ref: ChildRef, input: Record<string, unknown>) => {
    const agent = ref.agent ?? asString(input.agent) ?? asString(input.subagent_type);
    const description =
      asString(input.description)?.trim() ||
      asString(input.label)?.trim() ||
      previewText(asString(input.task) ?? asString(input.prompt) ?? "");
    const background = ref.background === true || input.async === true;
    links.push({
      ...(ref.path ? { path: ref.path } : {}),
      ...(ref.sessionID ? { sessionID: ref.sessionID } : {}),
      ...(ref.rawId ? { rawId: ref.rawId } : {}),
      ...(agent ? { agent } : {}),
      ...(description ? { description } : {}),
      ...(background ? { background: true } : {}),
      ...(ref.running ? { running: true } : {}),
    });
  };
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    if (entry.type === "message" && isRecord(entry.message)) {
      const message = entry.message;
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (!isRecord(block) || block.type !== "toolCall" || typeof block.id !== "string") continue;
          const name = asString(block.name) ?? "tool";
          if (!isSubagentToolName(name)) continue;
          const normalized = normalizeSubagentToolInput(name, block.arguments);
          calls.set(block.id, { name, input: isRecord(normalized) ? normalized : {} });
        }
      } else if (message.role === "toolResult") {
        const toolCallId = asString(message.toolCallId);
        const name = asString(message.toolName) ?? (toolCallId ? calls.get(toolCallId)?.name : undefined);
        if (!name || !isSubagentToolName(name)) continue;
        const call = toolCallId ? calls.get(toolCallId) : undefined;
        const normalized = normalizeSubagentToolInput(name, call?.input ?? {});
        const refs = extractSubagentChildRefs(message.details, cwd);
        for (const ref of refs) addLink(ref, normalized);
      }
      continue;
    }
    if (entry.type === "custom" || entry.type === "custom_message") {
      const customType = asString(entry.customType) ?? "";
      if (!/subagent/i.test(customType)) continue;
      const source = isRecord(entry.data) ? entry.data : isRecord(entry.details) ? entry.details : undefined;
      if (!source) continue;
      const input = isRecord(source.input) ? source.input : {};
      const refs = extractSubagentChildRefs(source, cwd);
      for (const ref of refs) addLink(ref, input);
      if (Array.isArray(source.runs)) {
        for (const run of source.runs) {
          if (!isRecord(run)) continue;
          const agent = asString(run.agent);
          const file = asString(run.sessionFile) ?? asString(run.sessionPath);
          if (!file) continue;
          const ref = fromFileCandidate(file, cwd, agent, true);
          if (ref) addLink(ref, input);
        }
      }
    }
  }
  return links;
}

export function lookupSubagentLink(
  links: readonly SubagentLink[],
  path: string | undefined,
  rawId?: string,
): SubagentLink | undefined {
  const resolved = path ? resolve(path) : undefined;
  return links.find((link) => {
    if (resolved && link.path && resolve(link.path) === resolved) return true;
    if (rawId && link.rawId === rawId) return true;
    return false;
  });
}

export function readSubagentSessionName(path: string): string | undefined {
  try {
    const lines = readFileSync(path, "utf8").split("\n");
    let name: string | undefined;
    for (const line of lines.slice(1)) {
      if (!line.trim()) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (isRecord(entry) && entry.type === "session_info") {
        const value = asString(entry.name)?.trim();
        if (value) name = value;
      }
    }
    return name;
  } catch {
    return undefined;
  }
}
