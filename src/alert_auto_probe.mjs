/**
 * Weak-evidence path: Bot/Agent auto-probes DS (and optional code) then emits
 * a one-shot disposition — never "证据不足，请你自己去看日志".
 */

import {
  classifyFailure,
  extractLogHighlights,
  buildActionPlaybook,
  hasStrongFailureSignal,
  probeQualityBoundary,
} from "./ds32_client.mjs";
import { applyPlaybookToClassification } from "./alert_playbook.mjs";

function isLeafFailure(task) {
  if (!task || String(task.state || "").toUpperCase() !== "FAILURE") return false;
  const name = String(task.name || "").trim();
  const type = String(task.taskType || "").toUpperCase();
  if (/^(ROUTER|CHECK VALID)$/i.test(name)) return false;
  if (/^(CONDITIONS|SWITCH|DEPENDENT|SUB_PROCESS)$/i.test(type)) return false;
  return Boolean(name);
}

/** Categories that must not ship a "go look yourself" card. */
export function needsAutoProbe(classification, logText = "") {
  const cat = String(classification?.category || "");
  if (cat === "分支跳过" || cat === "非数仓") return false;
  if (cat === "证据不足") return true;
  if (cat === "数据质量" || classification?.quality) return true;
  if (classification?.livy) return false;
  // HTTP 403 等已定责：外部修鉴权，不必再 Agent
  if (cat === "HTTP下游") return false;
  if (hasStrongFailureSignal(logText)) return false;
  return /^(执行失败|未知|超时)$/.test(cat);
}

/**
 * Agent prose is the card body elsewhere. It must not rewrite fixes or buttons.
 */
export function applyAgentFindingsToClassification(classification) {
  return classification;
}

/**
 * Deterministic deepen: more log tail + sibling snapshot + upstream failures.
 */
export async function deepenAlertEvidence(ds, { task, siblings = [], logText = "" } = {}) {
  const notes = [];
  let log = String(logText || "");

  if (!hasStrongFailureSignal(log) && task?.id && ds?.getTaskLogChunks) {
    try {
      const more = await ds.getTaskLogChunks(task.id, { maxChunks: 12, limit: 500 });
      if (more && more.length > log.length) {
        log = more;
        notes.push("auto-probe: expanded task log (head+tail)");
      }
    } catch (error) {
      notes.push(`auto-probe: log expand failed: ${error.message}`);
    }
  }

  const sib = (siblings || []).filter(Boolean);
  const siblingSummary = sib
    .slice(0, 40)
    .map((t) => {
      const st = String(t.state || "?").toUpperCase();
      return `${st}\t#${t.id}\t${String(t.name || "").slice(0, 60)}`;
    })
    .join("\n");

  const upstreamFailed = sib.filter(
    (t) => String(t.id) !== String(task?.id) && isLeafFailure(t),
  );

  const upstreamOk = sib.filter(
    (t) =>
      String(t.id) !== String(task?.id) &&
      String(t.state || "").toUpperCase() === "SUCCESS",
  );

  return {
    logText: log,
    siblingSummary,
    upstreamFailed,
    upstreamOkCount: upstreamOk.length,
    notes,
  };
}

/**
 * Re-classify after deepen; inject upstream-aware fixes when helpful.
 */
export function classifyAfterDeepen({
  task,
  logText,
  purged = false,
  upstreamFailed = [],
  dsReadonly = false,
} = {}) {
  const highlight = extractLogHighlights(logText, { maxLines: 16 });
  let classification = classifyFailure({
    task,
    logText,
    purged: purged || highlight.purged,
  });

  const playbook = buildActionPlaybook({
    category: classification.category,
    log: logText,
    sqlFile: classification.sqlFile,
    signal: {
      cause: classification.cause,
      evidence: classification.evidence,
      designedSkip: classification.designedSkip,
      weakExit: classification.category === "证据不足",
      quality: classification.quality,
      qualityProbe: classification.qualityProbe,
      livy: classification.livy,
    },
    task,
    nearbyFailureCount: Math.max(1, upstreamFailed.length + 1),
    workflowState: "",
    processInstanceId: task?.processInstanceId,
    dsReadonly,
  });
  classification = applyPlaybookToClassification(classification, playbook);

  // Quality: ensure [已查] boundary probe is on fixes even if playbook raced without signal.qualityProbe
  if (
    (classification.category === "数据质量" || classification.quality) &&
    classification.quality &&
    !classification.fixes?.some((f) => /^\[已查\]/.test(String(f || "")))
  ) {
    const qb =
      classification.qualityProbe || probeQualityBoundary(classification.quality);
    if (qb) {
      classification.qualityProbe = qb;
      classification.fixes = [
        qb.checked,
        qb.external,
        ...(classification.fixes || []).filter((f) => !/^查 /.test(String(f || ""))),
      ].slice(0, 4);
      classification.probeLines = [`已查：${qb.checked.replace(/^\[已查\]\s*/, "")}`];
      classification.probeSource = classification.probeSource || "quality_boundary";
    }
  }

  // Upstream leaf failures often explain "mystery" exits — make one-shot action explicit.
  if (
    upstreamFailed.length > 0 &&
    (classification.category === "证据不足" ||
      !hasStrongFailureSignal(logText))
  ) {
    const top = upstreamFailed
      .slice(0, 3)
      .map((t) => `#${t.id} ${String(t.name || "").slice(0, 40)}`)
      .join("；");
    classification.category = classification.category === "证据不足" ? "上游失败" : classification.category;
    classification.severity = "P1";
    classification.cause = `同实例另有失败任务，本节点退出可能是连带：${top}`;
    classification.verdict = "先处理上游失败叶子，再恢复本节点";
    classification.mechanism =
      "本任务日志缺少可定责 Exception，但同工作流实例存在其他 FAILURE 叶子；优先修/恢复上游后再重跑本任务。";
    classification.fixes = [
      `先诊断/恢复上游：${top}`,
      task?.processInstanceId
        ? `上游变绿后飞书回「重跑 ${task.processInstanceId}」→ YES`
        : "上游变绿后再从失败处恢复本实例",
    ];
    classification.verify = ["上游叶子 SUCCESS", "本任务随后 SUCCESS"];
    classification.escalate = "上游修后本任务仍红 → 贴本任务末尾 Exception";
    // Rerun OK after upstream green; card still shows 一键重跑 as step 2
    classification.allowRerun = true;
    classification.evidence = [
      ...(classification.evidence || []).slice(0, 1),
      `上游FAILURE：${top}`,
    ].filter(Boolean);
  }

  return { classification, highlight };
}

export function buildAutoProbeAgentPrompt({
  task,
  inst,
  logText = "",
  siblingSummary = "",
  classification = null,
  deepenNotes = [],
} = {}) {
  const instId = inst?.id ?? task?.processInstanceId;
  const cat = String(classification?.category || "");
  const isQuality = cat === "数据质量" || Boolean(classification?.quality);
  const q = classification?.quality || {};
  const logClip = String(logText || "");
  const npeLike = /NullPointerException|\bNPE\b/i.test(logClip);
  const dqcLike = isQuality || /matched:\s*false|QUALITY TASK/i.test(logClip);

  return [
    "你是数仓告警值班。自己读日志，有只读工具就用来核对，写成结论。",
    "不要套分类标签或处置步骤模板，也不要执行重跑或强制成功。",
    "查不到的数就写没查到，不要编造行数。",
    "",
    npeLike
      ? "日志里有 NPE。对照实例参数、实际查询的国家和空结果，自己判断原因。"
      : "",
    dqcLike
      ? [
          q.table
            ? `质量门禁相关表 ${q.table}，日志期望 ${q.expected || "?"}，实际 ${q.actual || "?"}。自己核对豁免国家和查询条件是否一致。`
            : "这是质量门禁失败。自己核对豁免国家和查询条件是否一致。",
        ].join("\n")
      : isQuality
        ? `质量表 ${q.table || "(从日志解析)"}。若要查数，用只读 SQL，带上 country 和 partition_day。期望 ${q.expected || "?"}，实际 ${q.actual || "?"}。`
        : "调度日志用只读工具看。要核行数时用只读 SQL。",
    "",
    "## 已知上下文",
    `taskId=${task?.id} name=${task?.name || "?"} type=${task?.taskType || "?"}`,
    `processInstanceId=${instId} wf=${inst?.name || "?"} state=${inst?.state || "?"}`,
    `sqlFile=${classification?.sqlFile || "(none)"}`,
    q.table ? `quality.table=${q.table} expected=${q.expected} actual=${q.actual} field=${q.field || ""}` : "",
    deepenNotes?.length ? `deepen: ${deepenNotes.join("; ")}` : "",
    "",
    "### 同实例任务快照（state\\tid\\tname）",
    siblingSummary || "(empty)",
    "",
    "### 日志摘录",
    "```text",
    String(logText || "").slice(-12000) || "(empty)",
    "```",
  ]
    .filter((l) => l != null && l !== "")
    .join("\n");
}

/**
 * Full weak-evidence pipeline: deepen → reclassify → optional Agent.
 * @returns {{ classification, highlight, logText, agentText, probed }}
 */
export async function autoProbeAlert(ds, ctx = {}) {
  const {
    task,
    inst = null,
    siblings = [],
    logText = "",
    purged = false,
    dsReadonly = false,
    runProbeAgent = null,
    timeoutMs = 120_000,
  } = ctx;

  const deep = await deepenAlertEvidence(ds, { task, siblings, logText });
  let { classification, highlight } = classifyAfterDeepen({
    task,
    logText: deep.logText,
    purged,
    upstreamFailed: deep.upstreamFailed,
    dsReadonly,
  });

  let agentText = null;
  const stillWeak =
    classification.category === "证据不足" ||
    (!hasStrongFailureSignal(deep.logText) &&
      !classification.livy &&
      !classification.quality &&
      classification.category !== "上游失败" &&
      classification.category !== "分支跳过");
  const wantActionAgent =
    stillWeak ||
    ((classification.category === "数据质量" || Boolean(classification.quality)) &&
      process.env.ALERT_QUALITY_AGENT === "1");

  if (wantActionAgent && typeof runProbeAgent === "function") {
    const prompt = buildAutoProbeAgentPrompt({
      task,
      inst,
      logText: deep.logText,
      siblingSummary: deep.siblingSummary,
      classification,
      deepenNotes: deep.notes,
    });
    try {
      agentText = await runProbeAgent(prompt, { timeoutMs });
    } catch (error) {
      deep.notes.push(`auto-probe agent failed: ${error.message}`);
    }
  }

  return {
    classification,
    highlight,
    logText: deep.logText,
    agentText: agentText ? String(agentText).trim() : null,
    probed: true,
    notes: deep.notes,
    siblingSummary: deep.siblingSummary,
  };
}
