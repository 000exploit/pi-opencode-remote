import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { asNumber, asString, isRecord, randomBase64Url } from "./util.ts";

export type GoalStatus = "active" | "paused" | "complete";

export interface GoalState {
  id: string;
  objective: string;
  status: GoalStatus;
  reason?: string;
  rounds: number;
  maxRounds: number;
  stalls?: number;
  boot: string;
  updatedAt: number;
}

export interface GoalProviderHost {
  syncGoal(ctx: ExtensionContext): void;
}

export interface GoalProvider {
  readonly id: string;
  readonly label: string;
  readonly kind: "extension" | "system";
  read(entries: readonly unknown[]): GoalState | null;
  installCommand?(pi: ExtensionAPI, host: GoalProviderHost): void;
}

export interface GoalProviderRegistry {
  read(entries: readonly unknown[]): GoalState | null;
}

const SYSTEM_GOAL_ENTRY = "opencode-goal";

interface CodexGoalRecord {
  goalId: string;
  objective: string;
  status: string;
  blockedReason?: string;
  waitingReason?: string;
  createdAt: number;
  updatedAt: number;
}

function readCodexGoal(entries: readonly unknown[]): { goal: CodexGoalRecord | null; rounds: number } {
  let goal: CodexGoalRecord | null = null;
  let rounds = 0;
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== "pi-codex-goal" || !isRecord(entry.data)) {
      continue;
    }
    const data = entry.data;
    if (data.version !== 1) continue;
    if (data.kind === "clear") {
      goal = null;
      rounds = 0;
      continue;
    }
    if (data.kind === "set" && isRecord(data.goal)) {
      const candidate = data.goal;
      const goalId = asString(candidate.goalId);
      const objective = asString(candidate.objective);
      const status = asString(candidate.status);
      if (!goalId || objective === undefined || !status) continue;
      const blockedReason = asString(candidate.blockedReason);
      const waitingReason = asString(candidate.waitingReason);
      goal = {
        goalId,
        objective,
        status,
        ...(blockedReason ? { blockedReason } : {}),
        ...(waitingReason ? { waitingReason } : {}),
        createdAt: asNumber(candidate.createdAt) ?? 0,
        updatedAt: asNumber(candidate.updatedAt) ?? 0,
      };
      rounds = 0;
      continue;
    }
    if (data.kind === "usage" && goal && data.goalId === goal.goalId) {
      const status = asString(data.status);
      if (status === "active" || status === "budgetLimited") goal.status = status;
      const updatedAt = asNumber(data.updatedAt);
      if (updatedAt !== undefined) goal.updatedAt = updatedAt;
    }
  }
  return { goal, rounds };
}

function mapCodexGoal(record: CodexGoalRecord, rounds: number): GoalState {
  let status: GoalStatus;
  let reason: string | undefined;
  switch (record.status) {
    case "complete":
      status = "complete";
      break;
    case "paused":
      status = "paused";
      reason = "Paused";
      break;
    case "blocked":
      status = "paused";
      reason = record.blockedReason ?? "Blocked";
      break;
    case "budgetLimited":
      status = "paused";
      reason = "Token budget reached";
      break;
    case "waiting":
    case "active":
    default:
      status = "active";
      break;
  }
  return {
    id: record.goalId,
    objective: record.objective,
    status,
    ...(reason ? { reason } : {}),
    rounds,
    maxRounds: 50,
    boot: "pi-codex-goal",
    updatedAt: record.updatedAt > 0 ? record.updatedAt * 1000 : Date.now(),
  };
}

/** Reads goals persisted by the pi-codex-goal extension (custom entries in the session branch). */
export function createPiCodexGoalProvider(): GoalProvider {
  return {
    id: "pi-codex-goal",
    label: "pi-codex-goal extension",
    kind: "extension",
    read(entries) {
      const { goal, rounds } = readCodexGoal(entries);
      return goal ? mapCodexGoal(goal, rounds) : null;
    },
  };
}

function readSystemGoal(entries: readonly unknown[]): GoalState | null {
  let goal: GoalState | null = null;
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== SYSTEM_GOAL_ENTRY || !isRecord(entry.data)) {
      continue;
    }
    const data = entry.data;
    if (data.kind === "clear") {
      goal = null;
      continue;
    }
    if (data.kind === "set" && isRecord(data.goal)) {
      const state = data.goal;
      const id = asString(state.id);
      const objective = asString(state.objective);
      const status = state.status;
      if (!id || objective === undefined) continue;
      if (status !== "active" && status !== "paused" && status !== "complete") continue;
      const reason = asString(state.reason);
      goal = {
        id,
        objective,
        status,
        ...(reason ? { reason } : {}),
        rounds: asNumber(state.rounds) ?? 0,
        maxRounds: asNumber(state.maxRounds) ?? 50,
        ...(asNumber(state.stalls) !== undefined ? { stalls: asNumber(state.stalls) } : {}),
        boot: asString(state.boot) ?? "pi-opencode-remote",
        updatedAt: asNumber(state.updatedAt) ?? Date.now(),
      };
    }
  }
  return goal;
}

function summarizeGoal(goal: GoalState | null): string {
  if (!goal) return "No goal is set.";
  const lines = [`Goal: ${goal.objective}`, `Status: ${goal.status}`];
  if (goal.reason) lines.push(`Reason: ${goal.reason}`);
  lines.push(`Rounds: ${goal.rounds}/${goal.maxRounds}`);
  return lines.join("\n");
}

/** Built-in /goal provider and reader for goals stored in the adapter's own session entries. */
export function createSystemGoalProvider(): GoalProvider {
  return {
    id: "system",
    label: "Built-in goal provider",
    kind: "system",
    read(entries) {
      return readSystemGoal(entries);
    },
    installCommand(pi, host) {
      pi.registerCommand("goal", {
        description: "Show or manage the current goal.",
        getArgumentCompletions(prefix: string) {
          return ["pause", "resume", "clear"]
            .filter((command) => command.startsWith(prefix.trim()))
            .map((command) => ({ value: command, label: command, description: `goal ${command}` }));
        },
        async handler(args: string, ctx: ExtensionContext) {
          const trimmed = args.trim();
          const entries = ctx.sessionManager.getBranch() as unknown[];
          const current = readSystemGoal(entries);
          const notify = (message: string, level?: "info" | "warning" | "error") => {
            try {
              ctx.ui.notify(message, level);
            } catch {
              // Notifications are best effort.
            }
          };
          const append = (data: Record<string, unknown>) => {
            try {
              pi.appendEntry(SYSTEM_GOAL_ENTRY, data);
            } catch {
              // Best effort; the command reports through notifications.
            }
          };
          const promptForGoal = (goal: GoalState, verb: string) => {
            try {
              void pi.sendUserMessage(`${verb} toward this goal: ${goal.objective}`);
            } catch {
              // The goal is saved; the user can prompt manually.
            }
          };
          if (trimmed === "") {
            notify(summarizeGoal(current));
            return;
          }
          if (trimmed === "pause") {
            if (!current || current.status !== "active") {
              notify("No active goal to pause.", "warning");
              return;
            }
            const goal: GoalState = { ...current, status: "paused", reason: "Paused by user", updatedAt: Date.now() };
            append({ kind: "set", goal });
            host.syncGoal(ctx);
            notify("Goal paused.");
            return;
          }
          if (trimmed === "resume") {
            if (!current) {
              notify("No goal is set.", "warning");
              return;
            }
            if (current.status === "complete") {
              notify("The goal is already complete.", "warning");
              return;
            }
            const goal: GoalState = { ...current, status: "active", reason: undefined, updatedAt: Date.now() };
            append({ kind: "set", goal });
            host.syncGoal(ctx);
            notify("Goal resumed.");
            promptForGoal(goal, "Continue");
            return;
          }
          if (trimmed === "clear" || trimmed === "resume cancel") {
            if (!current) {
              notify("No goal is set.", "warning");
              return;
            }
            append({ kind: "clear" });
            host.syncGoal(ctx);
            notify("Goal cleared.");
            return;
          }
          if (trimmed === "copy") {
            notify(summarizeGoal(current));
            return;
          }
          if (Array.from(trimmed).length > 4000) {
            notify("Goal objective must be 4000 characters or fewer.", "error");
            return;
          }
          const goal: GoalState = {
            id: `goal_${randomBase64Url(12)}`,
            objective: trimmed,
            status: "active",
            reason: undefined,
            rounds: 0,
            maxRounds: 50,
            boot: "pi-opencode-remote",
            updatedAt: Date.now(),
          };
          append({ kind: "set", goal });
          host.syncGoal(ctx);
          notify("Goal set.");
          promptForGoal(goal, "Work");
        },
      });
    },
  };
}

export class GoalProviderRegistry {
  private readonly providers: GoalProvider[];

  constructor(providers: GoalProvider[] = []) {
    this.providers = providers;
  }

  list(): GoalProvider[] {
    return [...this.providers];
  }

  read(entries: readonly unknown[]): GoalState | null {
    for (const provider of this.providers) {
      try {
        const goal = provider.read(entries);
        if (goal) return goal;
      } catch {
        // A broken provider must not take down the others.
      }
    }
    return null;
  }

  systemProvider(): GoalProvider | undefined {
    return this.providers.find((provider) => provider.kind === "system");
  }
}

export function createDefaultGoalProviders(): GoalProvider[] {
  return [createPiCodexGoalProvider(), createSystemGoalProvider()];
}
