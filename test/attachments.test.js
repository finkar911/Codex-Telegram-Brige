import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, truncate, symlink } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { deliverFiles, linkedFiles, splitReply } from "../lib/attachments.js";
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
  await writeFile(path.join(outside, "file.pdf"), "not for chat");
  await symlink(outside, path.join(directory, "link"), "junction");
  for (const file of ["a.pdf", "b.MD", "secret.pdf", ".env.md", "private.key.md", "big.pdf"]) {
    await writeFile(path.join(directory, file), file);
  }
  await truncate(path.join(directory, "big.pdf"), 50000001);
  const sent = [];
  const skipped = await deliverFiles({
    directory, paths: ["a.pdf", "./a.pdf", "secret.pdf", ".env.md", "private.key.md", "big.pdf",
      "link/file.pdf", "../private/file.pdf", "missing.pdf", "b.MD"],
    send: async name => {
      if (name === "a.pdf") throw new Error("offline");
      sent.push(name);
    },
  });
  assert.deepEqual(skipped, { unavailable: 6, large: 1, failed: 1 });
  assert.deepEqual(sent, ["b.MD"]);
});

test("completed turn sends original binary documents in reply without a Markdown copy", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ctb-turn-"));
  const bytes = Buffer.from([0, 0xff, 5, 0x80, 31]);
  for (const file of ["итог 1.PDF", "chart.png", "итог.md", "diagram.JPEG", "old.md", "input.md"]) {
    await writeFile(path.join(directory, file), bytes);
  }
  const rpc = {
    async call(method) {
      assert.equal(method, "thread/turns/list");
      return { data: [
        { id: "next", items: [{ type: "agentMessage", text: "[old](old.md)" }] },
        { id: "done", items: [
          { type: "userMessage", id: "u", content: [] },
          { type: "agentMessage", phase: "commentary", text: "[old](old.md)" },
          { type: "imageGeneration", savedPath: path.join(directory, "chart.png") },
          { type: "agentMessage", id: "a", phase: "final_answer",
            text: "![drawing](diagram.JPEG) [Итог](итог%201.PDF) [дубль](./итог%201.PDF) [md](итог.md) [image](chart.png) [repo](./)" },
        ], metadata: { data: [{ sourceItemId: "u", record: { type: "attachment", path: "input.md" } }] } },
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
  assert.deepEqual(documents.map(d => d.get("document").name), ["diagram.JPEG", "итог 1.PDF", "итог.md", "chart.png"]);
  for (const form of documents) {
    assert.equal(form.get("reply_to_message_id"), "23");
    assert.equal(form.get("chat_id"), "7");
    assert.equal(form.get("document").type, "application/octet-stream");
    assert.deepEqual(Buffer.from(await form.get("document").arrayBuffer()), bytes);
  }
  bot.config.sendFiles = false;
  bot.finishedAt.clear();
  await bot.handleFinish("s", "succeeded", null, "done");
  assert.equal(documents.length, 4);
});

test("links to repositories and changed source files do not count toward the attachment limit", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ctb-project-"));
  await writeFile(path.join(directory, "report.PdF"), "pdf");
  await writeFile(path.join(directory, "plan.Md"), "md");
  const paths = [directory, "repo/", "image.psd", "draft.pdf.zip",
    ...Array.from({ length: 20 }, (_, i) => i + ".js"), "report.PdF", "plan.Md"];
  const names = [];
  const skipped = await deliverFiles({ directory, paths, send: name => names.push(name) });
  assert.deepEqual(names, ["report.PdF", "plan.Md"]);
  assert.deepEqual(skipped, { unavailable: 0, large: 0, failed: 0 });
});

test("download block is removed without hiding inline descriptions, external links or code", () => {
  const { paths, preview } = splitReply([
    "Сохранено. См. [расчёт](report.pdf) и [сайт](https://example.org/a.pdf).",
    "`[пример](demo.pdf)`", "", "[📄 Скачать спецификацию PDF](C:/Reports/Заказ (1).pdf)",
    "- ![Чертёж](chart.png)", "",
  ].join("\n"));
  assert.deepEqual(paths, ["report.pdf", "C:/Reports/Заказ (1).pdf", "chart.png"]);
  assert.equal(preview, "Сохранено. См. расчёт и [сайт](https://example.org/a.pdf).\n`[пример](demo.pdf)`");
});

test("bot removes the download line and still sends the actual PDF as a reply", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "ctb-pdf-"));
  await writeFile(path.join(directory, "order.pdf"), "PDF");
  const messages = [], documents = [];
  const tg = {
    sendMessage: async (_, text) => { messages.push(text); return { message_id: 14 }; },
    sendDocument: async (_, name, bytes, opts) => documents.push({ name, replyTo: opts.replyTo }),
  };
  const oc = {
    messages: async () => [{ type: "assistant", text: "Готово.\n\n[📄 Скачать PDF](order.pdf)" }],
    activeSessions: async () => ({}),
  };
  const bot = new Bot({ tg, oc, config: { ownerId: 7 }, state: { attachFullResult: "auto" } });
  bot.contextFor = async () => ({ session: { id: "s", title: "Test", location: { directory } }, projectName: "Demo" });
  await bot.handleFinish("s", "succeeded", null, "done");
  assert.match(messages[0], /Готово/);
  assert.doesNotMatch(messages[0], /Скачать|order.pdf/);
  assert.deepEqual(documents, [{ name: "order.pdf", replyTo: 14 }]);
  bot.config.sendFiles = false;
  bot.finishedAt.clear();
  await bot.handleFinish("s", "succeeded", null, "done");
  assert.match(messages[1], /order.pdf/);
});
