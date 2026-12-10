/**
 * Time-boxed Agent deep-dive for diagnose / unknown alerts / slow interpret.
 * Host still owns lists & writes; Agent owns analysis narrative.
 */

/** Categories where rules are weak → force Agent exploration. */
export const WEAK_FAILURE_CATEGORIES = new Set([
  "未知",
  "证据不足",
  "执行失败",
]);

export function needsAgentDeepDive(category) {
  return WEAK_FAILURE_CATEGORIES.has(String(category || "").trim());
}

function toolNote(mcpNames) {
  const names = String(mcpNames || "ds-offline");
  const metabase = names.includes("metabase")
    ? "查数可用 mb_search、mb_execute_card、mb_query（单条 SELECT/WITH）。"
    : "";
  return `可用只读工具：${names}。调度日志用 ds_get_log、ds_list_tasks、ds_diagnose。${metabase}查不到就写没查到。`;
}

/**
 * Explain/optimize NL that must NOT be treated as list/host commands
 * (except exact「怎么修」which stays diagnose host).
 */
export function isAgentExplainIntent(text) {
  const t = String(text || "").trim();
  if (!t || t.startsWith("/")) return false;
  if (/^(怎么修|如何修复|怎么处理|怎么解决|修复建议|处置建议)$/i.test(t)) {
    return false;
  }
  return /为什么|为啥|为何|怎么回事|什么原因|解释|啥意思|什么意思|怎么理解|怎么看|分析一下|帮我看|深挖|根因|对比|比起|和昨天|比昨天|怎么优|如何优|优化建议|有何建议|总结一下|简要说明|agent\s*解读|智能解读/i.test(
    t,
  ) || /[?？]$/.test(t);
}

export function buildDiagnoseDeepDivePrompt({
  processInstanceId,
  taskId,
  category,
  summary = "",
  projectCode = "",
  mcpNames = "ds-offline",
} = {}) {
  return `你在飞书里写诊断正文。值班的人要能看完。自己读材料，有只读工具就用。
排版固定三行纯文本，每行以「结论：」「原因：」「处理建议：」开头，每行最多两句。不要 Markdown 标题、加粗、编号、代码块，也不要贴 URL。
结论：是不是真漏数、严不严重、实例现在是不是已经 SUCCESS。
原因：直接机制。有期望值和实际值就写上。不要写重试时间线，不要贴栈。
处理建议：要不要补数或重跑。要重跑就写「重跑 <实例id>」并说明范围；要放行就写「强制成功 任务 #<id>」。你不能替他点确认。
不要用「类别 / 判定 / 成因」这种分类标签。不要罗列多天行数。不要改文件、commit，也不要执行重跑或强制成功。

${toolNote(mcpNames)}

实例 #${processInstanceId || "?"}，任务 #${taskId || "?"}，项目 ${projectCode || "?"}

已有材料：
${String(summary || "").slice(0, 1200)}

飞书纯文本，不要 Markdown 表格。`;
}

export function buildAlertExplorePrompt({
  alertText = "",
  evidenceBlock = "",
  category = "未知",
  processInstanceId = null,
  taskId = null,
  projectCode = "",
  mcpNames = "ds-offline",
} = {}) {
  return `你在飞书里写告警正文。值班的人要能看完。自己读告警和日志，有只读工具就用来核对。
排版固定三行纯文本，每行以「结论：」「原因：」「处理建议：」开头，每行最多两句。结论写是不是真漏数、实例现在是否 SUCCESS；原因写直接机制，不要时间线和栈；处理建议写要不要重跑，要重跑就写「重跑 <实例id>」并说明范围。不要 Markdown 标题、加粗、编号、代码块和 URL。你不能替他点确认。
不要用「类别 / 判定 / 成因」这种分类标签。不要罗列多天行数。不要执行重跑、强制成功或改仓库。

${toolNote(mcpNames)}

项目 ${projectCode || "?"}，实例 #${processInstanceId || "?"}，任务 #${taskId || "?"}

告警原文：
${String(alertText || "").slice(0, 2500)}

已有材料：
${String(evidenceBlock || "（无）").slice(0, 2000)}

飞书纯文本，不要 Markdown 表格。`;
}

export function buildSlowInterpretPrompt({
  summary = "",
  slowSqlRows = [],
  projectCode = "",
  mcpNames = "ds-offline",
  userAsk = "请解读最慢的几条 Beeline SQL，并给优化方向",
} = {}) {
  const rows = (slowSqlRows || [])
    .slice(0, 12)
    .map(
      (r, i) =>
        `${i + 1}. ${r.secLabel || r.sec || "?"}s · ${r.label || "?"} ← job #${r.jobId || "?"} · ${String(r.country || "").toUpperCase()}`,
    )
    .join("\n");
  return `你是飞书运维 Bot 的慢 SQL 解读助手。下面是 Beeline 语句秒数排行，不是 job 墙钟。
${toolNote(mcpNames)}
不要再刷一整张 Top 排行。需要时按 jobId 拉日志，看 No rows selected 那一段。不要执行重跑。

【项目】${projectCode || "?"}
【排行摘要】
${rows || String(summary || "").slice(0, 1500)}

【用户问题】
${userAsk}

【输出（飞书纯文本，务必遵守）】
- 禁止 Markdown：不要出现 **加粗**、### 标题、\`code\`、| a | b | 表格、\`\`\`代码块
- 结构：先点名最可疑的 1～3 条（脚本名 + 秒数 + job#）→ 各条「可能原因」→「可执行优化」
- 用「1.」「2.」或「·」分行；控制在约 800 字内，先结论后细节`;
}
