import assert from "node:assert/strict";
import test from "node:test";

import { runEventIsProgress, waitForLiveRun } from "../src/run_liveness.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("tool calls and thinking count as progress", () => {
  assert.equal(runEventIsProgress({ type: "tool_call", name: "mb_query", status: "running" }), true);
  assert.equal(runEventIsProgress({ type: "thinking", text: "…" }), true);
  assert.equal(runEventIsProgress({ type: "status", status: "ERROR", message: "socket hang up" }), false);
});

test("a run that keeps emitting is not stopped", async () => {
  let cancelled = false;
  const run = {
    supports() {
      return true;
    },
    async *stream() {
      yield { type: "tool_call", name: "mb_query", status: "running" };
      await sleep(40);
      yield { type: "thinking", text: "还在对字段" };
    },
    wait() {
      return sleep(70).then(() => ({ status: "finished", result: "拍品层这个字段写的是空" }));
    },
    cancel() {
      cancelled = true;
      return Promise.resolve();
    },
  };
  const text = await waitForLiveRun(run, { silenceMs: 60, log() {} });
  assert.equal(text, "拍品层这个字段写的是空");
  assert.equal(cancelled, false);
});

test("silence with no events is treated as a dead connection", async () => {
  let cancelled = false;
  const run = {
    supports() {
      return true;
    },
    async *stream() {
      while (!cancelled) await sleep(5);
    },
    wait() {
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
      return Promise.resolve();
    },
  };
  await assert.rejects(
    () => waitForLiveRun(run, { silenceMs: 40, log() {} }),
    /连接没有继续/,
  );
  assert.equal(cancelled, true);
});

test("a stream error status fails without waiting out the silence window", async () => {
  let cancelled = false;
  const started = Date.now();
  const run = {
    supports() {
      return true;
    },
    async *stream() {
      yield { type: "status", status: "ERROR", message: "ConnectError" };
      while (!cancelled) await sleep(5);
    },
    wait() {
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
      return Promise.resolve();
    },
  };
  await assert.rejects(
    () => waitForLiveRun(run, { silenceMs: 5_000, log() {} }),
    /连接失败：ConnectError/,
  );
  assert.ok(Date.now() - started < 2_000);
  assert.equal(cancelled, true);
});
