/**
 * Chat liveness: wall-clock time is not progress. A run is still working while
 * the stream emits tool calls, text, or thinking. Silence or a terminal status
 * means the connection stopped.
 */

export const CHAT_SILENCE_MS = 3 * 60 * 1000;

export function runEventIsProgress(event) {
  const type = event?.type;
  if (type === "assistant" || type === "tool_call" || type === "thinking") return true;
  if (type === "task" || type === "request") return true;
  if (type === "system" && event.subtype === "init") return true;
  if (type === "status" && /^(CREATING|RUNNING)$/.test(String(event.status || ""))) return true;
  return false;
}

/** Non-empty string when the stream itself says the run is dead. */
export function runEventDeadReason(event) {
  if (event?.type !== "status") return "";
  const status = String(event.status || "");
  if (!/^(ERROR|CANCELLED|EXPIRED)$/.test(status)) return "";
  return String(event.message || status);
}

export class RunLivenessError extends Error {
  constructor(message) {
    super(message);
    this.name = "RunLivenessError";
    this.liveness = true;
  }
}

function progressLabel(event) {
  const bits = [event?.type, event?.name, event?.status].filter(Boolean);
  return bits.join(" ");
}

/**
 * Resolve when `run.wait()` finishes. Cancel when the stream has been quiet
 * for `silenceMs`, or when the stream reports a dead status.
 */
export async function waitForLiveRun(run, {
  silenceMs = CHAT_SILENCE_MS,
  log = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  let lastProgress = now();
  let deadReason = "";
  const canStream = !run?.supports || run.supports("stream");

  const pump = (async () => {
    if (!canStream) return;
    try {
      for await (const event of run.stream()) {
        if (runEventIsProgress(event)) {
          lastProgress = now();
          log(`[cursor] progress ${progressLabel(event)}`);
        }
        const dead = runEventDeadReason(event);
        if (dead) deadReason = dead;
      }
    } catch (error) {
      deadReason = deadReason || error?.message || String(error);
    }
  })();

  const done = run.wait().then(
    (result) => {
      if (result?.status === "error") {
        throw new RunLivenessError(
          `连接失败：${result.result || result.id || "unknown error"}。请重发。`,
        );
      }
      return String(result?.result ?? "").trim();
    },
    (error) => {
      throw new RunLivenessError(`连接失败：${error?.message || error}。请重发。`);
    },
  );

  let settled = false;
  const doneWrap = done.then(
    (text) => {
      settled = true;
      return { ok: true, text };
    },
    (error) => {
      settled = true;
      return { ok: false, error };
    },
  );

  try {
    while (!settled) {
      const idle = now() - lastProgress;
      if (deadReason) {
        throw new RunLivenessError(`连接失败：${deadReason}。请重发。`);
      }
      if (idle >= silenceMs) {
        const quiet = Math.max(1, Math.round(silenceMs / 60_000));
        const why = !canStream
          ? "看不到运行事件"
          : `已经 ${quiet} 分钟没有任何进展`;
        throw new RunLivenessError(`连接没有继续：${why}，这次查询已停掉。请重发。`);
      }
      const slice = Math.min(500, Math.max(20, silenceMs - idle));
      const winner = await Promise.race([
        doneWrap,
        sleep(slice).then(() => null),
      ]);
      if (winner?.ok) return winner.text;
      if (winner && !winner.ok) throw winner.error;
    }
    const winner = await doneWrap;
    if (winner.ok) return winner.text;
    throw winner.error;
  } catch (error) {
    if (!settled) {
      try {
        if (!run?.supports || run.supports("cancel")) await run.cancel();
      } catch {
        // The run is already dead. Cancelling is best-effort.
      }
    }
    throw error;
  } finally {
    void pump;
  }
}
