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
  await assert.rejects(client.prompt("desktop", "hello"), { code: "BUSY" });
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
