import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

export function install(home) {
  const dir = path.join(home, "telegram-bridge");
  const config = path.join(home, "config.toml");
  const agents = path.join(home, "AGENTS.md");
  const hooksFile = path.join(home, "hooks.json");
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "") : "";
  const toml = read(config);
  const hooks = JSON.parse(read(hooksFile) || '{"hooks":{}}');
  const instructions = read(agents);
  const slash = file => file.replaceAll("\\", "/");
  const node = slash(process.execPath);
  const short = node.replace(/^C:\/Program Files\//i, "C:/PROGRA~1/");
  const exe = fs.existsSync(short) && fs.realpathSync.native(short) === fs.realpathSync.native(node)
    ? short : node;
  const quote = value => '"' + slash(value) + '"';
  const cmd = (/\s/.test(exe) ? quote(exe) : exe) + " " + quote(path.join(dir, "permission.mjs"));
  const marker = "# Codex Telegram Bridge";
  const section = `${marker}
[mcp_servers.telegram_bridge]
command = ${JSON.stringify(node)}
args = [${JSON.stringify(slash(path.join(dir, "mcp.mjs")))}]
tool_timeout_sec = 315
`;
  if (!toml.includes(marker) && /\[mcp_servers\.telegram_bridge\b/.test(toml)) {
    throw new Error("Existing telegram_bridge registration, inspect config.toml");
  }
  const policy = `## Telegram clarifications

When a clarification is necessary, prefer the telegram_bridge MCP tool
ask_telegram for a short non-sensitive question. Include a short project
label and useful choices when appropriate. If unavailable, cancelled or
unanswered, ask in Desktop. Never send secrets, credentials or sensitive
project content through this tool. Never use it to authorize an operation.
Use the normal Codex permission flow for approvals.
`;
  const permissions = hooks.hooks.PermissionRequest ??= [];
  const existing = permissions.some(group => group.hooks.some(h => h.command === cmd));
  if (!existing) permissions.push({ matcher: ".*", hooks: [{
    type: "command", command: cmd, timeout: 310, statusMessage: "Telegram · Codex permission",
  }] });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = path.join(dir, "ipc.key");
  if (!fs.existsSync(key)) fs.writeFileSync(key, randomBytes(32), { flag: "wx", mode: 0o600 });
  if (fs.statSync(key).size !== 32) throw new Error("Invalid key");
  const backup = path.join(dir, "backup-" + Date.now());
  function save(file, content) {
    if (fs.existsSync(file)) {
      if (fs.readFileSync(file).equals(Buffer.from(content))) return;
      fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
      fs.copyFileSync(file, path.join(backup, path.basename(file)), fs.constants.COPYFILE_EXCL);
    }
    fs.writeFileSync(file, content, { mode: 0o600 });
  }
  for (const name of ["ipc.mjs", "mcp.mjs", "permission.mjs"]) {
    save(path.join(dir, name), fs.readFileSync(new URL("../desktop/" + name, import.meta.url)));
  }
  if (!toml.includes(marker)) save(config, toml + "\n\n" + section);
  if (!existing) save(hooksFile, JSON.stringify(hooks, null, 2) + "\n");
  if (!instructions.includes("## Telegram clarifications")) save(agents, instructions + "\n\n" + policy);
  if (fs.existsSync(backup)) console.log("Backups:", backup);
  return dir;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log("Desktop integration:", install(process.env.CODEX_HOME || path.join(os.homedir(), ".codex")));
}
