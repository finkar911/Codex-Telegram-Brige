import { localPrompt } from "./local-prompt.js";
import { markedPermission } from "./closed-card.js";
import { approvalChannel, credentials, exchange, readQuestionHeading } from "../desktop/ipc.mjs";

export async function permissionEndpoint(session, signal, base = credentials()) {
  const channel = approvalChannel(base, session);
  if (!channel) return null;
  const response = await exchange({ kind: "ready", session }, channel, signal, 1500);
  if (response?.ready !== true) return null;
  return async (request, linked) => {
    const result = await exchange(request, channel, linked, 285000);
    if (!linked.aborted && ["allow", "deny"].includes(result?.behavior)) {
      return { behavior: result.behavior };
    }
    return { handoff: true };
  };
}

// The first actual answer wins. Dismissing a window does not grant or deny access.
export async function routeRequest(desktop, request, signal, prompt, endpoint = permissionEndpoint, dismiss = desktop.queueClosedCard) {
  const { bot, mode } = desktop;
  const { kind, session } = request;
  if (kind === "questionRoute") {
    const enabled = bot.isNotificationEnabled("questions") && !bot.mutedSessions.has(session);
    return { mode: enabled ? mode : "desktop" };
  }
  if (!["question", "permission"].includes(kind)) return null;
  const permission = kind !== "question";
  const enabled = bot.isNotificationEnabled(permission ? "permissions" : "questions") &&
    !bot.mutedSessions.has(session) && mode !== "desktop";
  if (signal.aborted) return null;
  if (!enabled && permission) return null;
  if (request.inClient && !permission) {
    if (!enabled) return null;
    const questions = desktop.nativeQuestions ??= new Map();
    questions.set(session, (questions.get(session) || 0) + 1);
    try {
      const card = desktop.questionKey && readQuestionHeading(request, desktop.questionKey);
      const answer = await desktop.handle(card ? { ...request, context: card.context } : request, signal);
      if (card && !signal.aborted && answer?.text?.trim()) {
        bot.log?.info?.("Bridge decision: question via telegram");
        try { dismiss?.(card.marker); } catch { bot.log?.warn?.("Question card cleanup unavailable"); }
      }
      return answer;
    } finally {
      const count = questions.get(session) - 1;
      if (count) questions.set(session, count);
      else questions.delete(session);
    }
  }
  if (enabled && mode === "telegram") return desktop.handle(request, signal);
  if (permission && !prompt) {
    prompt = await endpoint(session, signal).catch(() => null);
    if (signal.aborted) return null;
    if (!prompt) {
      bot.log?.info?.("No chat approval channel; waiting for Telegram or Desktop handoff");
      return desktop.handle(request, signal);
    }
  }
  prompt ??= localPrompt;
  if (!enabled) return prompt(request, signal, bot.language, bot.log);
  const stop = new AbortController();
  const linked = AbortSignal.any([signal, stop.signal]);
  const active = desktop.nativeQuestions ??= new Map();
  if (permission) active.set(session, (active.get(session) || 0) + 1);
  const card = permission ? markedPermission(request) : null;
  const local = prompt(card?.form ?? request, linked, bot.language, bot.log).catch(() => null);
  const remote = desktop.handle({ ...request, parallel: true, inClient: permission }, linked).catch(() => null);
  const choice = (promise, source) => promise.then(answer => ({ answer, source }));
  try {
    const first = await Promise.race([choice(local, "local"), choice(remote, "telegram")]);
    if (linked.aborted) return null;
    if (first.answer?.handoff) return null;
    if (first.answer) {
      bot.log?.info?.("Bridge decision: " + kind + " via " + first.source);
      stop.abort(first.source);
      if (card && first.source === "telegram" && ["allow", "deny"].includes(first.answer.behavior)) {
        // The aborted IPC connection cannot deliver a second decision. Do
        // not block the hook on the optional Windows presentation cleanup.
        void local.then(() => dismiss?.(card.marker))
          .catch(() => bot.log?.warn?.("Desktop card cleanup unavailable"));
      }
      return first.answer;
    }
    const other = await (first.source === "local" ? remote : local);
    return linked.aborted || other?.handoff ? null : other;
  } finally {
    stop.abort();
    if (permission) {
      const count = active.get(session) - 1;
      if (count) active.set(session, count);
      else active.delete(session);
    }
  }
}
