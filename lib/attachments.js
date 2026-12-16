import { lstat, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BYTES = 50_000_000;
const MAX_FILES = 10;
const blocked = /(?:^\.|^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)|^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|auth\.json|state\.json|telegram\.env|config\.toml)$|(?:secret|credential|password|token|private[_-]?key)|\.(?:env|pem|key|pfx|p12|kdbx|keystore|jks|sqlite|db)$)/i;

export function linkedFiles(text) {
  // Ignore code samples, reference citations and remote URLs.
  const body = text.replace(/^```[^\n]*[\s\S]*?^```.*$|^~~~[^\n]*[\s\S]*?^~~~.*$/gm, "")
    .replace(/`[^`\n]*`/g, "");
  const files = [];
  for (const match of body.matchAll(/\[[^\]\n]*\]\((<[^>\n]+>|(?:[^()\n]|\([^()\n]*\))+)\)/g)) {
    let target = match[1].trim().replace(/\s+"[^"]*"$/, "").replace(/^<(.+)>$/, "$1");
    if (/[?#]/.test(target)) continue;
    try {
      if (/^file:\/\/\//i.test(target)) target = fileURLToPath(target);
      else target = decodeURIComponent(target);
    } catch { continue; }
    if (process.platform === "win32") target = target.replace(/^\/(?=[a-z]:[\\/])/i, "");
    if (/^[a-z][\w+.-]*:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) continue;
    if (/:\d+(?::\d+)?$/.test(target)) continue;
    files.push(target);
  }
  return files;
}

function allowed(root, file) {
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative)) return false;
  return relative.split(path.sep).every(p => !blocked.test(p) && !/[.: ]$|[:\x00-\x1f]/.test(p));
}

function local(file) {
  return typeof file === "string" && !/^[\\/]{2}/.test(file) && !file.includes("\0");
}

export async function deliverFiles({ directory, roots = [], paths, send }) {
  const skipped = { unavailable: 0, large: 0, failed: 0 };
  const folders = [directory, ...roots].filter(p => local(p) && path.isAbsolute(p));
  const seen = new Set();
  for (const candidate of new Set(paths)) {
    let handle;
    try {
      if (!local(candidate) || (!path.isAbsolute(candidate) && !folders.includes(directory))) {
        skipped.unavailable++;
        continue;
      }
      const file = path.isAbsolute(candidate) ? path.normalize(candidate) : path.resolve(directory, candidate);
      const root = folders.find(dir => allowed(dir, file));
      if (!root) {
        skipped.unavailable++;
        continue;
      }
      // Check each component before following Windows junctions or symlinks.
      let currentPath = root;
      for (const component of path.relative(root, file).split(path.sep)) {
        currentPath = path.join(currentPath, component);
        if ((await lstat(currentPath)).isSymbolicLink()) throw new Error("Linked path");
      }
      const canonical = await realpath(file);
      if (!local(canonical) || !allowed(await realpath(root), canonical)) {
        skipped.unavailable++;
        continue;
      }
      const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
      if (seen.has(key)) continue;
      if (seen.size >= MAX_FILES) {
        skipped.unavailable++;
        continue;
      }
      const before = await stat(canonical);
      if (!before.isFile() || !before.size || before.nlink !== 1) {
        skipped.unavailable++;
        continue;
      }
      if (before.size > MAX_BYTES) {
        skipped.large++;
        continue;
      }
      handle = await open(canonical, "r");
      const current = await handle.stat();
      if (current.ino !== before.ino || current.dev !== before.dev || current.size !== before.size ||
          current.nlink !== 1 || !current.isFile()) {
        skipped.unavailable++;
        continue;
      }
      const buffer = Buffer.alloc(current.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) throw new Error("File changed during read");
        offset += bytesRead;
      }
      seen.add(key);
      try {
        await send(path.basename(canonical), buffer);
      } catch {
        skipped.failed++;
      }
    } catch {
      skipped.unavailable++;
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return skipped;
}
