import { homedir } from "node:os";
import { join } from "node:path";

export const BUILD_AGENT_ID = "build";
export const PLAN_AGENT_ID = "plan";
export const DEFAULT_AGENT_ID = BUILD_AGENT_ID;
export type AgentId = "build" | "plan";

export type PermissionEffect = "allow" | "deny" | "ask";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

export interface AgentModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

/** Where Plan mode may still write notes, matching OpenCode's Plan agent. */
export const PLAN_DIRECTORY = join(homedir(), ".opencode", "plan");

/** Default read-only shell commands Plan may run without asking. OpenCode has no built-in list; these are conservative. */
export const DEFAULT_PLAN_ALLOWED_COMMANDS = [
  "pwd",
  "ls",
  "ls *",
  "tree *",
  "git status",
  "git status *",
  "git diff",
  "git diff *",
  "git log",
  "git log *",
  "git show",
  "git show *",
  "git branch",
  "git branch *",
  "git rev-parse *",
  "git describe *",
  "git remote -v",
  "rg *",
  "grep *",
  "find *",
  "fd *",
  "cat *",
  "head *",
  "tail *",
  "wc *",
  "file *",
  "stat *",
  "which *",
  "command -v *",
  "node --version",
  "npm --version",
  "pnpm --version",
  "bun --version",
  "git --version",
];

const BASE_PERMISSIONS: PermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "question", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
];

export const BUILD_PERMISSIONS: PermissionRule[] = [...BASE_PERMISSIONS];

export const PLAN_PERMISSIONS: PermissionRule[] = [
  ...BASE_PERMISSIONS,
  // Plan is for thinking and exploring: shell commands need approval, edits are denied except notes.
  { action: "shell", resource: "*", effect: "ask" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "edit", resource: `${PLAN_DIRECTORY}/*`, effect: "allow" },
];

export const PLAN_INSTRUCTIONS = `You are in Plan mode. Explore the codebase and discuss a plan with the user directly in the conversation. Do not create or update plan files unless the user explicitly asks you to; when they do, write them only in:
${PLAN_DIRECTORY}

Do not modify any other files or ask a subagent to do so. Shell commands require approval and must not be used to modify files.

You remain in Plan mode until the user switches agents. If the user asks you to implement changes, do not do so. Tell them they need to switch to the Build agent.`;

export function isAgentId(value: unknown): value is AgentId {
  return value === BUILD_AGENT_ID || value === PLAN_AGENT_ID;
}

export function normalizeAgentId(value: unknown): AgentId | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if (isAgentId(trimmed)) return trimmed;
  return undefined;
}

/** Same wildcard semantics OpenCode uses for permission rules: `*` and `?`. */
export function wildcardMatch(pattern: string, value: string, ignoreCase = process.platform === "win32"): boolean {
  const normalized = value.replaceAll("\\", "/");
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?";
  return new RegExp("^" + escaped + "$", ignoreCase ? "si" : "s").test(normalized);
}

export interface PermissionEvaluationOptions {
  permissions?: Partial<Record<AgentId, PermissionRule[]>>;
  planAllowedCommands?: string[];
}

export function permissionsForAgent(agent: AgentId, options?: PermissionEvaluationOptions): PermissionRule[] {
  const configured = options?.permissions?.[agent];
  if (configured && configured.length > 0) return configured;
  return agent === PLAN_AGENT_ID ? PLAN_PERMISSIONS : BUILD_PERMISSIONS;
}

/** Shell metacharacters that can smuggle a second command are never auto-allowed in Plan. */
function hasShellMetacharacters(command: string): boolean {
  return /[\n\r;&|`$<>()]/.test(command);
}

export function matchesAllowedCommand(command: string, allowed: readonly string[]): boolean {
  const normalized = command.trim().replace(/\s+/g, " ");
  if (!normalized || hasShellMetacharacters(normalized)) return false;
  return allowed.some((pattern) => {
    const candidate = pattern.trim();
    if (!candidate) return false;
    return wildcardMatch(candidate, normalized);
  });
}

/**
 * Evaluate an action against the active agent's rules. Deny wins over ask over allow, matching
 * OpenCode's permission lattice for multi-resource tools.
 */
export function evaluatePermission(
  agent: AgentId,
  action: string,
  resources: string[],
  options?: PermissionEvaluationOptions,
): PermissionEffect {
  const rules = permissionsForAgent(agent, options);
  const targets = resources.length > 0 ? resources : ["*"];
  const effects = targets.map((resource) => {
    for (let index = rules.length - 1; index >= 0; index -= 1) {
      const rule = rules[index]!;
      if (wildcardMatch(rule.action, action) && wildcardMatch(rule.resource, resource)) return rule.effect;
    }
    return "ask" as const;
  });
  if (effects.includes("deny")) return "deny";
  if (effects.includes("ask")) {
    if (agent === PLAN_AGENT_ID && action === "shell") {
      const allowed = options?.planAllowedCommands ?? DEFAULT_PLAN_ALLOWED_COMMANDS;
      const command = resources[0] ?? "";
      if (matchesAllowedCommand(command, allowed)) return "allow";
    }
    return "ask";
  }
  return "allow";
}

export function agentInfo(
  agent: AgentId,
  model?: AgentModelRef,
  options?: PermissionEvaluationOptions,
): Record<string, unknown> {
  const plan = agent === PLAN_AGENT_ID;
  return {
    id: agent,
    name: plan ? "Plan" : "Build",
    description: plan
      ? "Read-only agent for exploring the codebase and planning work before implementation."
      : "The default agent. Executes tools based on configured permissions.",
    mode: "primary",
    hidden: false,
    ...(model ? { model } : {}),
    request: { settings: {}, headers: {}, body: {} },
    permissions: permissionsForAgent(agent, options),
  };
}
