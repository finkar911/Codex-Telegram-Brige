import { credentials, exchange } from "./ipc.mjs";

async function decide() {
  if (process.env.CODEX_TELEGRAM_WRITER === "1") return {};
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 1000000) return {};
  }
  const input = JSON.parse(raw);
  if (input.hook_event_name !== "PermissionRequest" || !input.session_id ||
      !input.tool_name || !input.tool_input || input.tool_name.includes("ask_telegram")) return {};
  const request = {
    kind: "permission", session: input.session_id, cwd: input.cwd,
    tool: input.tool_name, input: input.tool_input,
  };
  // No actionable request can be sent safely. Leave the decision to Codex.
  const text = JSON.stringify(request);
  if (Buffer.byteLength(text) > 45000 || /password|secret|api[_-]?key|authorization|bearer |token|private key|\.env\b/i.test(text)) {
    return {};
  }
  const result = await exchange(request, credentials(import.meta.dirname));
  if (!["allow", "deny"].includes(result?.behavior)) return {};
  return { hookSpecificOutput: {
    hookEventName: "PermissionRequest", decision: { behavior: result.behavior },
  } };
}

try {
  console.log(JSON.stringify(await decide()));
} catch {
  console.log("{}");
}
