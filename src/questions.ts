import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { asString, isRecord } from "./util.ts";

export interface QuestionOption {
  label: string;
  description?: string;
  hasPreview?: boolean;
}

export interface QuestionSpec {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: QuestionOption[];
}

export interface QuestionProviderPrompt {
  providerId: string;
  questions: QuestionSpec[];
  toolCallId?: string;
  title?: string;
  metadata?: Record<string, unknown>;
}

export interface QuestionProviderHost {
  prompt(event: QuestionProviderPrompt): void;
  close(toolCallId: string): void;
}

export interface QuestionSubmission {
  formId: string;
  toolCallId?: string;
  sessionID: string;
  questions: QuestionSpec[];
  answers: Record<string, unknown>;
  message?: string;
}

export interface QuestionVerdict {
  ok: boolean;
  code?: string;
  reason?: string;
}

export interface QuestionProvider {
  readonly id: string;
  readonly label: string;
  readonly kind: "system" | "extension";
  attach(pi: ExtensionAPI, host: QuestionProviderHost): () => void;
  submit(submission: QuestionSubmission): QuestionVerdict | Promise<QuestionVerdict>;
  cancel(submission: QuestionSubmission): QuestionVerdict | Promise<QuestionVerdict>;
}

export class QuestionProviderRegistry {
  private readonly providers = new Map<string, QuestionProvider>();

  constructor(providers: QuestionProvider[] = []) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: QuestionProvider): void {
    this.providers.set(provider.id, provider);
  }

  get(id: string): QuestionProvider | undefined {
    return this.providers.get(id);
  }

  list(): QuestionProvider[] {
    return [...this.providers.values()];
  }

  attach(pi: ExtensionAPI, host: QuestionProviderHost): () => void {
    const detachers: (() => void)[] = [];
    for (const provider of this.providers.values()) {
      try {
        const detach = provider.attach(pi, host);
        if (typeof detach === "function") detachers.push(detach);
      } catch {
        // A broken provider must not take down the others.
      }
    }
    return () => {
      for (const detach of detachers.splice(0)) {
        try {
          detach();
        } catch {
          // Ignore provider cleanup failure.
        }
      }
    };
  }
}

const RPIV_PROMPT_EVENT = "rpiv:ask-user:prompt";
const RPIV_BLOCKED_EVENT = "rpiv:ask-user:blocked";
const RPIV_ANSWER_EVENT = "rpiv:ask-user:answer";
const RPIV_ANSWER_RESULT_EVENT = "rpiv:ask-user:answer-result";

function parseRpivQuestions(raw: unknown): QuestionSpec[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const questions: QuestionSpec[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return undefined;
    const question = asString(item.question);
    if (!question) return undefined;
    const options: QuestionOption[] = [];
    if (Array.isArray(item.options)) {
      for (const option of item.options) {
        if (!isRecord(option)) continue;
        const label = asString(option.label);
        if (!label) continue;
        const description = asString(option.description);
        options.push({ label, ...(description ? { description } : {}), ...(option.hasPreview === true ? { hasPreview: true } : {}) });
      }
    }
    const header = asString(item.header);
    questions.push({
      question,
      ...(header ? { header } : {}),
      ...(item.multiSelect === true ? { multiSelect: true } : {}),
      options,
    });
  }
  return questions.length > 0 ? questions : undefined;
}

/** Provider for the public event contract of @juicesharp/rpiv-ask-user-question. */
export function createRpivAskUserQuestionProvider(): QuestionProvider {
  let pi: ExtensionAPI | undefined;

  const emitAnswer = (payload: Record<string, unknown>): QuestionVerdict => {
    if (!pi) return { ok: false, code: "not_found", reason: "Provider is not attached" };
    let verdict: Record<string, unknown> | undefined;
    let off: (() => void) | undefined;
    try {
      off = pi.events.on(RPIV_ANSWER_RESULT_EVENT, (data: unknown) => {
        if (!isRecord(data)) return;
        if (data.requestId === payload.requestId || data.toolCallId === payload.toolCallId) verdict = data;
      });
      pi.events.emit(RPIV_ANSWER_EVENT, payload);
    } catch {
      return { ok: false, code: "invalid_payload", reason: "Event bus failed" };
    } finally {
      try {
        off?.();
      } catch {
        // Ignore listener cleanup failure.
      }
    }
    if (!verdict) return { ok: true };
    return {
      ok: verdict.ok === true,
      ...(asString(verdict.code) ? { code: asString(verdict.code) } : {}),
      ...(asString(verdict.reason) ? { reason: asString(verdict.reason) } : {}),
    };
  };

  const toRpivAnswers = (
    questions: QuestionSpec[],
    answers: Record<string, unknown>,
  ): { ok: true; entries: Record<string, unknown>[] } | { ok: false; reason: string } => {
    const entries: Record<string, unknown>[] = [];
    for (let index = 0; index < questions.length; index += 1) {
      const question = questions[index]!;
      const key = `q${index}`;
      const value = answers[key];
      const options = question.options ?? [];
      const optionIndex = (candidate: string) => {
        const exact = options.findIndex((option) => option.label === candidate);
        if (exact >= 0) return exact;
        const folded = candidate.trim().toLowerCase();
        return options.findIndex((option) => option.label.trim().toLowerCase() === folded);
      };
      if (question.multiSelect === true) {
        if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
          return { ok: false, reason: `Field ${key} must be a list of strings` };
        }
        const picked: number[] = [];
        const free: string[] = [];
        for (const item of value as string[]) {
          const found = optionIndex(item);
          if (found >= 0) {
            if (!picked.includes(found)) picked.push(found);
          } else if (item.trim()) {
            free.push(item.trim());
          }
        }
        if (picked.length === 0 && free.length === 0) {
          return { ok: false, reason: `Field ${key} needs a choice or text` };
        }
        entries.push({
          questionIndex: index,
          ...(picked.length > 0 ? { optionIndexes: picked } : {}),
          ...(free.length > 0 ? { text: free.join(" ") } : {}),
        });
      } else {
        if (typeof value !== "string") return { ok: false, reason: `Field ${key} must be a string` };
        const found = optionIndex(value);
        if (found >= 0) entries.push({ questionIndex: index, optionIndexes: [found] });
        else if (value.trim()) entries.push({ questionIndex: index, text: value });
        else return { ok: false, reason: `Field ${key} is blank` };
      }
    }
    return { ok: true, entries };
  };

  return {
    id: "rpiv-ask-user-question",
    label: "RPIV ask_user_question extension",
    kind: "extension",
    attach(nextPi, host) {
      pi = nextPi;
      const offPrompt = pi.events.on(RPIV_PROMPT_EVENT, (data: unknown) => {
        if (!isRecord(data)) return;
        const toolCallId = asString(data.toolCallId)?.trim();
        if (!toolCallId) return;
        const questions = parseRpivQuestions(data.questions);
        if (!questions) return;
        host.prompt({
          providerId: "rpiv-ask-user-question",
          toolCallId,
          questions,
          metadata: { kind: "question" },
        });
      });
      const offBlocked = pi.events.on(RPIV_BLOCKED_EVENT, (data: unknown) => {
        if (!isRecord(data) || data.active !== false) return;
        const toolCallId = asString(data.toolCallId);
        if (toolCallId) host.close(toolCallId);
      });
      return () => {
        try {
          offPrompt();
        } catch {
          // Ignore.
        }
        try {
          offBlocked();
        } catch {
          // Ignore.
        }
        if (pi === nextPi) pi = undefined;
      };
    },
    submit(submission) {
      if (!submission.toolCallId) return { ok: false, code: "not_found", reason: "Questionnaire has no tool call id" };
      const mapped = toRpivAnswers(submission.questions, submission.answers);
      if (!mapped.ok) return { ok: false, code: "invalid_answer", reason: mapped.reason };
      return emitAnswer({
        toolCallId: submission.toolCallId,
        requestId: submission.formId,
        answers: mapped.entries,
      });
    },
    cancel(submission) {
      if (!submission.toolCallId) return { ok: false, code: "not_found", reason: "Questionnaire has no tool call id" };
      return emitAnswer({
        toolCallId: submission.toolCallId,
        requestId: submission.formId,
        cancel: true,
        ...(submission.message ? { globalNote: submission.message } : {}),
      });
    },
  };
}

/** Built-in provider for forms created through the OpenCode form API (the adapter itself). */
export function createSystemQuestionProvider(): QuestionProvider {
  return {
    id: "system",
    label: "System forms (OpenCode API)",
    kind: "system",
    attach() {
      return () => undefined;
    },
    submit() {
      return { ok: true };
    },
    cancel() {
      return { ok: true };
    },
  };
}

export function createDefaultQuestionProviders(): QuestionProvider[] {
  return [createRpivAskUserQuestionProvider(), createSystemQuestionProvider()];
}
