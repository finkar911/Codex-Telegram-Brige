import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { closedCardQueue } from "../lib/closed-card.js";

const a = "TG-" + "a".repeat(20);
const b = "TQ-" + "b".repeat(40);
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "ctb-retired-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "pending.json");
  let task, time = Date.now();
  const calls = [];
  function start(scan) {
    const controller = new AbortController();
    const add = closedCardQueue({
      file, key: Buffer.alloc(32, 7), signal: controller.signal, now: () => time,
      schedule(fn) { task = fn; return fn; },
      unschedule(fn) { if (fn === task) task = null; },
      log: { info() {}, warn() {} },
      scan: async markers => { calls.push(markers); return scan(markers); },
    });
    return { add, stop: () => controller.abort() };
  }
  return { file, start, calls, scheduled: () => !!task, advance: ms => { time += ms; },
    tick: async () => { const next = task; task = null; await next(); } };
}

test("minimized card remains pending until visible, including across restart", async t => {
  const f = fixture(t);
  const first = f.start(() => "absent");
  first.add(a);
  first.add(a);
  first.add("bad-id");
  await f.tick();
  first.stop();
  assert.equal(f.scheduled(), false);
  f.start(() => "dismissed:" + a);
  await f.tick();
  assert.deepEqual(f.calls, [[a], [a]]);
  assert.equal(f.scheduled(), false);
  assert.deepEqual(JSON.parse(readFileSync(f.file)).entries, []);
});

test("another chat can be closed first; ambiguous and unrelated results are retried", async t => {
  const f = fixture(t);
  const results = ["ambiguous", "unconfirmed", "dismissed:" + b, "dismissed:" + b, "dismissed:" + a];
  const { add } = f.start(() => results.shift());
  add(a); add(b);
  while (results.length) await f.tick();
  assert.deepEqual(f.calls, [[a,b], [a,b], [a,b], [a], [a]]);
  assert.equal(f.scheduled(), false);
});

test("expiry and invalid signature prevent stale or injected cleanup", async t => {
  const f = fixture(t);
  const { add, stop } = f.start(() => "absent");
  add(a);
  f.advance(12 * 3600000);
  await f.tick();
  assert.equal(f.scheduled(), false);
  add(b);
  stop();
  writeFileSync(f.file, readFileSync(f.file, "utf8").replace(b, a));
  f.start(() => "absent");
  assert.equal(f.scheduled(), false);
  assert.equal(f.calls.length, 0);
});
