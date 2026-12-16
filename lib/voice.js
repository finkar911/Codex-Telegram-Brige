import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/transcribe.py", import.meta.url));

export function transcribe(bytes, python = "python") {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^TELEGRAM_/i.test(key)) delete env[key];
    }
    const child = execFile(python, ["-I", script], {
      env, windowsHide: true, timeout: 180000, maxBuffer: 256 * 1024,
    }, (error, stdout) => {
      if (error || !stdout.trim()) reject(new Error("Local transcription failed"));
      else resolve(stdout.trim());
    });
    child.stdin.on("error", reject);
    child.stdin.end(bytes);
  });
}
