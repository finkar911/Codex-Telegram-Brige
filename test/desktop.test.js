import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { install } from "../scripts/install-desktop.js";
import { credentials, listen, exchange } from "../desktop/ipc.mjs";
import { AuthGate } from "../lib/config.js";
import { Bot } from "../lib/bot.js";

async function setup(t) {
  const home = mkdtempSync(path.join(os.tmpdir(), "ctb-desktop-"));
  const dir = install(home);
  const channel = credentials(dir);
  const controller = new AbortController();
  const messages = [];
  const tg = {
    async sendMessage(id, text, options) {
      const msg = { message_id: messages.length + 1, chat: { id, type: "private" }, text, options };
      messages.push(msg);
      return msg;
    },
    async answerCallbackQuery() {},
    async editMessageReplyMarkup() {},
  };
  const bot = new Bot({ tg, auth: new AuthGate({ ownerId: 7 }), config: { ownerId: 7 } });
  await listen(channel, (req, signal) => bot.desktop.handle(req, signal), controller.signal);
  t.after(() => controller.abort());
  function run(name) {
    const child = spawn(process.execPath, [path.join(dir, name)], { windowsHide: true });
    t.after(() => child.kill());
    return child;
  }
  async function message(n = 0) {
    for (let i = 0; i < 150 && !messages[n]; i++) await sleep(20);
    assert.ok(messages[n], "Telegram message " + n);
    return messages[n];
  }
  function click(msg, index, owner = 7) {
    const data = msg.options.keyboard.inline_keyboard.flat()[index].callback_data;
    return bot.handleUpdate({ callback_query: { from: { id: owner }, message: msg, id: "cb", data } });
  }
  return { bot, run, message, click, channel, home, messages };
}

const permission = { hook_event_name: "PermissionRequest", session_id: "abc", cwd: "demo",
  tool_name: "Bash", tool_input: { command: "node --version" } };

test("installed hook authorizes only the owner and supports deny and Desktop fallback", async t => {
  const { run, message, click, bot, home } = await setup(t);
  install(home);
  const hooks = JSON.parse(readFileSync(path.join(home, "hooks.json")));
  assert.equal(hooks.hooks.PermissionRequest.length, 1);
  for (const [index, behavior] of ["allow", "deny", null].entries()) {
    const child = run("permission.mjs");
    const result = once(child.stdout, "data");
    child.stdin.end(JSON.stringify(permission));
    const msg = await message(index);
    await click(msg, 0, 8);
    assert.equal(bot.desktop.pending.size, 1);
    await click(msg, index);
    assert.deepEqual(JSON.parse((await result)[0].toString()), behavior ? {
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior } },
    } : {});
    assert.equal(bot.desktop.pending.size, 0);
    await click(msg, 0);
  }
});

test("MCP returns selected options and typed replies to their respective calls", async t => {
  const { run, message, click, bot } = await setup(t);
  const mcp = run("mcp.mjs");
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  const send = (id, method, params) => mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  const next = async () => JSON.parse((await lines.next()).value);
  send(1, "initialize", { protocolVersion: "2025-06-18" });
  assert.equal((await next()).result.protocolVersion, "2025-06-18");
  send(2, "tools/list");
  assert.equal((await next()).result.tools[0].name, "ask_telegram");
  const ask = id => send(id, "tools/call", { name: "ask_telegram", arguments: { question: "Test?", options: ["Да"] } });
  ask(3);
  const first = await message();
  ask(4);
  await click(await message(1), 0);
  const choice = await next();
  assert.equal(choice.id, 4);
  assert.equal(choice.result.content[0].text, "Да");
  await click(first, 1);
  const reply = { from: { id: 7 }, chat: first.chat, reply_to_message: await message(2), text: "Свой ответ" };
  await bot.handleUpdate({ message: reply });
  const typed = await next();
  assert.equal(typed.id, 3);
  assert.equal(typed.result.content[0].text, reply.text);
  await bot.handleUpdate({ message: reply });
  assert.equal(bot.desktop.pending.size, 0);
});

test("timeout releases requests, unauthenticated messages are ignored", async t => {
  const { channel, bot, messages } = await setup(t);
  const question = { kind: "question", question: "Test", options: [] };
  assert.equal(await exchange(question, { ...channel, key: Buffer.alloc(32) }), null);
  assert.equal(messages.length, 0);
  assert.equal(await exchange(question, channel, null, 100), null);
  await sleep(50);
  assert.equal(bot.desktop.pending.size, 0);
});

test("hook falls back without forwarding secrets", async t => {
  const { run, messages } = await setup(t);
  const child = run("permission.mjs");
  const result = once(child.stdout, "data");
  child.stdin.end(JSON.stringify({ ...permission, tool_input: { command: "cat .env" } }));
  assert.deepEqual(JSON.parse((await result)[0].toString()), {});
  assert.equal(messages.length, 0);
});
