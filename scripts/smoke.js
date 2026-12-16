import { createServer } from "node:http";
import { once } from "node:events";
import { CodexClient } from "../lib/codex.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

const home = mkdtempSync(join(tmpdir(), "ctb-test-"));
process.env.CODEX_HOME = home;
const server = createServer((req, res) => {
  req.resume();
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const item = { type: "message", id: "msg_1", role: "assistant",
    content: [{ type: "output_text", text: "Offline test response" }] };
  for (const event of [
    { type: "response.created", response: { id: "r1" } },
    { type: "response.output_item.done", item },
    { type: "response.completed", response: { id: "r1", status: "completed", output: [item] } },
  ]) res.write("data: " + JSON.stringify(event) + "\n\n");
  res.end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
writeFileSync(join(home, "config.toml"), `
model_provider = "offline"
model = "test"
[model_providers.offline]
name = "test"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`);
const first = new CodexClient();
const second = new CodexClient();
try {
  const { id } = await first.createSession({ directory: home, title: "Test" });
  for (const client of [first, second]) {
    if (client === second) await sleep(1200);
    const events = [];
    client.listener = e => events.push(e.type);
    await client.prompt(id, "Test");
    for (let i = 0; i < 150 && client.active.has(id); i++) await sleep(100);
    await client.events;
    assert.ok(events.includes("session.execution.started"));
    assert.ok(events.includes("session.execution.succeeded"));
    assert.equal(client.last.get(id).outcome, "succeeded");
    assert.equal((await client.messages(id, { limit: 1 }))[0].text, "Offline test response");
    assert.ok((await client.sessions({ directory: home })).some(s => s.id === id));
  }
  await first.queue(id, "check");
  assert.equal((await second.rpc.call("thread/queue/list", { threadId: id })).data.length, 1);
  console.log("OK: start, resume, responses and cross-process queue");
} finally {
  first.close();
  second.close();
  server.close();
}
