import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AppServer } from "./rpc.js";

function projectID(dir) {
  const key = process.platform === "win32" ? dir.toLowerCase() : dir;
  return createHash("sha256").update(path.normalize(key)).digest("hex").slice(0, 16);
}

function modelRef(model, variant) {
  return model ? { id: model, providerID: "Codex", variant } : null;
}

function outcome(turn) {
  // Desktop writes an unfinished rollout as interrupted without a completion time.
  if (!turn || turn.status === "inProgress" ||
      (turn.status === "interrupted" && turn.completedAt == null)) return null;
  return turn.status === "completed" ? "succeeded" : turn.status;
}

async function makeInput(text, files, stateFile) {
  const input = [];
  for (const { uri, name, kind, transcript } of files) {
    if (kind === "audio") {
      input.push({ type: "audio", url: uri });
    } else if (/^data:image\/(png|jpeg|gif|webp);base64,/i.test(uri)) {
      input.push({ type: "image", url: uri });
    } else {
      const dir = path.resolve(path.dirname(stateFile), "uploads", randomUUID());
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const safe = path.win32.basename(name || "file").replace(/[^\p{L}\d._-]/gu, "_");
      const file = path.join(dir, "upload-" + safe.slice(-100));
      await writeFile(file, Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64"),
        { flag: "wx", mode: 0o600 });
      text += "\nAttached local file: " + file;
      if (transcript) {
        text += "\nLocal speech-to-text transcript (may contain errors):\n" + transcript;
      }
    }
  }
  input.unshift({ type: "text", text, text_elements: [] });
  return input;
}

export class CodexClient {
  constructor(config = {}, rpc = new AppServer(config), writer = new AppServer(config)) {
    this.config = config;
    this.rpc = rpc;
    // Unsubscribing alone can retain the writer lock. Keep reads independent
    // so the writing process can exit after the final Telegram turn.
    this.writer = config.proxy ? rpc : writer;
    this.writing = new Set();
    this.starting = 0;
    this.url = config.proxy ? "app-server proxy" : "app-server stdio";
    this.roots = new Map();
    this.choices = new Map();
    this.created = new Map();
    this.active = new Map();
    this.last = new Map();
    this.usage = new Map();
    this.requests = new Map();
    this.telegramTurns = new Map();
    this.queuedMessages = new Map();
    this.events = Promise.resolve();
    this.started = Date.now();
    this.rpc.onMessage = ({ id }) => {
      if (id != null) this.rpc.send({ id, error: { code: -32601, message: "Read-only connection" } });
    };
    this.writer.onMessage = (msg) => this.receive(msg);
    this.writer.onClose = (error) => {
      for (const id of this.writing) this.active.delete(id);
      this.writing.clear();
      for (const id of this.requests.keys()) this.resolveRequest(id);
      this.created.clear();
      if (!this.releasing) this.onStatus?.("disconnected", error);
    };
  }

  close() {
    clearTimeout(this.releaseTimer);
    this.rpc.close();
    if (this.writer !== this.rpc) this.writer.close();
  }

  async info() {
    const { userAgent } = await this.rpc.connect();
    return { version: userAgent?.match(/\d+\.\d+\.\d+[^ ]*/)?.[0] || userAgent };
  }

  async threads(params = {}) {
    return (await this.rpc.call("thread/list", {
      limit: 100, sortKey: "updated_at", ...params,
    })).data;
  }

  async projects() {
    const { data } = await this.rpc.call("project/list", { limit: 100 });
    const roots = new Map();
    for (const project of data) {
      for (const { path: dir } of project.roots) {
        const id = projectID(dir);
        const name = project.roots.length > 1
          ? project.name + " / " + path.basename(dir) : project.name;
        roots.set(id, { id, name, canonical: dir, desktopId: project.id });
      }
    }
    for (const { cwd } of await this.threads()) {
      if (!cwd) continue;
      const id = projectID(cwd);
      if (!roots.has(id)) roots.set(id, { id, canonical: cwd, name: path.basename(cwd) });
    }
    this.roots = roots;
    return [...roots.values()];
  }

  async models() {
    const { data } = await this.rpc.call("model/list", {});
    return data.filter(m => !m.hidden).map(m => ({
      id: m.model, name: m.displayName, providerID: "Codex", isDefault: m.isDefault,
      audio: m.inputModalities?.includes("audio") === true,
      variants: m.supportedReasoningEfforts.map(e => ({ id: e.reasoningEffort })),
    }));
  }

  async defaultModel({ directory }) {
    const { config } = await this.rpc.call("config/read", { cwd: directory });
    return modelRef(config.model, config.model_reasoning_effort) ||
      (await this.models()).find(m => m.isDefault);
  }

  async switchModel(id, model) {
    this.choices.set(id, model);
  }

  mapThread(t) {
    const latest = this.last.get(t.id);
    return {
      id: t.id, projectID: projectID(t.cwd), parentID: t.parentThreadId,
      title: t.name || t.preview?.split("\n")[0].slice(0, 90) || t.id,
      location: { directory: t.cwd }, time: { updated: t.updatedAt * 1000 },
      model: this.choices.get(t.id) || modelRef(t.model, t.reasoningEffort),
      savedModel: modelRef(t.model, t.reasoningEffort),
      outcome: latest?.outcome, tokens: this.usage.get(t.id)?.total,
    };
  }

  async sessions({ directory, project, limit = 100 } = {}) {
    const cwd = directory || this.roots.get(project)?.canonical;
    return (await this.threads({ cwd, limit })).filter(t => !t.parentThreadId)
      .map(t => this.mapThread(t));
  }

  async session(threadId) {
    const { thread } = await this.rpc.call("thread/read", { threadId });
    return this.mapThread(thread);
  }

  async turns(threadId, limit = 1, itemsView = "summary") {
    const { data } = await this.rpc.call("thread/turns/list", {
      threadId, limit, itemsView, sortDirection: "desc", deferImages: true,
    });
    return data;
  }

  async messages(id, { limit, turnId }) {
    const messages = [];
    for (const turn of await this.turns(id, 3)) {
      if (turnId && turn.id !== turnId) continue;
      const files = [];
      if (turnId) {
        for (const item of turn.items) {
          if (item.type === "imageGeneration" && item.savedPath && !item.failure) files.push(item.savedPath);
        }
        for (const { record, sourceItemId } of turn.metadata?.data || []) {
          if (record.type === "generatedImage" && record.savedPath && !record.failure) files.push(record.savedPath);
          if (record.type === "attachment" && record.path &&
              turn.items.some(i => i.type === "agentMessage" && i.id === sourceItemId && (!i.phase || i.phase === "final_answer"))) {
            files.push(record.path);
          }
        }
      }
      for (const item of [...turn.items].reverse()) {
        if (item.type === "userMessage") messages.push({ type: "user", content: item.content });
        if (item.type === "agentMessage" && (!turnId || !item.phase || item.phase === "final_answer")) {
          messages.push({ type: "assistant", text: item.text });
        }
      }
      if (files.length) messages.unshift({ type: "files", paths: files });
    }
    return messages.slice(0, limit);
  }

  async activeSessions() {
    return Object.fromEntries(this.active);
  }

  async latestUserTime(id) {
    return this.last.get(id)?.start;
  }

  async sessionTree(id) {
    const usage = this.usage.get(id);
    return usage ? { activeIDs: [id], tokens: usage.total } : null;
  }

  async sessionUsageSince([id], since) {
    const usage = this.usage.get(id);
    if (!usage || usage.start < since || usage.turn !== this.last.get(id)?.id) return null;
    return { tokens: usage.delta, messages: 1 };
  }

  releaseWhenIdle() {
    if (this.writer === this.rpc) return;
    clearTimeout(this.releaseTimer);
    this.releaseTimer = setTimeout(() => {
      if (this.starting || this.writing.size || this.created.size || this.requests.size) return;
      this.releasing = true;
      this.writer.close();
      this.releasing = false;
    }, 500);
    this.releaseTimer.unref();
  }

  async createSession({ directory, title }) {
    clearTimeout(this.releaseTimer);
    const projectId = this.roots.get(projectID(directory))?.desktopId;
    this.starting++;
    try {
      const { thread } = await this.writer.call("thread/start", { cwd: directory, projectId });
      this.created.set(thread.id, title);
      return this.mapThread({ ...thread, name: title });
    } finally {
      this.starting--;
      this.releaseWhenIdle();
    }
  }

  async queue(threadId, text, files = []) {
    const clientUserMessageId = randomUUID();
    const { queuedSubmission } = await this.rpc.call("thread/queue/add", {
      threadId, clientUserMessageId,
      input: await makeInput(text, files, this.config.stateFile),
    });
    if (!queuedSubmission) throw new Error("Missing queue confirmation");
    this.queuedMessages.set(clientUserMessageId, threadId);
    if (this.queuedMessages.size > 512) this.queuedMessages.delete(this.queuedMessages.keys().next().value);
  }

  async isTelegramTurn(threadId, turnId) {
    if (!turnId) return false;
    if (this.telegramTurns.get(threadId) === turnId) return true;
    // A queued message may start much later, after unrelated Desktop turns.
    if (![...this.queuedMessages.values()].includes(threadId)) return false;
    const turn = (await this.turns(threadId, 3)).find(t => t.id === turnId);
    const message = turn?.items?.find(i => i.type === "userMessage" &&
      this.queuedMessages.get(i.clientId) === threadId);
    if (!message) return false;
    this.queuedMessages.delete(message.clientId);
    this.telegramTurns.set(threadId, turnId);
    return true;
  }

  async prompt(threadId, text, files = []) {
    this.starting++;
    try {
      await this.startTurn(threadId, text, files);
    } catch (error) {
      this.created.delete(threadId);
      if (error.message.includes("already has an active writer")) error.code = "WRITER_LOCKED";
      throw error;
    } finally {
      this.starting--;
      this.releaseWhenIdle();
    }
  }

  async startTurn(threadId, text, files) {
    const title = this.created.get(threadId);
    const busy = new Error("Codex Desktop — /queue <text>");
    busy.code = "BUSY";
    if (this.writing.has(threadId)) throw busy;
    if (!this.created.has(threadId)) {
      const [last] = await this.turns(threadId, 1, "notLoaded");
      if (last && !outcome(last)) throw busy;
      // Desktop can finish between scans or disappear from the recent list.
      if (last && this.active.has(threadId)) this.observe(threadId, last, true);
      const { thread } = await this.writer.call("thread/resume", { threadId, excludeTurns: true });
      if (thread.status.type === "active") throw busy;
    }
    const input = await makeInput(text, files, this.config.stateFile);
    const choice = this.choices.get(threadId);
    const { turn } = await this.writer.call("turn/start", {
      threadId, input, model: choice?.id, effort: choice?.variant,
    });
    this.telegramTurns.set(threadId, turn.id);
    this.created.delete(threadId);
    this.choices.delete(threadId);
    this.observe(threadId, turn);
    if (this.active.has(threadId)) this.writing.add(threadId);
    if (title) {
      await this.writer.call("thread/name/set", { threadId, name: title })
        .catch(error => this.onStatus?.("error", error));
    }
  }

  emit(type, data) {
    this.events = this.events.then(() => this.listener?.({ type, data }))
      .catch(error => this.onStatus?.("handler-error", error));
  }

  observe(sessionID, turn, initial = false) {
    if (!turn) return;
    const previous = this.last.get(sessionID);
    const result = outcome(turn);
    const start = (turn.startedAt || 0) * 1000;
    const same = previous?.id === turn.id;
    if (same && previous.outcome) return;
    if (previous && start && previous.start > start) return;
    if (!same) this.usage.delete(sessionID);
    this.last.set(sessionID, { id: turn.id, start, outcome: result });
    if (result) this.active.delete(sessionID);
    else this.active.set(sessionID, { type: "running" });
    if (initial && !previous && start < this.started) return;
    if (!same) this.emit("session.execution.started", { sessionID, start });
    if (result) this.emit("session.execution." + result, {
      sessionID, turnId: turn.id, error: turn.error?.message,
      durationMs: turn.durationMs ?? (start && turn.completedAt ? turn.completedAt * 1000 - start : undefined),
    });
  }

  async scan() {
    const threads = await this.threads({ limit: 40 });
    for (const thread of threads) {
      if (!["Codex Desktop", "telegram_bridge"].includes(thread.originator) || thread.parentThreadId) continue;
      const id = thread.id;
      if (this.writing.has(id)) continue;
      const previous = this.last.get(id);
      // Desktop holds the rollout open on Windows. Both timestamps can stay
      // unchanged across several turns, so periodically verify even a cache hit.
      const file = thread.path ? await stat(thread.path).catch(() => null) : null;
      const stamp = file && `${file.mtimeMs}:${file.size}`;
      const checkedAt = Date.now();
      if (previous?.outcome && stamp && stamp === previous.stamp &&
          previous.updated === thread.updatedAt && checkedAt - previous.checkedAt < 30000) continue;
      try {
        const [turn] = await this.turns(id, 1, "notLoaded");
        if (!turn) continue;
        this.observe(id, turn, true);
        Object.assign(this.last.get(id), { updated: thread.updatedAt, stamp, checkedAt });
      } catch (error) {
        this.onStatus?.("error", error);
      }
    }
  }

  async subscribe(listener, { signal, onStatus }) {
    this.listener = listener;
    this.onStatus = onStatus;
    let connected = false;
    while (!signal.aborted) {
      try {
        await this.info();
        if (!connected) onStatus("connected");
        connected = true;
        if (this.config.watch) await this.scan();
      } catch (error) {
        connected = false;
        onStatus("error", error);
      }
      await sleep(connected ? 5000 : 15000, null, { signal }).catch(() => {});
    }
  }

  receive({ id, method, params: p }) {
    if (id != null) return this.requestFromServer(id, method, p);
    const thread = p?.threadId;
    switch (method) {
      case "turn/started":
      case "turn/completed":
        if (method === "turn/started") this.writing.add(thread);
        this.observe(thread, p.turn);
        if (method === "turn/completed") {
          for (const [key, request] of this.requests) {
            if (request.params.turnId === p.turn.id) this.resolveRequest(key);
          }
          this.writing.delete(thread);
          this.releaseWhenIdle();
        }
        break;
      case "serverRequest/resolved":
        this.resolveRequest(p.requestId);
        break;
      case "thread/name/updated":
        this.emit("session.renamed", { sessionID: thread, title: p.threadName });
        break;
      case "thread/tokenUsage/updated": {
        const { total, last } = p.tokenUsage;
        const old = this.usage.get(thread);
        const delta = old?.turn === p.turnId ? old.delta : { input: 0, output: 0 };
        delta.input += last.inputTokens;
        delta.output += last.outputTokens;
        this.usage.set(thread, {
          turn: p.turnId, start: this.last.get(thread)?.start, delta,
          total: { input: total.inputTokens, output: total.outputTokens },
        });
        break;
      }
    }
  }

  requestFromServer(id, method, params) {
    const sessionID = params.threadId;
    const key = randomUUID();
    if (method === "mcpServer/elicitation/request" && this.onWindowOrder &&
        ["cua_repl", "node_repl", "computer_use"].includes(params.serverName) &&
        ["form", "openai/form", "openaiForm"].includes(params.mode) &&
        params.requestedSchema?.type === "object" && params.requestedSchema.properties &&
        !Object.keys(params.requestedSchema.properties).length && !params.requestedSchema.required?.length &&
        /^[a-f0-9-]{36}$/i.test(sessionID) && typeof params.message === "string" &&
        /^(?:Разрешить ChatGPT использовать windoworder\?|Allow ChatGPT to use windoworder\?)$/i.test(params.message)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 300000);
      timer.unref();
      const review = { key, method, params: { threadId: sessionID, turnId: params.turnId }, controller, timer };
      this.requests.set(id, review);
      const finish = answer => {
        if (this.requests.get(id) !== review) return;
        this.requests.delete(id);
        clearTimeout(timer);
        const accept = answer?.behavior === "allow" && !controller.signal.aborted;
        this.writer.send({ id, result: accept
          ? { action: "accept", content: {}, _meta: { persist: "session" } }
          : { action: answer?.behavior === "deny" ? "decline" : "cancel", content: null, _meta: null } });
      };
      Promise.resolve().then(() => this.onWindowOrder(sessionID, controller.signal))
        .then(finish, () => finish(null)).catch(error => this.onStatus?.("error", error));
      return;
    }
    const form = method === "item/tool/requestUserInput";
    if (form && (!params.questions?.length || params.questions.some(q => q.isSecret))) {
      return this.writer.send({ id, result: { answers: {} } });
    }
    if (!form && !["item/commandExecution/requestApproval", "item/fileChange/requestApproval",
      "item/permissions/requestApproval"].includes(method)) {
      return this.writer.send({ id, error: { code: -32601, message: "Unsupported request" } });
    }
    const timer = setTimeout(() => {
      if (form) this.replyForm(sessionID, key, {});
      else this.replyPermission(sessionID, key, "reject");
      this.emit(form ? "form.cancelled" : "permission.replied", { id: key });
    }, 600000);
    timer.unref();
    this.requests.set(id, { key, method, params, form, timer });
    if (form) {
      const fields = params.questions.map((q, index) => ({
        key: "q" + index, type: "string", title: q.header, description: q.question,
        required: true, custom: q.isOther || !q.options?.length,
        options: q.options?.map(option => ({ ...option, value: option.label })),
      }));
      this.emit("form.created", { form: { sessionID, turnId: params.turnId, id: key, fields } });
    } else {
      this.emit("permission.asked", {
        id: key, sessionID, turnId: params.turnId, action: method.split("/")[1],
        resources: [params.cwd, params.grantRoot].filter(Boolean),
        description: params.description || params.reason,
        message: [params.command, params.reason, JSON.stringify(params.permissions ||
          params.additionalPermissions || params.networkApprovalContext)].filter(Boolean).join("\n"),
        decisions: params.availableDecisions,
      });
    }
  }

  resolveRequest(id) {
    const r = this.requests.get(id);
    if (!r) return;
    clearTimeout(r.timer);
    this.requests.delete(id);
    if (r.controller) return r.controller.abort();
    this.emit(r.form ? "form.cancelled" : "permission.replied", { id: r.key });
  }

  pending(sessionID, form) {
    return [...this.requests.values()].filter(r => r.params.threadId === sessionID && r.form === form);
  }

  async forms(sessionID) { return this.pending(sessionID, true); }
  async pendingPermissions(sessionID) { return this.pending(sessionID, false); }

  respond(sessionID, key, form, build) {
    for (const [id, r] of this.requests) {
      if (r.key !== key || r.params.threadId !== sessionID || r.form !== form) continue;
      const result = build(r.params);
      this.writer.send({ id, result });
      clearTimeout(r.timer);
      this.requests.delete(id);
      return;
    }
    throw Object.assign(new Error("Request expired"), { status: 409 });
  }

  replyForm(sessionID, key, values) {
    this.respond(sessionID, key, true, ({ questions }) => ({
      answers: Object.fromEntries(questions.flatMap((q, i) => {
        const value = values["q" + i];
        return value == null ? [] : [[q.id, { answers: [String(value)] }]];
      })),
    }));
  }

  replyPermission(sessionID, key, choice) {
    this.respond(sessionID, key, false, ({ permissions, availableDecisions }) => {
      const decision = { once: "accept", always: "acceptForSession", reject: "decline" }[choice];
      if (!decision) throw new Error("Invalid decision");
      if (permissions) return {
        permissions: choice === "reject" ? {} : permissions,
        scope: choice === "always" ? "session" : "turn",
      };
      if (availableDecisions && !availableDecisions.includes(decision)) {
        if (choice === "reject") return { decision: "cancel" };
        throw new Error("Decision unavailable");
      }
      return { decision };
    });
  }
}
