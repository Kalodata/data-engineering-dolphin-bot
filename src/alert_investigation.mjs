/**
 * Alert body is the model's own investigation write-up.
 * Routing, dedupe, and rerun/force-success buttons stay outside this module.
 */

import { redactSecrets } from "./redact_secrets.mjs";

const MAX_BODY = 900;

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
  waveNote = "",
} = {}) {
  const hive = (hiveLines || [])
    .map((l) => String(l || "").trim())
    .filter(Boolean)
    .slice(0, 6)
    .join("\n");
  return [
    "你在飞书里写工作流告警正文。值班的人要能看完。",
    "若挂了 Metabase 只读工具（mb_search / mb_execute_card / mb_query），只在它改变「有没有漏数」时查一次。mb_query 只跑单条 SELECT/WITH。查不到就写没查到，不要编造行数。",
    "排版固定三行纯文本，每行以「结论：」「原因：」「处理建议：」开头，每行最多两句。不要 Markdown 标题、加粗、编号、代码块，也不要贴 URL。",
    "结论：是不是真漏数、严不严重、相关实例现在是不是已经 SUCCESS。",
    "原因：直接机制。日志里有期望值和实际值就写上。不要写重试时间线，不要贴栈。",
    "处理建议：要不要补数或重跑。要重跑就写「重跑 <实例id>」并说明范围；要放行就写「强制成功 任务 #<id>」。规则要改时写清改哪条。你不能替他点确认。",
    "不要用「类别 / 判定 / 成因」这种分类标签。不要罗列多天行数。卡片抬头已有任务号、脚本、时间，不要再报一遍。",
    "不要执行重跑、强制成功或改代码。",
    "",
    `任务 #${task?.id || "?"} ${task?.name || ""} ${task?.taskType || ""}`,
    `实例 #${inst?.id || task?.processInstanceId || "?"} ${inst?.name || ""} state=${inst?.state || "?"}`,
    sqlFile ? `脚本 ${sqlFile}` : "",
    paramLine(varsMap) ? `参数 ${paramLine(varsMap)}` : "",
    hive ? `已有验数摘录（可引用，不要当成你又查了一遍）：\n${hive}` : "",
    waveNote
      ? `同一波已合并，不要按国家再各写一篇：${waveNote}`
      : "",
    "日志摘录：",
    "```",
    clipLog(logText) || "（没有日志）",
    "```",
  ]
    .filter((l) => l != null && l !== "")
    .join("\n");
}

function clipSection(body, max = 160) {
  const lines = String(body || "")
    .replace(/```[\s\S]*?```/g, "\n")
    .split(/\n/)
    .map((line) =>
      line
        .replace(/\*\*/g, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/https?:\/\/\S+/gi, "")
        .replace(/^(?:[-*]|\d+[.)])\s+/, "")
        .trim(),
    )
    .filter((line) => line && !/^严重度[：:]/.test(line) && !/^(实例参数|流程实例|任务请求)/.test(line));
  const signal =
    /失败|Exception|Error|HTTP|status|expected|actual|阈值|漏|SUCCESS|超时|重跑|强制成功|不要|无需|不必/i;
  const useful = lines.filter((line) => /[。！？]/.test(line) || signal.test(line));
  const picked = useful.length ? useful : lines;
  const text = picked.join(" ").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const parts = text.split(/(?<=[。！？])/).map((s) => s.trim()).filter(Boolean);
  let out = "";
  let count = 0;
  for (const part of parts.length ? parts : [text]) {
    if (count >= 2) break;
    if (!out && part.length > max) return `${part.slice(0, max).trim()}…`;
    if (out && out.length + part.length > max) break;
    out += part;
    count += 1;
  }
  return out.trim();
}

/** Collapse heading-and-list essays into three short lines. */
export function formatAlertNarrative(raw = "") {
  const src = String(raw || "").trim();
  if (!src) return "";
  const re =
    /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?(结论|处理建议|根因与证据|根因|原因)(?:\*\*)?\s*[：:]?\s*/g;
  const hits = [...src.matchAll(re)].filter((hit) => {
    const before = src.slice(Math.max(0, hit.index - 8), hit.index);
    return hit.index === 0 || /\n\s*$/.test(before) || hit[0].startsWith("\n");
  });
  if (hits.length < 2) return "";
  const sections = {};
  for (let i = 0; i < hits.length; i++) {
    const label = hits[i][1];
    const key = label === "结论" ? "结论" : label === "处理建议" ? "处理建议" : "原因";
    const start = hits[i].index + hits[i][0].length;
    const end = i + 1 < hits.length ? hits[i + 1].index : src.length;
    if (!sections[key]) sections[key] = src.slice(start, end);
  }
  const lines = ["结论", "原因", "处理建议"]
    .map((key) => {
      const body = clipSection(sections[key]);
      return body ? `${key}：${body}` : "";
    })
    .filter(Boolean);
  return lines.length >= 2 ? lines.join("\n\n") : "";
}

export function normalizeInvestigationText(raw = "") {
  let text = String(raw || "").trim();
  if (!text) return "";
  const fenced = text.match(/^```(?:markdown|md|text)?\s*([\s\S]*?)```$/i);
  if (fenced) text = fenced[1].trim();
  const laid = formatAlertNarrative(text);
  text = (laid || text).replace(/^#{1,6}\s+/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length > MAX_BODY) {
    const cut = text.slice(0, MAX_BODY);
    const nl = cut.lastIndexOf("\n");
    text = `${(nl > 80 ? cut.slice(0, nl) : cut).trim()}…`;
  }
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
  waveNote = "",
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
    waveNote,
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
