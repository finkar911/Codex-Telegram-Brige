import { randomBytes } from "node:crypto";
import { inlineKeyboard, emptyKeyboard } from "./telegram.js";
import { redact } from "./ui.js";

export class DesktopRequests {
  constructor(bot) {
    this.bot = bot;
    this.pending = new Map();
    this.messages = new Map();
  }

  label(ru, en) {
    return this.bot.language === "ru" ? ru : en;
  }

  async handle(request, signal) {
    const permission = request.kind === "permission";
    if (!permission && request.kind !== "question") return null;
    if (signal.aborted || !this.bot.isNotificationEnabled(permission ? "permissions" : "questions")) return null;
    const token = randomBytes(12).toString("hex");
    const button = (text, action) => ({ text, data: "desk:" + token + ":" + action });
    const rows = [];
    let body;
    if (permission) {
      // Render the complete request in plain text, including all arguments.
      const info = JSON.stringify({ cwd: request.cwd, tool: request.tool, input: request.input }, null, 2);
      if (info.length > 3500 || redact(info, this.bot.secrets) !== info) return null;
      body = this.label("🔐 Разрешение Codex", "🔐 Codex permission") +
        "\n" + request.session + "\n" + info;
      rows.push([button(this.label("✅ Разрешить один раз", "✅ Allow once"), "allow"),
        button(this.label("❌ Отклонить", "❌ Deny"), "deny")]);
    } else {
      body = [this.label("❓ Вопрос Codex", "❓ Codex question"), request.context,
        request.question, ...request.options.map((s, i) => (i + 1) + ". " + s)].filter(Boolean).join("\n");
      request.options.forEach((s, i) => rows.push([button((i + 1) + ". " + s, String(i))]));
      rows.push([button(this.label("✍ Свой ответ", "✍ Type answer"), "type")]);
    }
    rows.push([button(this.label("🖥 Ответить в Desktop", "🖥 Answer in Desktop"), "desktop")]);
    const footer = this.label("До 5 минут, затем ответ в Desktop.", "Up to 5 minutes, then respond in Desktop.");
    const sent = await this.bot.send(body + "\n\n" + footer + "\n[CTB:" + token + "]", inlineKeyboard(rows));
    const messageID = sent.message_id;
    const removeButtons = () => this.bot.tg.editMessageReplyMarkup(this.bot.chat(), messageID, emptyKeyboard()).catch(() => {});
    if (signal.aborted) {
      removeButtons();
      return null;
    }
    return new Promise(resolve => {
      const finish = value => {
        if (!this.pending.delete(token)) return;
        signal.removeEventListener("abort", cancel);
        for (const [id, key] of this.messages) if (key === token) this.messages.delete(id);
        removeButtons();
        resolve(value);
      };
      const cancel = () => finish(null);
      this.pending.set(token, { request, messageID, finish });
      this.messages.set(messageID, token);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  async callback(callback, token, action) {
    const entry = this.pending.get(token);
    const stale = this.label("Запрос закрыт", "Request expired");
    if (!entry || entry.messageID !== callback.message?.message_id) return this.bot.safeAnswer(callback.id, stale);
    const { request, finish } = entry;
    if (action === "desktop") finish(null);
    else if (request.kind === "permission") {
      if (!["allow", "deny"].includes(action)) return this.bot.safeAnswer(callback.id, stale);
      finish({ behavior: action });
    } else if (action === "type") {
      await this.bot.safeAnswer(callback.id);
      const prompt = this.label("Ответьте на это сообщение", "Reply to this message");
      const sent = await this.bot.send(prompt + "\n" + request.question + "\n[CTB:" + token + "]", null,
        { forceReply: prompt, replyTo: entry.messageID });
      if (this.pending.has(token)) this.messages.set(sent.message_id, token);
      return;
    } else {
      if (!/^[0-7]$/.test(action) || !request.options[action]) return this.bot.safeAnswer(callback.id, stale);
      finish({ text: request.options[action] });
    }
    await this.bot.safeAnswer(callback.id, this.label("Ответ принят", "Answer received"));
  }

  async reply(message) {
    const ref = message.reply_to_message;
    if (!ref) return false;
    const entry = this.pending.get(this.messages.get(ref.message_id));
    if (!entry && !/\[CTB:[0-9a-f]{24}\]$/.test(ref.text || "")) return false;
    if (!entry) await this.bot.send(this.label("Запрос уже закрыт.", "Request expired."));
    else if (entry.request.kind !== "question" || !message.text?.trim()) {
      await this.bot.send(this.label("Используйте кнопки сообщения.", "Use the message buttons."));
    } else {
      entry.finish({ text: message.text.trim() });
      await this.bot.send(this.label("Ответ передан мосту Codex.", "Answer passed to the Codex bridge."));
    }
    return true;
  }
}
