import { randomBytes } from "node:crypto";
import { inlineKeyboard, emptyKeyboard } from "./telegram.js";
import { redact, splitMessage } from "./ui.js";

export class DesktopRequests {
  constructor(bot) {
    this.bot = bot;
    this.pending = new Map();
    this.messages = new Map();
  }

  label(ru, en) {
    return this.bot.language === "ru" ? ru : en;
  }

  get mode() {
    const mode = this.bot.state?.answerMode;
    return ["telegram", "desktop"].includes(mode) ? mode : "both";
  }

  async review(session, event, control, shutdown) {
    if (this.mode === "desktop" || this.nativeQuestions?.has(session)) return;
    if (this.bot.mutedSessions.has(session) || !this.bot.isNotificationEnabled("permissions")) return;
    const chat = await this.bot.getSession(session).catch(() => null);
    if (event?.pid && chat?.title && !shutdown.aborted && Date.now() - event.time < 300000) {
      const target = { title: chat.title.trim(), pid: event.pid };
      const key = await control({ ...target, action: "inspect" });
      if (key && /^[0-9.:-]+$/.test(key)) {
        const remaining = Math.max(0, event.time + 300000 - Date.now());
        const signal = AbortSignal.any([shutdown, event.controller.signal, AbortSignal.timeout(remaining)]);
        if (signal.aborted) return;
        const native = async action => {
          if (signal.aborted || Date.now() - event.time > 300000) return false;
          return await control({ ...target, key, action }) === "invoked";
        };
        return this.handle({ kind: "computer", session, native,
          message: "Allow ChatGPT to use windoworder?" }, signal);
      }
    }
    const title = chat?.title?.trim().slice(0, 150) || session.slice(0, 8);
    await this.bot.send([
      this.label("🔐 Codex Desktop запросил подтверждение", "🔐 Codex Desktop requested confirmation"),
      this.label("Чат: ", "Chat: ") + title,
      this.label("Проверьте запрос в этом чате на компьютере. Ответить можно только в Codex Desktop.",
        "Check the request in this chat on your computer. Respond in Codex Desktop only."),
    ].join("\n"));
  }

  async handle(request, signal) {
    const computer = request.kind === "computer";
    const permission = request.kind === "permission" || computer;
    if (!permission && request.kind !== "question") return null;
    if (this.bot.mutedSessions.has(request.session)) return null;
    if (signal.aborted || !this.bot.isNotificationEnabled(permission ? "permissions" : "questions")) return null;
    const token = randomBytes(12).toString("hex");
    const button = (text, action) => ({ text, data: "desk:" + token + ":" + action });
    const rows = [];
    let body;
    if (computer) {
      // Only a fixed prompt for the recognized application may leave this machine.
      if (!/^[a-f0-9-]{36}$/i.test(request.session) ||
          !/^(?:Разрешить ChatGPT использовать windoworder\?|Allow ChatGPT to use windoworder\?)$/i.test(request.message)) return null;
      body = this.label("🔐 Computer Use\nРазрешить ChatGPT использовать WindowOrder в этом чате?",
        "🔐 Computer Use\nAllow ChatGPT to use WindowOrder in this chat?");
      rows.push([button(this.label("✅ Разрешить для чата", "✅ Allow for chat"), "allow"),
        button(this.label("❌ Отклонить", "❌ Deny"), "deny")]);
      if (typeof request.native === "function") {
        rows.push([button(this.label("Всегда разрешать WindowOrder", "Always allow WindowOrder"), "always")]);
      }
    } else if (permission) {
      const info = JSON.stringify({ cwd: request.cwd, tool: request.tool, input: request.input });
      if (redact(info, this.bot.secrets) !== info) {
        return { handoff: true };
      }
      const description = typeof request.input?.description === "string" ? request.input.description.trim() : "";
      const input = request.input;
      const raw = [input?.command, input?.patch, input?.text, input]
        .find(value => typeof value === "string" && value.trim());
      let content = description || raw || JSON.stringify(input, null, 2);
      if (content === "{}" && !raw && !description) {
        const tool = request.tool?.trim();
        if (!tool) return { handoff: true };
        content = [
          this.label("Вызвать инструмент ", "Run tool ") + tool + "?",
          /^(?:mcp__telegram_bridge__)?connect_desktop$/.test(tool)
            ? this.label("Подключить этот чат к бриджу для запросов разрешений.",
              "Connect this chat to the bridge for approval requests.")
            : this.label("Без параметров", "No arguments"),
          request.cwd,
        ].filter(Boolean).join("\n");
      }
      if (!content) return { handoff: true };
      body = this.label("🔐 Разрешение Codex", "🔐 Codex permission") +
        "\n" + content;
      rows.push([button(this.label("✅ Разрешить один раз", "✅ Allow once"), "allow"),
        button(this.label("❌ Отклонить", "❌ Deny"), "deny")]);
    } else {
      body = [this.label("❓ Вопрос Codex", "❓ Codex question"), request.context,
        request.question, ...request.options.map((s, i) => (i + 1) + ". " + s)].filter(Boolean).join("\n");
      request.options.forEach((s, i) => rows.push([button((i + 1) + ". " + s, String(i))]));
      rows.push([button(this.label("✍ Свой ответ", "✍ Type answer"), "type")]);
    }
    if ((!computer || request.native) && !request.inClient) {
      rows.push([button(this.label("🖥 Ответить в Desktop", "🖥 Answer in Desktop"), "desktop")]);
    }
    const footer = this.label("До 5 минут, затем ответ в Desktop.", "Up to 5 minutes, then respond in Desktop.");
    const chunks = splitMessage(body, 3600);
    for (const part of chunks.slice(0, -1)) {
      if (signal.aborted) return null;
      await this.bot.send(part);
    }
    if (signal.aborted) return null;
    body = chunks.at(-1);
    const extra = request.inClient || request.parallel ? "" : "\n\n" + footer;
    const sent = await this.bot.send(permission ? body : body + extra + "\n[CTB:" + token + "]", inlineKeyboard(rows));
    const messageID = sent.message_id;
    const removeButtons = () => this.bot.tg.editMessageReplyMarkup(this.bot.chat(), messageID, emptyKeyboard()).catch(() => {});
    if (signal.aborted) {
      removeButtons();
      return null;
    }
    const result = new Promise(resolve => {
      const finish = value => {
        if (!this.pending.delete(token)) return;
        signal.removeEventListener("abort", cancel);
        for (const [id, key] of this.messages) if (key === token) this.messages.delete(id);
        removeButtons();
        resolve(value);
      };
      const cancel = () => {
        finish(null);
        if (signal.reason === "local" || request.inClient) {
          const note = signal.reason === "local" ? this.label("Ответ получен в Codex Desktop", "Answered in Codex Desktop")
            : this.label("Запрос закрыт", "Request closed");
          this.bot.tg.editMessageText(this.bot.chat(), messageID, body + "\n\n✓ " + note,
            { keyboard: emptyKeyboard() }).catch(() => {});
        }
        if (request.native && ["accept", "decline", "cancel"].includes(signal.reason)) {
          const status = signal.reason === "accept" ? this.label("Разрешено", "Allowed")
            : signal.reason === "decline" ? this.label("Отклонено", "Denied") : this.label("Отменено", "Cancelled");
          this.bot.tg.editMessageText(this.bot.chat(), messageID, body + "\n\nDesktop · " + status,
            { keyboard: emptyKeyboard() }).catch(() => {});
        }
      };
      this.pending.set(token, { request, messageID, finish, body, signal });
      this.messages.set(messageID, token);
      signal.addEventListener("abort", cancel, { once: true });
    });
    // Keep polling Desktop for simultaneous decisions while the card is open.
    if (typeof request.native !== "function") return result;
  }

  async callback(callback, token, action) {
    const entry = this.pending.get(token);
    const stale = this.label("Запрос закрыт", "Request expired");
    if (!entry || entry.messageID !== callback.message?.message_id) return this.bot.safeAnswer(callback.id, stale);
    const { request, finish } = entry;
    if (entry.busy || entry.signal.aborted) return this.bot.safeAnswer(callback.id, stale);
    if (request.kind !== "question" && (!this.bot.isNotificationEnabled("permissions") ||
        this.bot.mutedSessions.has(request.session) || callback.message.chat.id !== this.bot.chat())) {
      finish(null);
      return this.bot.safeAnswer(callback.id, stale);
    }
    if (request.kind === "computer" && typeof request.native === "function" && action !== "desktop") {
      if (action === "always" && !entry.confirm) {
        const confirm = randomBytes(6).toString("hex");
        entry.confirm = confirm;
        await this.bot.safeAnswer(callback.id);
        await this.bot.tg.editMessageText(this.bot.chat(), entry.messageID,
          this.label("Разрешить доступ к WindowOrder и в будущих чатах без новых запросов?",
            "Allow WindowOrder in future chats without asking again?"), {
            keyboard: inlineKeyboard([[
              { text: this.label("Да, всегда", "Yes, always"), data: "desk:" + token + ":" + confirm },
              { text: this.label("В Desktop", "In Desktop"), data: "desk:" + token + ":desktop" },
            ]]),
          });
        return;
      }
      if (entry.confirm && action === entry.confirm) action = "always";
      else if (entry.confirm || !["allow", "deny"].includes(action)) return this.bot.safeAnswer(callback.id, stale);
      entry.busy = true;
      await this.bot.safeAnswer(callback.id);
      if (entry.signal.aborted) return;
      const invoked = await request.native(action).catch(() => false);
      if (entry.signal.aborted) return;
      if (!invoked) {
        finish(null);
        await this.bot.send(this.label("Не удалось проверить карточку WindowOrder. Ответьте в Desktop.",
          "Could not verify the WindowOrder prompt. Respond in Desktop."));
      } else {
        await this.bot.tg.editMessageReplyMarkup(this.bot.chat(), entry.messageID, emptyKeyboard()).catch(() => {});
        const check = setTimeout(() => {
          if (!this.pending.has(token)) return;
          finish(null);
          this.bot.send(this.label("Нет подтверждения от Desktop. Проверьте запрос WindowOrder на компьютере.",
            "No confirmation from Desktop. Check WindowOrder on your computer.")).catch(() => {});
        }, 20000);
        check.unref();
      }
      return;
    }
    if (action === "desktop" && !request.inClient) finish(request.parallel ? { handoff: true } : null);
    else if (request.kind === "permission" || request.kind === "computer") {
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
