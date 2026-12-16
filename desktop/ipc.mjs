import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export function credentials(dir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "telegram-bridge")) {
  const key = readFileSync(path.join(dir, "ipc.key"));
  if (key.length !== 32) throw new Error("Invalid Desktop bridge key");
  const name = "codex-telegram-" + createHash("sha256").update(key).digest("hex").slice(0, 32);
  return { key, address: process.platform === "win32" ? "\\\\.\\pipe\\" + name : path.join(dir, name + ".sock") };
}

// One authenticated request and response per connection. Bind the response to
// this request's random IV, so an old approval cannot answer another prompt.
function encode(key, value, context) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(context);
  const body = cipher.update(JSON.stringify(value), "utf8");
  const line = Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString("base64");
  return { line: line + "\n", nonce };
}

const requestContext = Buffer.from("desktop-request");
function read(socket, key, context, callback) {
  let buffer = "";
  socket.setEncoding("ascii");
  socket.on("data", function collect(chunk) {
    buffer += chunk;
    if (buffer.length > 65536) return socket.destroy();
    if (!buffer.includes("\n")) return;
    socket.off("data", collect);
    try {
      const bytes = Buffer.from(buffer, "base64");
      const nonce = bytes.subarray(0, 12);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(context);
      decipher.setAuthTag(bytes.subarray(-16));
      const raw = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
      callback(JSON.parse(raw.toString()), nonce);
    } catch {
      socket.destroy();
    }
  });
}

export function exchange(request, { key, address }, signal, timeout = 300000) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const packet = encode(key, request, requestContext);
    const socket = net.connect(address);
    const abort = () => socket.destroy();
    const timer = setTimeout(abort, timeout);
    signal?.addEventListener("abort", abort, { once: true });
    socket.on("error", abort);
    socket.once("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      resolve(null);
    });
    read(socket, key, packet.nonce, result => {
      resolve(result);
      socket.destroy();
    });
    socket.write(packet.line);
  });
}

export async function listen({ key, address }, handle, signal, timeout = 295000) {
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    const controller = new AbortController();
    const timer = setTimeout(() => socket.destroy(), timeout);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(timer);
      sockets.delete(socket);
      controller.abort();
    });
    read(socket, key, requestContext, (request, nonce) => {
      Promise.resolve().then(() => handle(request, controller.signal)).then(result => {
        if (!socket.destroyed) socket.end(encode(key, result ?? null, nonce).line);
      }).catch(() => socket.destroy());
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, resolve);
  });
  const close = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  if (signal.aborted) close();
  else signal.addEventListener("abort", close, { once: true });
  return server;
}
