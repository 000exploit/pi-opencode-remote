import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isAgentId, type AgentId, type PermissionEffect, type PermissionRule } from "./agents.ts";
import { asString, isRecord, randomBase64Url } from "./util.ts";

export interface AdapterAgentConfig {
  model?: string;
  permissions?: PermissionRule[];
}

export interface AdapterConfig {
  agents?: Partial<Record<AgentId, AdapterAgentConfig>>;
  plan?: { allowedCommands?: string[] };
  autoStart?: boolean;
}

function validateRules(value: unknown, field: string): PermissionRule[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of permission rules or null`);
  return value.map((rule, index) => {
    if (!isRecord(rule)) throw new Error(`${field}[${index}] must be an object`);
    const action = asString(rule.action)?.trim();
    const resource = asString(rule.resource);
    const effect = rule.effect;
    if (!action) throw new Error(`${field}[${index}].action must be a non-empty string`);
    if (resource === undefined) throw new Error(`${field}[${index}].resource must be a string`);
    if (effect !== "allow" && effect !== "deny" && effect !== "ask") {
      throw new Error(`${field}[${index}].effect must be allow, deny or ask`);
    }
    return { action, resource, effect: effect as PermissionEffect };
  });
}

export function parseConfiguredModel(value: string): { id: string; providerID: string; variant?: string } | undefined {
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  const providerID = trimmed.slice(0, slash);
  const rest = trimmed.slice(slash + 1);
  const hash = rest.indexOf("#");
  if (hash < 0) return { providerID, id: rest };
  const id = rest.slice(0, hash);
  const variant = rest.slice(hash + 1);
  if (!id || !variant) return undefined;
  return { providerID, id, variant };
}

function validateModel(value: unknown, field: string): string | null {
  if (value === null) return null;
  const model = asString(value);
  if (!model || !parseConfiguredModel(model)) {
    throw new Error(`${field} must be "provider/model" or "provider/model#variant", or null`);
  }
  return model.trim();
}

export class AdapterConfigStore {
  readonly file: string;
  private config: AdapterConfig = {};

  constructor(stateDir: string) {
    this.file = join(stateDir, "config.json");
    this.load();
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
      if (!isRecord(parsed)) return;
      const next: AdapterConfig = {};
      if (isRecord(parsed.agents)) {
        const agents: Partial<Record<AgentId, AdapterAgentConfig>> = {};
        for (const [id, raw] of Object.entries(parsed.agents)) {
          if (!isAgentId(id) || !isRecord(raw)) continue;
          const agent: AdapterAgentConfig = {};
          if (typeof raw.model === "string" && parseConfiguredModel(raw.model)) agent.model = raw.model.trim();
          if (Array.isArray(raw.permissions)) {
            try {
              const rules = validateRules(raw.permissions, `agents.${id}.permissions`);
              if (rules !== null) agent.permissions = rules;
            } catch {
              // Ignore invalid rule set from disk; defaults stay in effect.
            }
          }
          if (Object.keys(agent).length > 0) agents[id] = agent;
        }
        next.agents = agents;
      }
      if (isRecord(parsed.plan) && Array.isArray(parsed.plan.allowedCommands)) {
        next.plan = {
          allowedCommands: parsed.plan.allowedCommands
            .filter((command): command is string => typeof command === "string")
            .map((command) => command.trim())
            .filter(Boolean),
        };
      }
      if (typeof parsed.autoStart === "boolean") next.autoStart = parsed.autoStart;
      this.config = next;
    } catch {
      this.config = {};
    }
  }

  private save(): void {
    try {
      mkdirSync(join(this.file, ".."), { recursive: true });
      const temp = `${this.file}.${randomBase64Url(6)}.tmp`;
      writeFileSync(temp, JSON.stringify(this.config, null, 2), { encoding: "utf8", mode: 0o600 });
      renameSync(temp, this.file);
      try {
        chmodSync(this.file, 0o600);
      } catch {
        // Best effort.
      }
    } catch {
      // Configuration remains in memory for this process.
    }
  }

  get(): AdapterConfig {
    return this.config;
  }

  agentModel(agent: AgentId): string | undefined {
    return this.config.agents?.[agent]?.model;
  }

  agentPermissions(agent: AgentId): PermissionRule[] | undefined {
    return this.config.agents?.[agent]?.permissions;
  }

  planAllowedCommands(): string[] | undefined {
    return this.config.plan?.allowedCommands;
  }

  autoStartEnabled(): boolean {
    return this.config.autoStart !== false;
  }

  patch(body: unknown): void {
    if (!isRecord(body)) throw new Error("Config patch must be a JSON object");
    const allowedKeys = new Set(["agents", "plan", "autoStart"]);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) throw new Error(`Unsupported config field: ${key}`);
    }
    const next: AdapterConfig = JSON.parse(JSON.stringify(this.config)) as AdapterConfig;
    if (body.agents !== undefined) {
      if (!isRecord(body.agents)) throw new Error("agents must be an object");
      if (!next.agents) next.agents = {};
      for (const [id, raw] of Object.entries(body.agents)) {
        if (!isAgentId(id)) throw new Error(`Unknown agent: ${id}`);
        if (raw === null) {
          delete next.agents[id];
          continue;
        }
        if (!isRecord(raw)) throw new Error(`agents.${id} must be an object or null`);
        const agent: AdapterAgentConfig = { ...(next.agents[id] ?? {}) };
        if ("model" in raw) {
          const model = validateModel(raw.model, `agents.${id}.model`);
          if (model === null) delete agent.model;
          else agent.model = model;
        }
        if ("permissions" in raw) {
          const rules = validateRules(raw.permissions, `agents.${id}.permissions`);
          if (rules === null) delete agent.permissions;
          else agent.permissions = rules;
        }
        if (Object.keys(agent).length > 0) next.agents[id] = agent;
        else delete next.agents[id];
      }
    }
    if (body.autoStart !== undefined) {
      if (typeof body.autoStart !== "boolean") throw new Error("autoStart must be a boolean");
      next.autoStart = body.autoStart;
    }
    if (body.plan !== undefined) {
      if (body.plan === null) {
        delete next.plan;
      } else {
        if (!isRecord(body.plan)) throw new Error("plan must be an object or null");
        if ("allowedCommands" in body.plan) {
          const raw = body.plan.allowedCommands;
          if (raw === null) {
            if (next.plan) delete next.plan.allowedCommands;
          } else if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
            throw new Error("plan.allowedCommands must be an array of strings or null");
          } else {
            next.plan = {
              ...(next.plan ?? {}),
              allowedCommands: raw.map((item) => item.trim()).filter(Boolean),
            };
          }
        }
        if (next.plan && Object.keys(next.plan).length === 0) delete next.plan;
      }
    }
    this.config = next;
    this.save();
  }
}
