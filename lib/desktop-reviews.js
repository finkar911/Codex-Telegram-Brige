import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

// The log is a wakeup, never sufficient on its own to authorize a decision.
const resolved = /^(\S+) info \[host-app-server-manager\] Sending server response id=(\d+) method=mcpServer\/elicitation\/request response=\{"action":"(accept|decline|cancel)"/;
const review = /^(\S+) info \[electron-message-handler\] \[windows-review-request\] reveal requested conversationId=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}) hostId=local method=mcpServer\/elicitation\/request requestId=(\d+)\b/;

export function reviewReader(root, notify, started = Date.now()) {
  const offsets = new Map();
  const pending = new Map();
  return async function scan(now = Date.now()) {
    const days = new Set([now, now - 60000].map(t => new Date(t).toISOString().slice(0, 10).replaceAll("-", "/")));
    const files = new Set();
    const answers = [];
    for (const day of days) {
      const dir = path.join(root, day);
      let names;
      try {
        names = await readdir(dir);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      for (const name of names) {
        if (!/^codex-desktop-[\w-]+\.log$/.test(name)) continue;
        const file = path.join(dir, name);
        const source = /^codex-desktop-([a-f0-9-]{36})-(\d+)-t/.exec(name);
        files.add(file);
        const handle = await open(file, "r");
        try {
          const { size, birthtimeMs } = await handle.stat();
          const old = offsets.get(file);
          const offset = old?.birthtimeMs === birthtimeMs && old.pos <= size ? old.pos : 0;
          if (offset === size) continue;
          const start = Math.max(offset, size - 1024 * 1024);
          const { buffer, bytesRead } = await handle.read(Buffer.alloc(size - start), 0, size - start, start);
          const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1;
          offsets.set(file, { birthtimeMs, pos: start + end });
          for (const line of buffer.toString("utf8", 0, end).split("\n")) {
            const answer = resolved.exec(line);
            if (source && answer) answers.push({ source: source[1], time: Date.parse(answer[1]), id: answer[2], action: answer[3] });
            const match = review.exec(line);
            if (!match) continue;
            const [, timestamp, session, id] = match;
            const time = Date.parse(timestamp);
            const key = session + ":" + id + ":" + timestamp;
            if (time >= started && time <= now + 5000 && !pending.has(key)) {
              pending.set(key, { session, time, id, source: source?.[1], pid: Number(source?.[2]), controller: new AbortController() });
            }
          }
        } finally {
          await handle.close();
        }
      }
    }
    for (const file of offsets.keys()) if (!files.has(file)) offsets.delete(file);
    for (const answer of answers) {
      for (const event of pending.values()) {
        if (event.source === answer.source && event.id === answer.id && event.time <= answer.time) {
          event.controller.abort(answer.action);
        }
      }
    }
    for (const [key, event] of pending) {
      if (now - event.time > 300000 || event.controller.signal.aborted) {
        event.controller.abort();
        pending.delete(key);
      }
      else if (!event.sent && !(event.retry > now)) {
        event.retry = now + 15000;
        await notify(event.session, event);
        event.sent = true;
      }
    }
  };
}

export function windowOrderControl(data) {
  const script = fileURLToPath(new URL("../scripts/windoworder-review.ps1", import.meta.url));
  const exe = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  return new Promise(resolve => {
    const child = execFile(exe, ["-NoProfile", "-NonInteractive", "-File", script],
      { windowsHide: true, timeout: 8000, maxBuffer: 4096 },
      (error, stdout) => resolve(error ? "" : stdout.trim()));
    child.stdin.on("error", () => {});
    child.stdin.end(Buffer.from(JSON.stringify(data)).toString("base64"));
  });
}

export function watchReviews(bot, signal, log) {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) return;
  const root = path.join(process.env.LOCALAPPDATA, "Codex", "Logs");
  const scan = reviewReader(root, (session, event) =>
    bot.desktop.review(session, event, windowOrderControl, signal));
  let timer;
  const poll = async () => {
    try {
      await scan();
    } catch (error) {
      log.warn("Desktop review monitor: " + (error.code || "notification failed"));
    }
    if (!signal.aborted) timer = setTimeout(poll, 4000);
  };
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  log.info("Desktop MCP review monitor started");
  void poll();
}
