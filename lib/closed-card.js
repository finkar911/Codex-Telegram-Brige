import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { loadState, saveState } from "./config.js";
import { permissionPreview } from "./permission-preview.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Scope the marker to the form shown by MCP. Never modify the command or
// the hook's decision, and never take an identifier from the caller.
export function markedPermission(request) {
  const marker = "TG-" + randomBytes(10).toString("hex");
  const input = { description: permissionPreview(request.input, "Без параметров") };
  return { marker, form: { ...request, input, tool: request.tool + " · " + marker } };
}

const valid = marker => typeof marker === "string" && /^(?:TG-[0-9a-f]{20}|TQ-[0-9a-f]{40})$/.test(marker);
const lifetime = 12 * 60 * 60 * 1000;

function scanCards(markers, signal) {
  const exe = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const file = fileURLToPath(new URL("../scripts/closed-card.ps1", import.meta.url));
  return new Promise(resolve => {
    execFile(exe, ["-NoProfile", "-NonInteractive", "-File", file, markers.join(",")],
      { windowsHide: true, timeout: 9000, maxBuffer: 1024, signal }, (error, stdout) => {
        resolve(error ? "unavailable" : stdout.trim());
      });
  });
}

// One scan for all retired forms. A missing element is not proof of dismissal:
// Electron removes background conversations from the accessibility tree.
export function closedCardQueue({ file, key, signal, log, scan = scanCards, now = Date.now,
  schedule = setTimeout, unschedule = clearTimeout }) {
  const pending = new Map();
  const sign = entries => createHmac("sha256", key).update("retired-cards-v1:" + JSON.stringify(entries)).digest("hex");
  const saved = loadState(file);
  if (Array.isArray(saved.entries) && sign(saved.entries) === saved.signature) {
    for (const [marker, time] of saved.entries) {
      if (valid(marker) && Number.isSafeInteger(time) && time <= now()) pending.set(marker, time);
    }
  }
  let timer, running = false, previous = "";
  function persist() {
    const entries = [...pending];
    try { saveState(file, { entries, signature: sign(entries) }); }
    catch { log.warn("Cannot save pending Desktop card cleanup"); }
  }
  function wake(delay) {
    if (signal.aborted || running || !pending.size) return;
    if (timer != null) unschedule(timer);
    timer = schedule(run, delay);
    timer?.unref?.();
  }
  async function run() {
    timer = undefined;
    if (signal.aborted || running) return;
    running = true;
    let delay = 3000;
    try {
      const before = pending.size;
      for (const [marker, time] of pending) if (now() - time >= lifetime) pending.delete(marker);
      if (before !== pending.size) {
        persist();
        log.info("Expired Desktop cleanup entries: " + (before - pending.size));
      }
      if (!pending.size) return;
      const batch = [...pending.keys()];
      const result = await scan(batch, signal);
      if (signal.aborted) return;
      const marker = result.startsWith("dismissed:") ? result.slice(10) : "";
      if (marker && batch.includes(marker)) {
        pending.delete(marker);
        persist();
        previous = "";
        log.info("Desktop card dismissed; pending=" + pending.size);
        delay = 250;
      } else {
        const status = ["absent", "ambiguous", "unconfirmed"].includes(result) ? result : "unavailable";
        const summary = status + " pending=" + pending.size;
        if (previous !== summary) log.info("Desktop card deferred: " + summary);
        previous = summary;
        const age = now() - Math.max(...pending.values());
        delay = age < 120000 ? 3000 : age < 1800000 ? 8000 : 20000;
      }
    } catch {
      if (!signal.aborted) log.warn("Desktop cleanup failed; retrying");
      delay = 10000;
    } finally {
      running = false;
      wake(delay);
    }
  }
  signal.addEventListener("abort", () => { if (timer != null) unschedule(timer); }, { once: true });
  wake(500);
  return marker => {
    if (!valid(marker) || signal.aborted || pending.has(marker)) return;
    if (pending.size >= 256) {
      pending.delete(pending.keys().next().value);
      log.warn("Desktop cleanup queue full; oldest entry expired");
    }
    pending.set(marker, now());
    persist();
    log.info("Desktop card queued; pending=" + pending.size);
    wake(450);
  };
}
