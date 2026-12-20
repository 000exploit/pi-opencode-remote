import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { McpClient, StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { asNumber, asString, isRecord } from "./util.ts";

interface McpServerEntry {
  name: string;
  config: Record<string, unknown>;
}

export interface McpResourceItem {
  server: string;
  name: string;
  uri: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceTemplateItem {
  server: string;
  name: string;
  uriTemplate: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceCatalog {
  resources: McpResourceItem[];
  templates: McpResourceTemplateItem[];
}

interface CachedClient {
  key: string;
  client: McpClient;
}

const REQUEST_TIMEOUT_MS = 8_000;
const FAILURE_TTL_MS = 30_000;
const OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);

function readJsonFile(file: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(file)) return undefined;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function expandEnv(value: string): string {
  return value.replace(/\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, braced: string, bare: string) => {
    const name = braced ?? bare;
    return process.env[name] ?? "";
  });
}

function expandRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") out[key] = expandEnv(item);
  }
  return out;
}

function isOverrideEntry(value: Record<string, unknown>): boolean {
  if (typeof value.command === "string" || typeof value.url === "string" || typeof value.type === "string") return false;
  return Object.keys(value).every((key) => OVERRIDE_KEYS.has(key));
}

function loadConfiguredServers(cwd: string, agentDir: string, trusted: boolean): McpServerEntry[] {
  const servers = new Map<string, Record<string, unknown>>();
  const globalFile = readJsonFile(join(agentDir, "mcp.json"));
  const globalEntries = globalFile && isRecord(globalFile.mcpServers) ? globalFile.mcpServers : {};
  for (const [name, raw] of Object.entries(globalEntries)) {
    if (isRecord(raw)) servers.set(name, { ...raw });
  }
  if (trusted) {
    const projectFile = readJsonFile(join(cwd, ".pi", "mcp.json"));
    const projectEntries = projectFile && isRecord(projectFile.mcpServers) ? projectFile.mcpServers : {};
    for (const [name, raw] of Object.entries(projectEntries)) {
      if (!isRecord(raw)) continue;
      if (isOverrideEntry(raw)) {
        const base = servers.get(name);
        if (base) servers.set(name, { ...base, ...raw });
      } else {
        servers.set(name, { ...raw });
      }
    }
  }
  const out: McpServerEntry[] = [];
  for (const [name, config] of servers) {
    if (config.enabled === false) continue;
    if (typeof config.command !== "string" && typeof config.url !== "string") continue;
    out.push({ name, config });
  }
  return out;
}

function isMcpAppResource(uri: string, mimeType: unknown): boolean {
  if (uri.startsWith("ui://")) return true;
  return typeof mimeType === "string" && /;\s*profile\s*=\s*"?mcp-app"?/i.test(mimeType);
}

export class McpResourceManager {
  private readonly clients = new Map<string, CachedClient>();
  private readonly failures = new Map<string, number>();

  private async closeClient(name: string): Promise<void> {
    const cached = this.clients.get(name);
    if (!cached) return;
    this.clients.delete(name);
    try {
      await cached.client.close();
    } catch {
      // Best effort.
    }
  }

  async closeAll(): Promise<void> {
    const names = [...this.clients.keys()];
    await Promise.all(names.map((name) => this.closeClient(name)));
  }

  private async clientFor(entry: McpServerEntry, cwd: string): Promise<McpClient | undefined> {
    const key = JSON.stringify([cwd, entry.config]);
    const cached = this.clients.get(entry.name);
    if (cached && cached.key === key && cached.client.connectionState === "connected") return cached.client;
    if (cached) await this.closeClient(entry.name);
    const config = entry.config;
    const timeoutValue = asNumber(config.timeout);
    const timeoutMs =
      timeoutValue !== undefined && timeoutValue > 0
        ? timeoutValue > 1000
          ? timeoutValue
          : timeoutValue * 1000
        : REQUEST_TIMEOUT_MS;
    let transport: StdioTransport | StreamableHttpTransport;
    if (typeof config.url === "string") {
      const headers = expandRecord(config.headers);
      transport = new StreamableHttpTransport({
        url: expandEnv(config.url),
        ...(headers ? { headers } : {}),
      });
    } else if (typeof config.command === "string") {
      const args = Array.isArray(config.args)
        ? config.args.filter((arg): arg is string => typeof arg === "string").map(expandEnv)
        : [];
      const env = expandRecord(config.env);
      const configuredCwd = asString(config.cwd);
      transport = new StdioTransport({
        command: expandEnv(config.command),
        args,
        cwd: configuredCwd ? resolve(cwd, expandEnv(configuredCwd)) : cwd,
        ...(env ? { env } : {}),
        inheritEnv: true,
        stderr: "pipe",
      });
    } else {
      return undefined;
    }
    const client = new McpClient({
      name: "pi-opencode-remote",
      version: "1.0.0",
      requestTimeoutMs: timeoutMs,
      connectTimeoutMs: timeoutMs,
    });
    await client.connect(transport);
    this.clients.set(entry.name, { key, client });
    return client;
  }

  async listCatalog(
    cwd: string,
    agentDir: string,
    trusted: boolean,
    registered: McpServerEntry[] = [],
  ): Promise<McpResourceCatalog> {
    const configured = loadConfiguredServers(cwd, agentDir, trusted);
    const byName = new Map(configured.map((entry) => [entry.name, entry]));
    for (const entry of registered) {
      if (byName.has(entry.name)) continue;
      if (entry.config.enabled === false) continue;
      if (typeof entry.config.command !== "string" && typeof entry.config.url !== "string") continue;
      byName.set(entry.name, entry);
    }
    const servers = [...byName.values()];
    const resources: McpResourceItem[] = [];
    const templates: McpResourceTemplateItem[] = [];
    const now = Date.now();
    await Promise.all(
      servers.map(async (entry) => {
        const failKey = `${entry.name}\u0000${cwd}\u0000${JSON.stringify(entry.config)}`;
        const failedAt = this.failures.get(failKey);
        if (failedAt !== undefined && now - failedAt < FAILURE_TTL_MS) return;
        try {
          const client = await this.clientFor(entry, cwd);
          if (!client) return;
          const [listedResources, listedTemplates] = await Promise.all([
            client.listResources({ timeoutMs: REQUEST_TIMEOUT_MS }),
            client.listResourceTemplates({ timeoutMs: REQUEST_TIMEOUT_MS }),
          ]);
          for (const item of listedResources) {
            if (isMcpAppResource(item.uri, item.mimeType)) continue;
            resources.push({
              server: entry.name,
              name: item.name ?? item.uri,
              uri: item.uri,
              ...(item.description ? { description: item.description } : {}),
              ...(item.mimeType ? { mimeType: item.mimeType } : {}),
            });
          }
          for (const item of listedTemplates) {
            if (isMcpAppResource(item.uriTemplate, item.mimeType)) continue;
            templates.push({
              server: entry.name,
              name: item.name ?? item.uriTemplate,
              uriTemplate: item.uriTemplate,
              ...(item.description ? { description: item.description } : {}),
              ...(item.mimeType ? { mimeType: item.mimeType } : {}),
            });
          }
          this.failures.delete(failKey);
        } catch {
          this.failures.set(failKey, now);
          await this.closeClient(entry.name);
        }
      }),
    );
    resources.sort((a, b) => a.server.localeCompare(b.server) || a.uri.localeCompare(b.uri));
    templates.sort((a, b) => a.server.localeCompare(b.server) || a.uriTemplate.localeCompare(b.uriTemplate));
    return { resources, templates };
  }
}
