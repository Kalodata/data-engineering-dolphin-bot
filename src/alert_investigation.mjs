/**
 * Alert body is the model's own investigation write-up.
 * Routing, dedupe, and rerun/force-success buttons stay outside this module.
 */

import { redactSecrets } from "./redact_secrets.mjs";

const MAX_BODY = 1800;

function clipLog(logText = "") {
  const lines = redactSecrets(String(logText || ""))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const hot = lines.filter((l) =>
    /Exception|Error|Caused by|at [\w.$]+\(|expected:|actual:|exempted|matched:|NullPointer|country_code|country=/i.test(
      l,
    ),
  );
  const picked = (hot.length ? hot : lines.slice(-40)).slice(-50);
  return picked.join("\n").slice(0, 5000);
}

function paramLine(varsMap = {}) {
  return Object.entries(varsMap || {})
    .filter(([k, v]) => k && v != null && v !== "" && !/jdbc|password|token|secret|key/i.test(k))
    .slice(0, 12)
    .map(([k, v]) => `${k}=${redactSecrets(String(v))}`)
    .join(", ");
}

/** Prompt: investigate and write the card. Do not ask for a category label. */
export function buildAlertInvestigationPrompt({
  task,
  inst,
  logText = "",
  sqlFile = "",
  varsMap = {},
  hiveLines = [],
} = {}) {
  const hive = (hiveLines || [])
    .map((l) => String(l || "").trim())
    .filter(Boolean)
    .slice(0, 6)
    .join("\n");
  return [
    "你是数仓告警值班。下面是一次 DolphinScheduler 任务失败。请自己读日志（有只读查数或调度工具就用，没有就只根据给出的材料），写成给值班人看的结论。",
    "若挂了 Metabase 只读工具（mb_search / mb_execute_card / mb_query），用它核对表和行数。mb_query 只跑单条 SELECT/WITH。没有这些工具或查询失败就写未核对，不要编造行数。",
    "不要输出「类别 / 判定 / 成因 / 原因」这种分类标签，也不要复述一套规则处置模板。",
    "不要执行重跑、强制成功或改代码。你可以建议这么做，但操作不由你执行。",
    "查不到的数就写没查到，不要编造行数或分区。",
    "",
    "用中文，按这个结构写，可以短，但要是你自己的判断：",
    "结论：任务是否真失败，严重不严重，业务有没有漏数或只是误报。",
    "根因与证据：",
    "1. 实例参数和任务实际跑了什么",
    "2. 日志里的直接故障（含异常类型和关键栈，不要只写关键字）",
    "3. 你核对过的表/分区/豁免，或明确写未核对",
    "处理建议：",
    "1. 这次怎么处置（补数、强制成功、重跑，或先别动）",
    "2. 要改代码或规则时写清改哪里",
    "",
    `任务 #${task?.id || "?"} ${task?.name || ""} ${task?.taskType || ""}`,
    `实例 #${inst?.id || task?.processInstanceId || "?"} ${inst?.name || ""} state=${inst?.state || "?"}`,
    sqlFile ? `脚本 ${sqlFile}` : "",
    paramLine(varsMap) ? `参数 ${paramLine(varsMap)}` : "",
    hive ? `已有验数摘录（可引用，不要当成你又查了一遍）：\n${hive}` : "",
    "日志摘录：",
    "```",
    clipLog(logText) || "（没有日志）",
    "```",
  ]
    .filter((l) => l != null && l !== "")
    .join("\n");
}

export function normalizeInvestigationText(raw = "") {
  let text = String(raw || "").trim();
  if (!text) return "";
  const fenced = text.match(/^```(?:markdown|md|text)?\s*([\s\S]*?)```$/i);
  if (fenced) text = fenced[1].trim();
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  if (text.length > MAX_BODY) text = `${text.slice(0, MAX_BODY - 1)}…`;
  return text;
}

export function fallbackInvestigation({ logText = "", highlight = null } = {}) {
  const fromHighlight = (highlight?.evidence || highlight?.lines || [])
    .map((l) => String(l || "").trim())
    .filter(Boolean)
    .slice(0, 6)
    .join("\n");
  const clip = fromHighlight || clipLog(logText);
  if (!clip) {
    return "没有拉到任务日志。告警已发出，点「看日志」或「诊断」。";
  }
  return `AI 探查未完成，告警已发出。日志摘录：\n${clip.slice(0, 800)}`;
}

/**
 * @param {(prompt: string, opts?: object) => Promise<string>} [runAgent]
 * @returns {Promise<{ text: string, source: "ai"|"fallback" }>}
 */
export async function investigateAlert({
  runAgent,
  timeoutMs = 90_000,
  task,
  inst,
  logText = "",
  highlight = null,
  sqlFile = "",
  varsMap = {},
  hiveLines = [],
} = {}) {
  const fallback = () => ({
    text: fallbackInvestigation({ logText, highlight }),
    source: "fallback",
  });
  if (typeof runAgent !== "function") return fallback();
  const prompt = buildAlertInvestigationPrompt({
    task,
    inst,
    logText,
    sqlFile,
    varsMap,
    hiveLines,
  });
  try {
    const raw = await runAgent(prompt, { timeoutMs });
    const text = normalizeInvestigationText(raw);
    if (!text) return fallback();
    return { text, source: "ai" };
  } catch {
    return fallback();
  }
}
