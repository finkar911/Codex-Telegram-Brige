import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, truncate, symlink } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { deliverFiles, linkedFiles } from "../lib/attachments.js";
import { Bot } from "../lib/bot.js";
import { TelegramClient } from "../lib/telegram.js";
import { CodexClient } from "../lib/codex.js";

test("Markdown file targets: nested parentheses, spaces, Windows, file URI and excluded references", () => {
  const local = path.join(tmpdir(), "итог 1.pdf");
  assert.deepEqual(linkedFiles([
    "[PDF](<report (1).pdf>) ![image](./art%20work.png)",
    "[file](D:\\Demo\\итог.zip)", "[uri](" + pathToFileURL(local).href + ")",
    "[source](lib/app.js#L3) [url](https://site.test/a) [code](file.js:15)",
    "`[sample](demo.pdf)`", "```md", "[a](secret.zip)", "```",
  ].join("\n")), ["report (1).pdf", "./art work.png", "D:\\Demo\\итог.zip", local]);
});

test("paths stay within authorized roots, reject secrets, junctions and oversized files", async () => {
  const parent = await mkdtemp(path.join(tmpdir(), "ctb-files-"));
  const directory = path.join(parent, "project");
  const outside = path.join(parent, "private");
  await mkdir(directory);
  await mkdir(outside);
  await writeFile(path.join(outside, "file.txt"), "not for chat");
  await symlink(outside, path.join(directory, "link"), "junction");
  for (const file of ["a.pdf", "b.zip", "telegram.env", ".env", "private.key", "big.zip"]) {
    await writeFile(path.join(directory, file), file);
  }
  await truncate(path.join(directory, "big.zip"), 50000001);
  const sent = [];
  const skipped = await deliverFiles({
    directory, paths: ["a.pdf", "./a.pdf", "telegram.env", ".env", "private.key", "big.zip",
      "link/file.txt", "../private/file.txt", "missing", "b.zip"],
    send: async name => {
      if (name === "a.pdf") throw new Error("offline");
      sent.push(name);
    },
  });
  assert.deepEqual(skipped, { unavailable: 6, large: 1, failed: 1 });
  assert.deepEqual(sent, ["b.zip"]);
});

test("completed turn sends original binary documents in reply without a Markdown copy", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ctb-turn-"));
  const bytes = Buffer.from([0, 0xff, 5, 0x80, 31]);
  for (const file of ["итог 1.xlsx", "chart.png", "old.txt", "input.txt"]) {
    await writeFile(path.join(directory, file), bytes);
  }
  const rpc = {
    async call(method) {
      assert.equal(method, "thread/turns/list");
      return { data: [
        { id: "next", items: [{ type: "agentMessage", text: "[old](old.txt)" }] },
        { id: "done", items: [
          { type: "userMessage", id: "u", content: [] },
          { type: "agentMessage", phase: "commentary", text: "[old](old.txt)" },
          { type: "imageGeneration", savedPath: path.join(directory, "chart.png") },
          { type: "agentMessage", id: "a", phase: "final_answer",
            text: "[Итог](итог%201.xlsx) [дубль](./итог%201.xlsx)" },
        ], metadata: { data: [{ sourceItemId: "u", record: { type: "attachment", path: "input.txt" } }] } },
      ] };
    },
  };
  const oc = new CodexClient({ proxy: true }, rpc);
  const documents = [];
  const tg = new TelegramClient({
    token: "fake",
    fetchImpl: async (url, { body }) => {
      if (url.endsWith("/sendDocument")) documents.push(body);
      return Response.json({ ok: true, result: { message_id: 23 } });
    },
  });
  const bot = new Bot({ tg, oc, config: { ownerId: 7 }, state: { attachFullResult: "never" } });
  bot.contextFor = async () => ({ session: { id: "s", title: "Test", location: { directory } }, projectName: "Demo" });
  await bot.handleFinish("s", "succeeded", null, "done");
  assert.deepEqual(documents.map(d => d.get("document").name), ["итог 1.xlsx", "chart.png"]);
  for (const form of documents) {
    assert.equal(form.get("reply_to_message_id"), "23");
    assert.equal(form.get("chat_id"), "7");
    assert.equal(form.get("document").type, "application/octet-stream");
    assert.deepEqual(Buffer.from(await form.get("document").arrayBuffer()), bytes);
  }
  bot.config.sendFiles = false;
  bot.finishedAt.clear();
  await bot.handleFinish("s", "succeeded", null, "done");
  assert.equal(documents.length, 2);
});
