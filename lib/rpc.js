import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export class AppServer {
  constructor({ bin = "codex", proxy = false } = {}) {
    this.bin = bin;
    this.args = ["app-server", ...(proxy ? ["proxy"] : [])];
    this.pending = new Map();
    this.seq = 0;
  }

  async connect() {
    if (this.ready) return this.ready;
    const env = { ...process.env, CODEX_TELEGRAM_WRITER: "1" };
    for (const key of Object.keys(env)) {
      if (/^TELEGRAM_/i.test(key)) delete env[key];
    }
    const child = spawn(this.bin, this.args, {
      env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    const fail = (error) => {
      if (this.child === child) this.close(error);
    };
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("exit", (code) => fail(new Error("Codex app-server exited: " + code)));
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (child !== this.child) return;
      try {
        const msg = JSON.parse(line);
        if (msg.method) this.onMessage?.(msg);
        else this.pending.get(msg.id)?.(msg);
      } catch (error) {
        fail(error);
      }
    });
    this.ready = this.request("initialize", {
      clientInfo: { name: "telegram_bridge", title: "Telegram Bridge", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    }).then((result) => {
      if (child !== this.child) throw new Error("Disconnected");
      this.send({ method: "initialized" });
      return result;
    }).catch((error) => {
      fail(error);
      throw error;
    });
    return this.ready;
  }

  send(message) {
    if (!this.child) throw new Error("Codex disconnected");
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  async call(method, params = {}) {
    await this.connect();
    return this.request(method, params);
  }

  request(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(method + " timed out"));
      }, 45000);
      const finish = ({ result, error }) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(new Error(method + ": " + error.message));
        else resolve(result);
      };
      this.pending.set(id, finish);
      try {
        this.send({ method, id, params });
      } catch (error) {
        finish({ error });
      }
    });
  }

  close(error = new Error("Codex disconnected")) {
    const child = this.child;
    this.child = this.ready = null;
    child?.stdin.destroy();
    child?.stdout.destroy();
    child?.kill();
    for (const finish of this.pending.values()) finish({ error });
    this.onClose?.(error);
  }
}
