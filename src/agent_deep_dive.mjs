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
  return `你是飞书运维 Bot 的「诊断深挖」Agent。规则分类已给出初步类别，请在时间盒内用只读 MCP 把成因说清楚。

【白名单工具】仅用：${mcpNames} 下的 ds_status、ds_list_failed、ds_list_tasks、ds_get_log、ds_diagnose、ds_slow、ds_progress、ds_board
禁止：改文件、commit、假装已重跑。写操作只提示用户对宿主说「重跑 #id」。

【已知槽位】
- projectCode=${projectCode || "?"}
- processInstanceId=#${processInstanceId || "?"}
- taskInstanceId=#${taskId || "?"}
- 规则类别=${category || "未知"}

【规则摘要】
${String(summary || "").slice(0, 1200)}

【输出（中文、短；飞书纯文本）】
- 禁止 Markdown：不要用 **加粗**、### 标题、\`代码\`、|表格|、\`\`\`代码块
- 用「1. 2. 3.」或「·」分行即可
1. 结论（一句话）
2. 机制（为何失败）
3. 关键证据（日志/任务状态，引用 id；句子写完整，不要半句截断）
4. 下一步（等上游 / 重跑 / 强制成功 / 查分区 / 人工改 SQL…）
若证据仍不足，明确缺什么，不要编造。

【动作分流】DQC/质检误报（豁免仍执行、空结果 NPE、框架缺陷）→ 建议「强制成功」并说明为何不要重跑；真数据问题 → 先补数再重跑。
【禁止外露内部过程】不要提 auto-probe、自动补证、规则分类器等 bot 内部机制词。`;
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
  return `你是飞书运维 Bot 的「未知告警探索」Agent。规则无法给出可靠类别（当前=${category}），请用只读 MCP 自行取证并给出可执行结论。

【白名单】${mcpNames}：ds_status、ds_list_failed、ds_list_tasks、ds_get_log、ds_diagnose、ds_progress、ds_board
禁止写操作与改仓库。

【槽位】project=${projectCode || "?"} 实例=#${processInstanceId || "?"} 任务=#${taskId || "?"}

【告警原文】
${String(alertText || "").slice(0, 2500)}

【已有取证】
${String(evidenceBlock || "（无）").slice(0, 2000)}

【输出】结论 → 机制 → 证据 → 下一步（短）。不要只说「请用 /diagnose」。
飞书纯文本：禁止 **、###、\`\`\`、Markdown 表格。

【动作分流（重要）】
- DQC/质检误报（规则被豁免仍执行、空结果 NPE、框架缺陷）→ 下一步明确写「强制成功」，并说明不要重跑的原因（重跑会再炸）
- 真数据问题（缺数、分区空、SQL 逻辑错）→ 「一键重跑」仅在修复后；先写补数/修复动作
- 证据句子必须完整：引用日志行或数字要写完，禁止半句话截断

【禁止外露内部过程】
- 不要提 auto-probe、自动补证、规则分类器、证据不足应补证 等 bot 内部机制词
- 「证据不足」不是结论：缺什么证据就写「缺 X（去查 Y）」，或直接给出已能下的结论`;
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
  return `你是飞书运维 Bot 的「慢 SQL 解读」Agent。宿主已给出 Beeline SQL 排行（单位=语句秒数，不是 job 墙钟）。

【白名单】${mcpNames}：尤其 ds_get_log、ds_slow、ds_list_tasks
禁止再刷一整张 Top 排行敷衍；需要时按 jobId 拉日志看 No rows selected 段落。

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
