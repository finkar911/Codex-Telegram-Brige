import test from "node:test";
import assert from "node:assert/strict";
import {
  inlineKeyboard,
  TelegramClient,
} from "../lib/telegram.js";

test("Telegram sendMessage posts the chat id, text and keyboard", async () => {
  const calls = [];
  const client = new TelegramClient({
    token: "123:abc",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 7 } }),
        { status: 200 },
      );
    },
  });
  const keyboard = inlineKeyboard([[{ text: "Go", data: "go" }]]);
  const result = await client.sendMessage(10, "hello", { keyboard });

  assert.deepEqual(result, { message_id: 7 });
  assert.match(calls[0].url, /\/bot123:abc\/sendMessage$/);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    chat_id: 10,
    text: "hello",
    disable_web_page_preview: true,
    reply_markup: keyboard,
  });
});

test("Telegram getFile and downloadFile use the Bot API file URL", async () => {
  const calls = [];
  const client = new TelegramClient({
    token: "123:abc",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.includes("/getFile")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { file_path: "photos/x.jpg", file_size: 4 },
          }),
          { status: 200 },
        );
      }
      return new Response(Buffer.from("test"), { status: 200 });
    },
  });

  const file = await client.getFile("photo_1");
  const data = await client.downloadFile(file.file_path);

  assert.equal(file.file_path, "photos/x.jpg");
  assert.equal(data.toString("utf8"), "test");
  assert.match(
    calls[1].url,
    /\/file\/bot123:abc\/photos\/x\.jpg$/,
  );
});

test("Telegram sendDocument posts a markdown file attachment", async () => {
  const calls = [];
  const client = new TelegramClient({
    token: "123:abc",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 9 } }),
        { status: 200 },
      );
    },
  });

  const result = await client.sendDocument(
    10,
    "answer.md",
    "# Answer",
    { caption: "full answer", replyTo: 5 },
  );

  assert.deepEqual(result, { message_id: 9 });
  assert.match(calls[0].url, /\/sendDocument$/);
  assert.ok(calls[0].init.body instanceof FormData);
  assert.equal(calls[0].init.body.get("chat_id"), "10");
  assert.equal(calls[0].init.body.get("caption"), "full answer");
  assert.equal(
    calls[0].init.body.get("reply_to_message_id"),
    "5",
  );
  const document = calls[0].init.body.get("document");
  assert.equal(document.type, "text/markdown");
  assert.equal(document.name, "answer.md");
});

test("Telegram sendMessage supports a persistent reply keyboard", async () => {
  const calls = [];
  const client = new TelegramClient({
    token: "123:abc",
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 8 } }),
        { status: 200 },
      );
    },
  });
  const replyKeyboard = {
    keyboard: [[{ text: "📁 Projects" }]],
    resize_keyboard: true,
    is_persistent: true,
  };
  await client.sendMessage(10, "menu", { replyKeyboard });

  assert.deepEqual(JSON.parse(calls[0].init.body).reply_markup, replyKeyboard);
});

test("inlineKeyboard rejects callback data over 64 bytes", () => {
  assert.throws(
    () => inlineKeyboard([[{ text: "X", data: "x".repeat(65) }]]),
    /64 bytes/,
  );
});
