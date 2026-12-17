import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { approvalChannel, credentials, exchange, listen, questionHeading } from "./ipc.mjs";

const connectTool = {
  name: "connect_desktop",
  description: "Register the current Codex Desktop chat for live PermissionRequest forms before starting work. No action is approved by connecting.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const lifetime = new AbortController();
let boundSession, registration;

function connectDesktop(session) {
  if (!supportsForm || !session || lifetime.signal.aborted || process.env.CODEX_TELEGRAM_WRITER === "1") return false;
  if (registration) return session === boundSession && registration;
  const channel = approvalChannel(credentials(import.meta.dirname), session);
  if (!channel) return false;
  boundSession = session;
  registration = listen(channel, (req, signal) => {
    if (req.session !== session) return null;
    if (req.kind === "ready") return { ready: true };
    if (req.kind !== "permission" || !req.tool || !req.input || signal.aborted) return null;
    return permissionForm(req, signal);
  }, lifetime.signal).then(() => true, () => {
    registration = undefined;
    return false;
  });
  return registration;
}

// Only the authenticated permission hook path may create a decision form.
// Neither tool arguments nor answers to clarification questions reach this code.
function permissionForm(req, signal) {
  const id = "approval-" + randomUUID();
  const allow = "Разрешить один раз";
  const deny = "Отклонить";
  // Keep the marked heading intact for delayed dismissal after a Telegram reply.
  const input = req.input;
  const description = typeof input.description === "string" ? input.description.trim() : "";
  const raw = [input.command, input.patch, input.text, input]
    .find(value => typeof value === "string" && value.trim());
  const content = description || raw || (Object.keys(input).length
    ? JSON.stringify(input, null, 2) : "Без параметров");
  const message = "Запрос разрешения Codex · " + req.tool + "\n\n" + content;
  return new Promise(resolve => {
    const abort = () => {
      if (!forms.delete(id)) return;
      send({ method: "notifications/cancelled", params: { requestId: id, reason: "Permission request closed" } });
      resolve(null);
    };
    forms.set(id, response => {
      forms.delete(id);
      signal.removeEventListener("abort", abort);
      const decision = response?.action === "accept" ? response.content?.decision : null;
      if (decision === allow && !signal.aborted) resolve({ behavior: "allow" });
      else if (decision === deny || response?.action === "decline") resolve({ behavior: "deny" });
      else resolve(null);
    });
    signal.addEventListener("abort", abort, { once: true });
    send({ id, method: "elicitation/create", params: {
      mode: "form", message, requestedSchema: {
        type: "object", properties: { decision: { type: "string", title: "Решение", enum: [deny, allow] } },
        required: ["decision"],
      },
    } });
  });
}

const tool = {
  name: "ask_telegram",
  description: "Ask the owner one non-sensitive clarification via Telegram. Never request permissions, credentials or secrets. Wait for the owner's answer.",
  inputSchema: {
    type: "object", required: ["question"], additionalProperties: false,
    properties: {
      question: { type: "string", minLength: 1, maxLength: 1600 },
      options: { type: "array", maxItems: 8, items: { type: "string", minLength: 1, maxLength: 100 } },
      context: { type: "string", maxLength: 250, description: "Short project/task label" },
    },
  },
};
const running = new Map();
const forms = new Map();
let supportsForm = false;
const send = data => console.log(JSON.stringify({ jsonrpc: "2.0", ...data }));
const result = (id, text, isError = false) => send({
  id, result: { content: [{ type: "text", text }], isError },
});
async function ask(request, channel, signal) {
  const askBridge = (data, s = signal) => exchange(data, channel, s);
  if (!supportsForm || process.env.CODEX_TELEGRAM_WRITER === "1") return askBridge(request);
  const route = await exchange({ kind: "questionRoute", session: request.session }, channel, signal, 2000);
  if (signal.aborted) return null;
  if (!route || route.mode === "telegram") return askBridge(request);
  const id = "ctb-" + randomUUID();
  const controller = new AbortController();
  const pending = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(290000)]);
  const native = new Promise(resolve => {
    forms.set(id, response => {
      forms.delete(id);
      const value = response?.action === "accept" ? response.content?.answer : null;
      resolve(typeof value === "string" && value.trim() ? { text: value.trim() } : null);
    });
    pending.addEventListener("abort", () => {
      if (!forms.has(id)) return;
      forms.get(id)(null);
      send({ method: "notifications/cancelled", params: { requestId: id, reason: "Question closed" } });
    }, { once: true });
  });
  const answer = { type: "string", title: "Ответ / Answer", maxLength: 2000, minLength: 1 };
  if (request.options.length) answer.enum = [...new Set(request.options)];
  const context = route.mode === "both" ? questionHeading(request, channel.key) : request.context;
  const remote = route.mode === "both" ? askBridge({ ...request, context, inClient: true }, pending) : null;
  send({ id, method: "elicitation/create", params: {
    mode: "form", message: [context, request.question].filter(Boolean).join("\n\n"),
    requestedSchema: { type: "object", properties: { answer }, required: ["answer"] },
  } });
  try {
    if (!remote) return await native;
    const first = await Promise.race([native, remote]);
    if (first) return first;
    return (await native) || (await remote);
  } finally {
    controller.abort();
  }
}

async function dispatch({ method, params = {}, id, result: reply }) {
  // A reply to a cancelled form is not a new request.
  if (!method) return forms.get(id)?.(reply);
  if (method === "notifications/cancelled") return running.get(params.requestId)?.abort();
  if (id == null) return;
  if (method === "initialize") {
    const capability = params.capabilities?.elicitation;
    supportsForm = !!capability && (Object.hasOwn(capability, "form") || !Object.keys(capability).length);
    const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
    return send({ id, result: {
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      instructions: "Call connect_desktop once at the start of a Desktop chat to register its approval channel. Use the normal Codex permission flow. Never use ask_telegram for permissions.",
      capabilities: { tools: {} }, serverInfo: { name: "telegram-bridge", version: "1.2.0" },
    } });
  }
  if (method === "ping") return send({ id, result: {} });
  if (method === "tools/list") return send({ id, result: { tools: [tool, connectTool] } });
  if (method !== "tools/call") return send({ id, error: { code: -32601, message: "Unknown method" } });
  if (params.name === connectTool.name) {
    const ok = await connectDesktop(params._meta?.threadId);
    return result(id, ok ? "Desktop approval channel ready" : "Desktop approval channel unavailable", !ok);
  }
  const { question, options = [], context = "" } = params.arguments || {};
  if (params.name !== tool.name || typeof question !== "string" || !question.trim() ||
      question.length > 1600 || typeof context !== "string" || context.length > 250 ||
      !Array.isArray(options) || options.length > 8 ||
      options.some(s => typeof s !== "string" || !s.trim() || s.length > 100)) {
    return result(id, "Invalid question or options", true);
  }
  const controller = new AbortController();
  running.set(id, controller);
  try {
    const session = params._meta?.threadId;
    await connectDesktop(session);
    const answer = await ask({ kind: "question", session, question, options, context },
      credentials(import.meta.dirname), controller.signal);
    if (!controller.signal.aborted) {
      if (answer?.text) result(id, answer.text);
      else result(id, "No Telegram answer. Ask in Desktop.", true);
    }
  } catch {
    result(id, "Telegram unavailable. Ask in Desktop.", true);
  } finally {
    running.delete(id);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", line => {
  try {
    dispatch(JSON.parse(line)).catch(() => send({ id: null, error: { code: -32603, message: "Request failed" } }));
  } catch {
    send({ id: null, error: { code: -32700, message: "Invalid JSON" } });
  }
});
lines.on("close", () => {
  lifetime.abort();
  for (const controller of running.values()) controller.abort();
});
