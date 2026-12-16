import { createInterface } from "node:readline";
import { credentials, exchange } from "./ipc.mjs";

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
const send = data => console.log(JSON.stringify({ jsonrpc: "2.0", ...data }));
const result = (id, text, isError = false) => send({
  id, result: { content: [{ type: "text", text }], isError },
});
async function dispatch({ method, params = {}, id }) {
  if (method === "notifications/cancelled") return running.get(params.requestId)?.abort();
  if (id == null) return;
  if (method === "initialize") {
    const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
    return send({ id, result: {
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: {} }, serverInfo: { name: "telegram-bridge", version: "1.0.0" },
    } });
  }
  if (method === "ping") return send({ id, result: {} });
  if (method === "tools/list") return send({ id, result: { tools: [tool] } });
  if (method !== "tools/call") return send({ id, error: { code: -32601, message: "Unknown method" } });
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
    const answer = await exchange({ kind: "question", question, options, context },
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
  for (const controller of running.values()) controller.abort();
});
