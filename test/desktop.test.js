import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { reviewReader } from "../lib/desktop-reviews.js";
import path from "node:path";
import os from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { install } from "../scripts/install-desktop.js";
import { credentials, listen, exchange, questionHeading, readQuestionHeading } from "../desktop/ipc.mjs";
import { AuthGate } from "../lib/config.js";
import { Bot } from "../lib/bot.js";
import { CodexClient } from "../lib/codex.js";
import { routeRequest, permissionEndpoint } from "../lib/answer-routing.js";
import { permissionPreview } from "../lib/permission-preview.js";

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
    async editMessageText(id, mid, text, options) {
      Object.assign(messages[mid - 1], { text, options });
    },
    async editMessageReplyMarkup() {},
  };
  const bot = new Bot({ tg, auth: new AuthGate({ ownerId: 7 }), config: { ownerId: 7 } });
  bot.desktop.questionKey = channel.key;
  const dismissed = [];
  await listen(channel, (req, signal) => routeRequest(bot.desktop, req, signal, req.kind === "question" ? async () => null : undefined,
    (session, linked) => permissionEndpoint(session, linked, channel),
    async marker => { dismissed.push(marker); return "dismissed"; }), controller.signal);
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
  return { bot, run, message, click, channel, home, messages, dismissed };
}

const permission = { hook_event_name: "PermissionRequest", session_id: "abc", cwd: "demo",
  tool_name: "Bash", tool_input: { command: "node --version", description: "Check Node version" } };

test("Computer Use decisions require the owner and live request and never grant permanent access", async t => {
  const { bot, messages, message, click } = await setup(t);
  const out = [];
  const client = new CodexClient({ proxy: true }, { send: value => out.push(value) });
  client.onWindowOrder = (session, signal) => bot.desktop.handle({
    kind: "computer", session, message: "Allow ChatGPT to use windoworder?",
  }, signal);
  const params = {
    threadId: "12345678-1234-1234-1234-123456789abc", turnId: "turn", serverName: "cua_repl",
    mode: "form", requestedSchema: { type: "object", properties: {} },
    message: "Разрешить ChatGPT использовать windoworder?",
  };
  const request = (id, patch) => client.receive({ id, method: "mcpServer/elicitation/request", params: { ...params, ...patch } });
  request(1);
  const first = await message();
  await click(first, 0, 9);
  await click({ ...first, message_id: 42 }, 0);
  assert.equal(out.length, 0);
  await click(first, 0);
  await click(first, 1);
  assert.deepEqual(out, [{ id: 1, result: { action: "accept", content: {}, _meta: { persist: "session" } } }]);
  request(2);
  await click(await message(1), 1);
  assert.equal(out[1].result.action, "decline");
  request(3);
  const expired = await message(2);
  client.receive({ method: "serverRequest/resolved", params: { requestId: 3 } });
  await click(expired, 0);
  assert.equal(out.length, 2);
  request(4, { message: "private content" });
  await sleep(20);
  assert.equal(messages.length, 3);
  assert.equal(out[2].error.code, -32601);
  assert.equal(client.requests.size, 0);
});

test("native WindowOrder request closes in Telegram on Desktop response and always requires confirmation", async t => {
  const { bot, messages, home, click } = await setup(t);
  const session = "12345678-1234-1234-1234-123456789abc";
  bot.getSession = async () => ({ title: "WinDraw" });
  const now = Date.now();
  const dir = path.join(home, new Date(now).toISOString().slice(0, 10).replaceAll("-", "/"));
  mkdirSync(dir, { recursive: true });
  const prefix = path.join(dir, "codex-desktop-" + session);
  const file = prefix + "-123-t0.log";
  const log = new Date(now).toISOString() + " info ";
  const line = log + "[electron-message-handler] [windows-review-request] reveal requested conversationId=" +
    session + " hostId=local method=mcpServer/elicitation/request requestId=";
  const actions = [];
  const control = async data => {
    assert.equal(data.pid, 123);
    assert.equal(data.title, "WinDraw");
    if (data.action === "inspect") return "1:2.3";
    assert.equal(data.key, "1:2.3");
    actions.push(data.action);
    return "invoked";
  };
  const stop = new AbortController();
  t.after(() => stop.abort());
  const scan = reviewReader(home, (id, event) => bot.desktop.review(id, event, control, stop.signal), now);
  appendFileSync(file, line + "4\n");
  await scan(now);
  const old = { ...messages[0] };
  assert.doesNotMatch(old.text, /WinDraw|12345678|CTB:/);
  appendFileSync(prefix + "-456-t0.log", log +
    '[host-app-server-manager] Sending server response id=4 method=mcpServer/elicitation/request response={"action":"decline"}\n');
  await scan(now);
  await click(old, 0);
  assert.equal(bot.desktop.pending.size, 0);
  assert.match(messages[0].text, /Desktop · /);
  appendFileSync(file, line + "5\n");
  await scan(now);
  await click(messages[1], 2);
  assert.deepEqual(actions, []);
  await click(messages[1], 0);
  assert.deepEqual(actions, ["always"]);
  await click(messages[1], 0);
  assert.deepEqual(actions, ["always"]);
});

test("Desktop MCP review alerts are local, complete, deduplicated and notification-only", async t => {
  const { bot, messages, home } = await setup(t);
  const session = "12345678-1234-1234-1234-123456789abc";
  bot.getSession = async id => id === session ? { title: "WinDraw" } : null;
  const dir = path.join(home, "2026/12/16");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "codex-desktop-test.log");
  const now = Date.parse("2026-12-16T15:24:22.485Z");
  const line = new Date(now).toISOString() + " info [electron-message-handler] [windows-review-request] reveal requested conversationId=" +
    session + " hostId=local method=mcpServer/elicitation/request requestId=3 wasMinimized=true";
  const scan = reviewReader(home, id => bot.desktop.review(id), now - 1000);
  appendFileSync(file, [line.replace("15:24", "15:23"), line.replace("local", "remote"),
    line.replace("mcpServer/elicitation/request", "item/fileChange/requestApproval"), line].join("\n"));
  await scan(now);
  assert.equal(messages.length, 0);
  appendFileSync(file, "\n" + line + "\n");
  await scan(now);
  await scan(now);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /WinDraw/);
  assert.doesNotMatch(messages[0].text, /requestId|wasMinimized/);
  assert.equal(messages[0].options.keyboard, undefined);
  bot.mutedSessions.add(session);
  appendFileSync(file, line.replace("requestId=3", "requestId=5") + "\n");
  await scan(now);
  assert.equal(messages.length, 1);
});

test("missing description shows the command and enables an explicit decision", async t => {
  const { bot, message, click } = await setup(t);
  const result = bot.desktop.handle({ kind: "permission", session: "abc", tool: "Bash",
    input: { command: "node --version" } }, new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  const card = await message();
  assert.match(card.text, /node --version/);
  assert.doesNotMatch(card.text, /CTB:|abc|"command"/);
  await click(card, 1);
  assert.deepEqual(await result, { behavior: "deny" });
});

test("permission previews collapse whitespace and respect the 100 character limit", () => {
  const description = "🚀".repeat(100);
  assert.equal(permissionPreview({ description, command: "hidden" }), description);
  assert.equal(permissionPreview({ description: description + "!" }), "🚀".repeat(99) + "…");
  assert.equal(permissionPreview({ text: "   a\n\n\tb " }), "a b");
});

test("long patch produces one short Telegram card with decision buttons", async t => {
  const { bot, messages, click } = await setup(t);
  const patch = "*** Begin Patch\n+" + "a".repeat(7300) + "\n*** End Patch";
  const result = bot.desktop.handle({ kind: "permission", session: "abc", tool: "apply_patch",
    input: { command: patch } }, new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text.split("\n")[1], patch.replace(/\s+/g, " ").slice(0, 99) + "…");
  assert.equal(messages[0].options.keyboard.inline_keyboard[0].length, 2);
  await click(messages[0], 1);
  assert.deepEqual(await result, { behavior: "deny" });
});

test("without an MCP channel the owner can allow, deny or defer to Codex", async t => {
  const { run, message, bot, click } = await setup(t);
  for (const [index, behavior] of ["allow", "deny", null].entries()) {
    const child = run("permission.mjs");
    const done = once(child.stdout, "data");
    child.stdin.end(JSON.stringify({ ...permission, session_id: "12345678-1234-1234-1234-123456789abc" }));
    const card = await message(index);
    assert.match(card.text, /Check Node version/);
    await click(card, index, 8);
    assert.equal(bot.desktop.pending.size, 1);
    await click(card, index);
    const result = JSON.parse((await done)[0]);
    if (behavior) assert.equal(result.hookSpecificOutput.decision.behavior, behavior);
    else assert.deepEqual(result, {});
    assert.equal(bot.desktop.pending.size, 0);
  }
});

test("installed chat permission form and Telegram settle one hook, scoped to the connected thread", async t => {
  const { run, message, click, bot, channel, dismissed } = await setup(t);
  const session = "12345678-1234-1234-1234-123456789abc";
  const mcp = run("mcp.mjs");
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  const send = obj => mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  const next = async () => JSON.parse((await lines.next()).value);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} } } } });
  await next();
  send({ id: 2, method: "tools/call", params: { name: "connect_desktop", arguments: { threadId: session } } });
  assert.equal((await next()).result.isError, true);
  send({ id: 3, method: "tools/call", params: { name: "connect_desktop", _meta: { threadId: session } } });
  assert.equal((await next()).result.isError, false);
  assert.equal(await permissionEndpoint(session.replace("1234", "abcd"), undefined, channel), null);
  const start = (overrides = {}) => {
    const child = run("permission.mjs");
    const result = once(child.stdout, "data");
    child.stdin.end(JSON.stringify({ ...permission, session_id: session, ...overrides }));
    return result.then(([data]) => JSON.parse(data));
  };
  const first = start();
  const form = await next();
  assert.equal(form.method, "elicitation/create");
  assert.match(form.params.message, /^Запрос разрешения Codex · Bash · TG-[a-f0-9]{20}\n\nCheck Node version$/);
  const old = { ...await message() };
  send({ id: form.id, result: { action: "accept", content: { decision: "Отклонить" } } });
  assert.equal((await first).hookSpecificOutput.decision.behavior, "deny");
  await click(old, 0);
  assert.equal(bot.desktop.pending.size, 0);
  const second = start({ tool_name: "mcp__telegram_bridge__connect_desktop", tool_input: {} });
  const secondForm = await next();
  assert.match(secondForm.params.message, /connect_desktop · TG-[a-f0-9]{20}\n\nБез параметров$/);
  assert.match((await message(1)).text, /connect_desktop/);
  assert.match((await message(1)).text, /demo/);
  assert.deepEqual(dismissed, []);
  const marker = secondForm.params.message.match(/TG-[a-f0-9]{20}/)[0];
  assert.ok(!form.params.message.includes(marker));
  assert.doesNotMatch((await message(1)).text, /TG-/);
  await click(await message(1), 0);
  assert.equal((await second).hookSpecificOutput.decision.behavior, "allow");
  const cancellation = await next();
  assert.equal(cancellation.method, "notifications/cancelled");
  assert.equal(cancellation.params.requestId, secondForm.id);
  assert.deepEqual(dismissed, [marker]);
  send({ id: secondForm.id, result: { action: "accept", content: { decision: "Отклонить" } } });
  const third = start({ tool_input: { command: "node --version", description: "  " } });
  const thirdForm = await next();
  assert.match(thirdForm.params.message, /TG-[a-f0-9]{20}\n\nnode --version$/);
  assert.equal(thirdForm.method, "elicitation/create");
  assert.notEqual(thirdForm.id, secondForm.id);
  send({ id: thirdForm.id, result: { action: "accept", content: { answer: "allow" } } });
  assert.deepEqual(await third, {});
  assert.equal(bot.desktop.pending.size, 0);
  const patch = "*** Begin Patch\n" + "+ строка\n".repeat(900) + "*** End Patch";
  const fourth = start({ tool_name: "apply_patch", tool_input: { patch } });
  const fourthForm = await next();
  const preview = fourthForm.params.message.split("\n\n")[1];
  assert.equal(preview, patch.replace(/\s+/g, " ").slice(0, 99).trimEnd() + "…");
  assert.match(preview, /^\*\*\* Begin Patch .*…$/);
  assert.equal((await message(3)).text.split("\n")[1], preview);
  assert.equal(fourthForm.params.requestedSchema.properties.decision.enum.length, 2);
  await click(await message(3), 1);
  assert.equal((await fourth).hookSpecificOutput.decision.behavior, "deny");
  assert.equal((await next()).params.requestId, fourthForm.id);
});

test("installed hook authorizes only the owner and supports deny and Desktop fallback", async t => {
  const { run, message, click, bot, home } = await setup(t);
  bot.state.answerMode = "telegram";
  install(home);
  const hooks = JSON.parse(readFileSync(path.join(home, "hooks.json")));
  assert.equal(hooks.hooks.PermissionRequest.length, 1);
  for (const [index, behavior] of ["allow", "deny", null].entries()) {
    const child = run("permission.mjs");
    const result = once(child.stdout, "data");
    child.stdin.end(JSON.stringify(permission));
    const msg = await message(index);
    assert.match(msg.text, /Check Node version/);
    assert.doesNotMatch(msg.text, /abc|demo|Bash|command|--version|CTB:|input/);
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

test("parallel answers cancel the other channel and respect saved mode", async t => {
  const { bot, message, click, messages } = await setup(t);
  const req = { kind: "permission", session: "s", input: permission.tool_input, tool: "Bash" };
  const controller = new AbortController();
  let answer, closed;
  const prompt = (_, signal) => new Promise(resolve => {
    answer = resolve;
    signal.addEventListener("abort", () => { closed = true; resolve(null); });
  });
  const ask = () => routeRequest(bot.desktop, req, controller.signal, prompt, undefined, async () => "absent");
  assert.equal(bot.desktop.mode, "both");
  const first = ask();
  const card = await message();
  await new Promise(resolve => setImmediate(resolve));
  answer({ behavior: "deny" });
  assert.deepEqual(await first, { behavior: "deny" });
  assert.equal(bot.desktop.pending.size, 0);
  assert.match(card.text, /Answered in Codex Desktop|Ответ получен/);
  closed = false;
  const second = ask();
  await new Promise(resolve => setImmediate(resolve));
  await click(await message(1), 0);
  assert.deepEqual(await second, { behavior: "allow" });
  assert.equal(closed, true);
  bot.state.answerMode = "desktop";
  assert.equal(await ask(), null);
  assert.equal(messages.length, 2);
  bot.state.answerMode = "telegram";
  const third = routeRequest(bot.desktop, req, controller.signal, () => assert.fail("unexpected local dialog"));
  await new Promise(resolve => setImmediate(resolve));
  await click(await message(2), 1);
  assert.deepEqual(await third, { behavior: "deny" });
});

test("question markers are unique and bound to the conversation and full question", () => {
  const key = Buffer.alloc(32, 1);
  const request = { session: "s", question: "Choose?", options: ["A", "B"], context: "Project" };
  const signed = { ...request, context: questionHeading(request, key) };
  assert.notEqual(signed.context, questionHeading(request, key));
  assert.equal(readQuestionHeading(signed, key).context, request.context);
  for (const change of [{ session: "other" }, { question: "Other?" }, { options: ["A"] },
    { context: signed.context + "!" }]) {
    assert.equal(readQuestionHeading({ ...signed, ...change }, key), null);
  }
  assert.equal(readQuestionHeading(signed, Buffer.alloc(32)), null);
});

test("MCP elicitation races Telegram and cancels the outstanding form", async t => {
  const { run, message, click, bot, dismissed } = await setup(t);
  const mcp = run("mcp.mjs");
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  const send = obj => mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  const next = async () => JSON.parse((await lines.next()).value);
  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} } } } });
  await next();
  const ask = id => send({ id, method: "tools/call", params: { name: "ask_telegram",
    arguments: { question: "Choose?", options: ["A", "B"] } } });
  ask(2);
  const form = await next();
  assert.equal(form.method, "elicitation/create");
  await message();
  send({ id: form.id, result: { action: "accept", content: { answer: "B" } } });
  assert.equal((await next()).result.content[0].text, "B");
  await sleep(50);
  assert.equal(bot.desktop.pending.size, 0);
  assert.deepEqual(dismissed, []);
  ask(3);
  const form2 = await next();
  const marker = form2.params.message.match(/^Вопрос Codex · (TQ-[a-f0-9]{40})/)[1];
  assert.doesNotMatch((await message(1)).text, /TQ-/);
  await click(await message(1), 0);
  const cancel = await next();
  assert.equal(cancel.method, "notifications/cancelled");
  assert.equal(cancel.params.requestId, form2.id);
  assert.equal((await next()).result.content[0].text, "A");
  assert.deepEqual(dismissed, [marker]);
  send({ id: 4, method: "tools/call", params: { name: "ask_telegram",
    arguments: { question: "Type?", context: "Context" } } });
  const third = await next();
  const msg = await message(2);
  assert.match(msg.text, /Context/);
  assert.doesNotMatch(msg.text, /TQ-/);
  await click(msg, 0);
  await bot.handleUpdate({ message: { from: { id: 7 }, chat: msg.chat,
    reply_to_message: await message(3), text: "Готово" } });
  assert.equal((await next()).params.requestId, third.id);
  assert.equal((await next()).result.content[0].text, "Готово");
  assert.deepEqual(dismissed, [marker, third.params.message.match(/TQ-[a-f0-9]{40}/)[0]]);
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

test("filtered permissions and legacy notices are silent and never authorize", async t => {
  const { run, messages, channel } = await setup(t);
  for (const command of ["cat .env", "x".repeat(46000), "sk-" + "x".repeat(24)]) {
    const child = run("permission.mjs");
    const result = once(child.stdout, "data");
    child.stdin.end(JSON.stringify({ ...permission, tool_input: { command } }));
    assert.deepEqual(JSON.parse((await result)[0].toString()), {});
  }
  assert.equal(await exchange({ kind: "hiddenPermission", session: "abc" }, channel), null);
  assert.equal(messages.length, 0);
});

test("muted Desktop permissions and MCP questions return control to Desktop", async t => {
  const { bot, messages, run } = await setup(t);
  bot.mutedSessions.add("abc");
  const child = run("permission.mjs");
  const answer = once(child.stdout, "data");
  child.stdin.end(JSON.stringify(permission));
  assert.deepEqual(JSON.parse((await answer)[0].toString()), {});
  const mcp = run("mcp.mjs");
  const response = once(mcp.stdout, "data");
  mcp.stdin.write(JSON.stringify({ id: 1, method: "tools/call", params: {
    name: "ask_telegram", _meta: { threadId: "abc" }, arguments: { question: "Test?" },
  } }) + "\n");
  assert.match(JSON.parse((await response)[0].toString()).result.content[0].text, /Desktop/);
  assert.equal(messages.length, 0);
});
