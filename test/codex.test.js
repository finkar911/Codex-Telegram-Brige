import test from "node:test";
import assert from "node:assert/strict";
import { CodexClient } from "../lib/codex.js";
import { permissionKeyboard } from "../lib/ui.js";

function setup(call = async () => ({})) {
  const events = [], replies = [];
  const rpc = { call, send: message => replies.push(message), close() {} };
  const client = new CodexClient({ proxy: true }, rpc);
  client.listener = event => events.push(event);
  return { client, events, replies };
}

test("Desktop scan skips history, recognizes unfinished turns and reports completion once", async () => {
  const thread = { id: "desktop", originator: "Codex Desktop" };
  let turn = { id: "a", startedAt: 1, status: "completed", completedAt: 2 };
  const { client, events } = setup(async method => ({
    data: method === "thread/list" ? [thread] : [turn],
  }));
  await client.scan();
  assert.equal(events.length, 0);
  turn = { id: "b", startedAt: 3, completedAt: null, status: "interrupted" };
  await client.scan();
  assert.ok((await client.activeSessions()).desktop);
  await assert.rejects(client.prompt("desktop", "hello"), { code: "BUSY" });
  turn = { ...turn, status: "completed", completedAt: 5 };
  await client.scan();
  await client.scan();
  await client.events;
  assert.deepEqual(events.map(e => e.type), ["session.execution.started", "session.execution.succeeded"]);
  assert.deepEqual(await client.activeSessions(), {});
});

test("writer conflict never starts another turn or silently queues a duplicate", async () => {
  const calls = [];
  const { client } = setup(async method => {
    calls.push(method);
    if (method === "thread/resume") throw new Error("already has an active writer");
    return { data: [] };
  });
  await assert.rejects(client.prompt("desktop", "hello"), { code: "WRITER_LOCKED" });
  assert.deepEqual(calls, ["thread/turns/list", "thread/resume"]);
});

test("model, reasoning effort and images are passed to turn/start", async () => {
  const calls = [];
  const { client } = setup(async (method, p) => {
    calls.push([method, p]);
    if (method === "thread/start") return { thread: { id: "t", cwd: "C:/demo" } };
    if (method === "turn/start") return { turn: { id: "turn", status: "inProgress" } };
    return {};
  });
  await client.createSession({ directory: "C:/demo", title: "Test" });
  await client.switchModel("t", { id: "m", variant: "high" });
  const uri = "data:image/jpeg;base64,QQ==";
  await client.prompt("t", "look", [{ uri }]);
  assert.deepEqual(calls[1], ["turn/start", {
    threadId: "t", model: "m", effort: "high",
    input: [{ type: "text", text: "look", text_elements: [] }, { type: "image", url: uri }],
  }]);
  assert.equal(calls[2][0], "thread/name/set");
});

test("form responses preserve Codex IDs and cannot be replayed", async () => {
  const { client, events, replies } = setup();
  const questions = [{ id: "x", question: "Choose", options: [{ label: "a" }] }];
  client.receive({ id: 0, method: "item/tool/requestUserInput", params: { threadId: "t", questions } });
  await client.events;
  const { form } = events[0].data;
  assert.equal(form.fields[0].options[0].value, "a");
  client.replyForm("t", form.id, { q0: "a" });
  assert.deepEqual(replies, [{ id: 0, result: { answers: { x: { answers: ["a"] } } } }]);
  assert.throws(() => client.replyForm("t", form.id, {}), { status: 409 });
});

test("approval choices respect server restrictions and session boundaries", async () => {
  const { client, events, replies } = setup();
  const availableDecisions = ["accept", "cancel"];
  client.receive({ id: "req", method: "item/commandExecution/requestApproval",
    params: { threadId: "t", command: "test", availableDecisions } });
  await client.events;
  const { id, decisions } = events[0].data;
  assert.doesNotMatch(JSON.stringify(permissionKeyboard(id, "ru", decisions)), /:always/);
  assert.throws(() => client.replyPermission("wrong", id, "once"), { status: 409 });
  assert.throws(() => client.replyPermission("t", id, "always"));
  client.replyPermission("t", id, "reject");
  assert.deepEqual(replies, [{ id: "req", result: { decision: "cancel" } }]);
});

test("Codex turns and queued recordings use native audio input without storing a document", async () => {
  const requests = [];
  const { client } = setup(async (method, p) => {
    if (method === "thread/start") return { thread: { id: "s", cwd: "C:/demo" } };
    if (method === "turn/start" || method === "thread/queue/add") requests.push(p.input);
    return { turn: { id: "turn", status: "inProgress" }, queuedSubmission: {} };
  });
  const url = "data:audio/ogg;base64,T2dnUw==";
  const files = [{ kind: "audio", uri: url }];
  await client.createSession({ directory: "C:/demo", title: "Test" });
  await client.prompt("s", "listen", files);
  await client.queue("s", "listen", files);
  assert.equal(requests.length, 2);
  for (const input of requests) assert.deepEqual(input, [
    { type: "text", text: "listen", text_elements: [] },
    { type: "audio", url },
  ]);
});

test("text-only models receive an intact local file and readable speech instead of native audio", async () => {
  const { mkdtemp, readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "ctb-audio-"));
  const { client } = setup(async (method, params) => {
    assert.equal(method, "thread/queue/add");
    assert.equal(params.input.length, 1);
    const [item] = params.input;
    assert.equal(item.type, "text");
    assert.match(item.text, /Проверь код/);
    const path = item.text.match(/Attached local file: (.+)/)[1];
    assert.match(path, /upload-memo\.ogg$/);
    assert.equal((await readFile(path)).toString(), "OggS");
    return { queuedSubmission: {} };
  });
  client.config.stateFile = join(dir, "state.json");
  await client.queue("s", "Voice request", [{
    kind: "file", uri: "data:audio/ogg;base64,T2dnUw==", name: "memo.ogg", transcript: "Проверь код",
  }]);
});

test("stale running status is refreshed before resuming a completed Desktop thread", async () => {
  const calls = [];
  const { client } = setup(async method => {
    calls.push(method);
    if (method === "thread/turns/list") return { data: [{ id: "old", status: "completed", completedAt: 2, startedAt: 1 }] };
    if (method === "thread/resume") return { thread: { status: { type: "idle" } } };
    if (method === "turn/start") return { turn: { id: "new", startedAt: 3, status: "inProgress" } };
    throw new Error(method);
  });
  client.observe("desktop", { id: "old", startedAt: 1, status: "interrupted", completedAt: null }, true);
  await client.prompt("desktop", "test");
  assert.deepEqual(calls, ["thread/turns/list", "thread/resume", "turn/start"]);
  assert.equal(client.last.get("desktop").id, "new");
});

test("Desktop detects appended turns with frozen timestamps and periodically rechecks unchanged files", async () => {
  const { mkdtemp, writeFile, appendFile, utimes } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "ctb-scan-"));
  const path = join(dir, "rollout.jsonl");
  const thread = { id: "desktop", originator: "Codex Desktop", path, updatedAt: 123 };
  await writeFile(path, "initial\n");
  await utimes(path, 123, 123);
  let turn = { id: "a", startedAt: 123, completedAt: 125, status: "completed" };
  let reads = 0;
  const { client, events } = setup(async method => {
    if (method === "thread/list") return { data: [thread] };
    reads++;
    return { data: [turn] };
  });
  await client.scan();
  await client.scan();
  assert.equal(reads, 1);
  turn = { ...turn, id: "b", startedAt: 140, completedAt: 205 };
  await appendFile(path, "finished\n");
  await utimes(path, 123, 123);
  await client.scan();
  await client.scan();
  await client.events;
  assert.equal(reads, 2);
  assert.equal(events.at(-1).data.durationMs, 65000);
  turn = { ...turn, id: "c", startedAt: 220, completedAt: 222 };
  client.last.get(thread.id).checkedAt -= 31000;
  await client.scan();
  client.last.get(thread.id).checkedAt -= 31000;
  await client.scan();
  await client.events;
  assert.deepEqual(events.filter(e => e.type === "session.execution.succeeded").map(e => e.data.turnId), ["b", "c"]);
});

test("only exact direct and queued Telegram turns qualify as replies", async () => {
  let queued;
  const { client } = setup(async (method, p) => {
    if (method === "thread/start") return { thread: { id: "chat", cwd: "C:/demo" } };
    if (method === "turn/start") return { turn: { id: "direct", status: "inProgress" } };
    if (method === "thread/queue/add") {
      queued = p.clientUserMessageId;
      return { queuedSubmission: { clientUserMessageId: queued } };
    }
    if (method === "thread/turns/list") return { data: [
      { id: "desktop", items: [{ type: "userMessage", clientId: "another" }] },
      { id: "later", items: [{ type: "userMessage", clientId: queued }] },
    ] };
    return {};
  });
  await client.createSession({ directory: "C:/demo" });
  await client.prompt("chat", "test");
  assert.equal(await client.isTelegramTurn("chat", "direct"), true);
  await client.queue("chat", "test");
  assert.equal(await client.isTelegramTurn("chat", "desktop"), false);
  assert.equal(await client.isTelegramTurn("other", "later"), false);
  assert.equal(await client.isTelegramTurn("chat", "later"), true);
  assert.equal(await client.isTelegramTurn("chat", "later"), true);
  assert.equal(await client.isTelegramTurn("chat", "desktop"), false);
});
