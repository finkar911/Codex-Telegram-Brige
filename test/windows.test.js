import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

test("Windows package: install, restart after crash, update, optional login and stop", {
  skip: process.platform !== "win32", timeout: 90000,
}, async t => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "ctb test-"));
  const src = path.join(temp, "Новый пакет");
  const home = path.join(temp, "codex");
  const base = path.join(temp, "CodexTelegramBridge");
  const file = path.join(temp, "telegram.env");
  const root = path.dirname(import.meta.dirname);
  fs.mkdirSync(src);
  for (const name of fs.readdirSync(root)) {
    if (["lib", "scripts", "desktop", "package.json", "README.md", "Install.md", "LICENSE", ".env.example"].includes(name) || name.endsWith(".bat"))
      fs.cpSync(path.join(root, name), path.join(src, name), { recursive: true });
  }
  // Exercise the real shortcut code only inside the temporary profile.
  const script = path.join(src, "scripts", "windows.ps1");
  const original = fs.readFileSync(script, "utf8");
  const redirected = original.replace("([Environment]::GetFolderPath('Startup'))", "$env:LOCALAPPDATA");
  assert.notEqual(redirected, original);
  fs.writeFileSync(script, redirected);
  const link = path.join(temp, "Codex Telegram Bridge.lnk");
  const stub = path.join(src, "bridge.js");
  fs.writeFileSync(stub, [
    "import fs from 'node:fs';",
    "if (process.argv.includes('--check')) process.exit(0);",
    "setInterval(() => {",
    " if (fs.existsSync(process.env.CTB_STOP_FILE)) process.exit(0);",
    " if (fs.existsSync('../crash')) { fs.unlinkSync('../crash'); process.exit(7); }",
    "}, 100);",
  ].join("\n"));
  const settings = "# keep\nTELEGRAM_BOT_TOKEN=1:fake\nTELEGRAM_OWNER_ID=100\nTELEGRAM_PIN=1234\n";
  fs.writeFileSync(file, settings);
  const env = { ...process.env, LOCALAPPDATA: temp, CODEX_HOME: home, TELEGRAM_ENV_FILE: file };
  const run = action => {
    // Windows PowerShell may pass inherited pipe handles to the background worker.
    const log = path.join(temp, action + ".log");
    const fd = fs.openSync(log, "w");
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive",
        "-ExecutionPolicy", "Bypass", "-File", script, "-Action", action, "-Voice", "no"],
        { env, windowsHide: true, timeout: 25000, stdio: ["ignore", fd, fd] });
    } catch (error) {
      throw new Error(fs.readFileSync(log, "utf8"), { cause: error });
    } finally { fs.closeSync(fd); }
  };
  const pid = () => {
    try { return Number(fs.readFileSync(path.join(base, "worker.pid"), "utf8")); } catch { return 0; }
  };
  t.after(() => {
    run("stop");
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  run("install");
  const checkGuide = () => assert.deepEqual(fs.readFileSync(path.join(base, "app", "Install.md")),
    fs.readFileSync(path.join(src, "Install.md")));
  checkGuide();
  assert.ok(!fs.existsSync(link));
  const key = path.join(home, "telegram-bridge", "ipc.key");
  const originalKey = fs.readFileSync(key);
  const first = pid();
  assert.ok(first);
  run("start");
  assert.equal(pid(), first);
  fs.writeFileSync(path.join(base, "crash"), "");
  for (let i=0; i<100 && (!pid() || pid() === first); i++) await sleep(100);
  const second = pid();
  assert.ok(second && second !== first);
  run("autostart-on");
  assert.ok(fs.existsSync(link));
  fs.appendFileSync(stub, "\n// updated");
  fs.appendFileSync(path.join(src, "Install.md"), "\nUpdated guide\n");
  run("update");
  checkGuide();
  assert.ok(pid() && pid() !== second);
  assert.match(fs.readFileSync(path.join(base, "app", "bridge.js"), "utf8"), /updated/);
  assert.deepEqual(fs.readFileSync(key), originalKey);
  assert.equal(fs.readFileSync(file, "utf8"), settings);
  assert.ok(fs.existsSync(link));
  // A failure after the swap restores both the previous files and running state.
  fs.writeFileSync(path.join(src, "scripts", "install-desktop.js"), "process.exit(1);");
  assert.throws(() => run("update"));
  assert.ok(pid());
  assert.deepEqual(fs.readFileSync(key), originalKey);
  fs.copyFileSync(path.join(root, "scripts", "install-desktop.js"), path.join(src, "scripts", "install-desktop.js"));
  run("autostart-off");
  assert.ok(!fs.existsSync(link));
  run("stop");
  assert.equal(pid(), 0);
  run("update");
  assert.equal(pid(), 0);
  assert.ok(!fs.existsSync(link));
});
