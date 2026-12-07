/**
 * Auction-chain auto-fix: on demand (card button), ask Cursor Cloud Agent
 * to locate the root cause in the pipeline repo and open a fix PR.
 * Separate from cloud_code_analysis (read-only) — this module is write-oriented.
 */

import { redactSecrets } from "./redact_secrets.mjs";

let cloudFixInFlight = 0;
export const CLOUD_FIX_MAX_CONCURRENT = 1;

/**
 * 竞拍链路口径简报（注入 fix prompt）。
 * 唯一权威来源是飞书技术方案文档第八章；这里是给 Agent 的操作性蒸馏版。
 * 改链路口径时同步更新。
 */
export const AUCTION_CALIBER_BRIEF = `竞拍链路口径铁律（违反=返工）：
1. 接口只用 detail_auction + products_bid。products_auction 是范围外业务（盲盒），已下线，禁止以任何理由重新引入（不作证据、不作拍品源、不 join）。
2. 竞拍房证据窗口 = 当天（美国本地时区），严禁恢复 ±1 天宽限。
3. 房间表契约：分区=活动日，指标当天切片，跨天聚合是后端的事；item_cnt 按 first_seen 日计。
4. 拍品归属：终态按终态日、未决按首观测日；UNKNOWN ~12% 正常。
5. 以下是业务现实不是 bug，永远不要「修」：bid 只覆盖客户名单房（~65% 房零拍品正常）；录像字段上游数据空壳化（start=end）；13% 竞拍商品无类目（auction-only 不在商品采集）。
6. 已知陷阱：partition_hour 单位是秒；分区日界是美国本地时区非 UTC；类目源必须 dwm_product_info（DWS 禁读 ADS）；dws_product_overall_temp 的 pri_cate_id 旧列已全空死亡。
7. 分层单向 ods→dwd→dwm→dws→ads，禁止反向依赖。`;

/** Auction-chain detection: node name or sql path mentions auction. */
export function isAuctionChainTask(taskName = "", scriptLabel = "") {
  return /auction/i.test(String(taskName)) || /auction/i.test(String(scriptLabel));
}

/**
 * Output contract for the agent (parsed back deterministically):
 *   PR: <url>            — fix implemented and PR opened
 *   NO_PR: <reason>      — not code-fixable / not confident; explanation follows
 */
export function buildCloudCodeFixPrompt({
  sqlFile,
  category = "",
  logText = "",
  varsMap = {},
  taskName = "",
  dataDate = "",
  repoUrl = "",
  startingRef = "main",
} = {}) {
  const safeLog = redactSecrets(logText);
  const params = Object.entries(varsMap || {})
    .filter(([k, v]) => k && v != null && v !== "" && !/jdbc_server|project|password|token|secret|key/i.test(k))
    .slice(0, 10)
    .map(([k, v]) => `${k}=${redactSecrets(String(v))}`)
    .join(", ");

  const logClip = String(safeLog || "")
    .split(/\r?\n/)
    .filter((l) =>
      /Exception|Error|FAILED|Caused by|No rows selected|Partition|AnalysisException|return code|at org\.|SQL/i.test(l),
    )
    .slice(0, 40)
    .join("\n")
    .slice(0, 4500);

  const branch = `fix/alert-auto-${String(dataDate || "unknown").replace(/-/g, "")}-${Date.now() % 100000}`;

  return `你是数仓 pipeline 自动修复工程师。仓库已 clone：${repoUrl || "(cloud repo)"}@${startingRef}。

背景：DolphinScheduler 生产任务失败，节点「${taskName || "?"}」，脚本 ${sqlFile}，数据日 ${dataDate || "?"}。
失败类别：${category || "?"}
运行参数：${params || "（未知）"}

日志摘录：
\`\`\`
${logClip || "（无）"}
\`\`\`

## 口径铁律（内嵌，必须先遵守）

${AUCTION_CALIBER_BRIEF}

## 工作步骤（严格按序）

1. 阅读 ${sqlFile} 全文与失败日志，判断根因类型：
   - A 类「代码可修」：SQL 逻辑错误、字段/表名错误、口径 bug、分区条件错误等**改 SQL 能根治**的问题
   - B 类「不可修」：上游数据未到/缺失、集群 OOM/抖动、网络、权限、采集断流等**非代码问题**\n   - 特别注意：bid 名单覆盖缺口、录像字段空壳、products_auction 相关——是**口径既定现实**，永远不是可修对象
2. A 类才继续：最小化修改实现修复，禁止顺手重构、禁止改无关文件。
   仔细读上下游依赖（同表其他读写方），确认修改不破坏其他分区/国家的逻辑。
3. 用 git 新建分支 ${branch}，commit 后 push，并用 gh 开 PR：
   - 标题格式：fix(auction): <一句话>
   - 正文用中文：失败背景、根因、修法、影响面、不回填的说明
4. B 类或不确信能修对：不要创建分支、不要开 PR。

## 输出契约（最后一行必须严格遵守，供机器解析）

- 开了 PR：最后一行输出 \`PR: <完整PR链接>\`
- 未开 PR：最后一行输出 \`NO_PR: <一句话原因>\`

在最后一行之前，用中文简要说明根因判断过程（3-6 行以内）。`;
}

/** Parse agent output → { prUrl, noPrReason, notes }. */
export function parseCloudFixResult(raw = "") {
  const text = String(raw || "").trim();
  const prMatch = text.match(/^PR:\s*(https?:\/\/\S+)\s*$/im);
  const noPrMatch = text.match(/^NO_PR:\s*(.+)$/im);
  const notes = text
    .split(/\r?\n/)
    .filter((l) => !/^PR:\s*http/i.test(l) && !/^NO_PR:/i.test(l))
    .map((l) => l.replace(/^\s*[-*•]\s+/, "").trim())
    .filter(Boolean)
    .slice(0, 6)
    .join("\n")
    .slice(0, 800);
  return {
    prUrl: prMatch ? prMatch[1] : "",
    noPrReason: noPrMatch ? noPrMatch[1].trim().slice(0, 200) : "",
    notes,
  };
}

/**
 * @param {object} p
 * @param {(prompt: string, opts: object) => Promise<string>} p.runAgent
 */
export async function runCloudCodeFix({
  runAgent,
  model = "auto",
  timeoutMs = 15 * 60 * 1000,
  cloudRepos = [],
  sqlFile,
  category,
  logText,
  varsMap = {},
  taskName = "",
  dataDate = "",
} = {}) {
  if (typeof runAgent !== "function") return { ok: false, error: "no runAgent" };
  if (!sqlFile || !cloudRepos?.length) return { ok: false, error: "missing sqlFile or cloudRepos" };
  if (cloudFixInFlight >= CLOUD_FIX_MAX_CONCURRENT) {
    return { ok: false, error: "busy", message: "已有修复任务在跑，等它结束再点" };
  }

  const prompt = buildCloudCodeFixPrompt({
    sqlFile,
    category,
    logText,
    varsMap,
    taskName,
    dataDate,
    repoUrl: cloudRepos[0].url,
    startingRef: cloudRepos[0].startingRef || "main",
  });

  cloudFixInFlight += 1;
  try {
    const raw = await runAgent(prompt, {
      model,
      timeoutMs,
      runtime: "cloud",
      cloudRepos,
      cancellable: true,
      autoCreatePR: true,
    });
    const parsed = parseCloudFixResult(raw);
    return {
      ok: Boolean(parsed.prUrl),
      ...parsed,
      raw,
      source: "cloud",
    };
  } catch (error) {
    return { ok: false, error: String(error.message || error), source: "cloud" };
  } finally {
    cloudFixInFlight = Math.max(0, cloudFixInFlight - 1);
  }
}

/** Test helper */
export function __resetCloudFixInFlight() {
  cloudFixInFlight = 0;
}
