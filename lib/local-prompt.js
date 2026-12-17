import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function localPrompt(request, signal, lang, log) {
  if (request.kind !== "question" || process.platform !== "win32" || signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const script = fileURLToPath(new URL("../scripts/local-prompt.ps1", import.meta.url));
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^TELEGRAM_/i.test(key)) delete env[key];
    const child = spawn(path.join(env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-STA", "-File", script],
      { windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"] });
    const cancel = () => child.kill();
    signal.addEventListener("abort", cancel, { once: true });
    let data = "";
    child.stderr.on("data", chunk => {
      if (chunk.toString().includes("CTB_READY")) log?.info?.("Windows prompt displayed: " + request.kind);
    });
    child.stdout.on("data", chunk => { data += chunk; });
    child.stdin.on("error", () => {});
    child.on("error", () => resolve(null));
    child.on("close", code => {
      signal.removeEventListener("abort", cancel);
      if (code !== 0 || signal.aborted) {
        if (!signal.aborted) log?.warn?.("Windows prompt failed: " + code);
        return resolve(null);
      }
      try {
        const answer = JSON.parse(data);
        if (request.kind === "question" && typeof answer.text === "string" && answer.text.trim()) {
          return resolve({ text: answer.text.trim().slice(0, 2000) });
        }
      } catch { /* Closing the window is not a decision. */ }
      resolve(null);
    });
    child.stdin.end(Buffer.from(JSON.stringify({ request, lang, parent: process.pid })).toString("base64"));
  });
}
