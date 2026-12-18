import { Agent } from "@cursor/sdk";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  Ds32Client,
  buildActionPlaybook,
  buildProcessInstanceUiUrl,
  buildTaskInstanceUiUrl,
  classifyFailure,
  extractLogHighlights,
  formatCountryDailyBoard,
  formatDurationShort,
  formatFailedList,
  formatPracticalDiagnosis,
  formatProgressReport,
  formatSimpleBoard,
  formatSlowStageJobs,
  formatStageTimesDrill,
  formatStageTimesSummary,
  formatTaskList,
  formatTieredBoard,
  getGlobalParam,
  listCountryDailyBoard,
  listSimpleBoard,
  listRunningProgress,
  listTieredBoard,
  loadDsEnv,
  resolveInstanceByCountryDate,
  WH_STAGE_NAME_RE,
  formatTaskIdentity,
  formatFailedTasksPickList,
} from "./ds32_client.mjs";
import { applyPlaybookToClassification } from "./alert_playbook.mjs";
import { enrichFailureContext } from "./deep_enrich.mjs";
import { analyzeSqlAgainstFailure } from "./sql_repo_analysis.mjs";
import { resolveCountryCode } from "./country_code.mjs";
import { parseAgentCardCommand, parseNlHostCommand } from "./nl_host_route.mjs";
import { createSessionStore } from "./session_context.mjs";
import {
  resolveChatEnrichment,
  buildEnrichmentPromptBlock,
} from "./chat_enrich.mjs";
import {
  needsAgentDeepDive,
  isAgentExplainIntent,
  buildDiagnoseDeepDivePrompt,
  buildAlertExplorePrompt,
  buildSlowInterpretPrompt,
} from "./agent_deep_dive.mjs";
import {
  buildAgentPromptOptions,
  modelOption,
  buildChatMcpServers,
  buildDsOfflineMcpServers,
  buildMetabaseMcpServers,
  loadCloudReposMap,
  normalizeCloudRepoKey,
} from "./agent_runtime.mjs";
import { listDatabases, loadMetabaseEnv, metabaseHost } from "./metabase_client.mjs";
import { waitForLiveRun } from "./run_liveness.mjs";
import {
  shouldCloudCodeAnalyze,
  runCloudCodeAnalysis,
  resolveCloudReposForCodeAnalysis,
} from "./cloud_code_analysis.mjs";
import { runCloudCodeFix } from "./cloud_code_fix.mjs";
import {
  AUCTION_LIVE_ALERT_CHAT_ID,
  formatAlertReport,
  formatAlertCard,
  materializeTaskAlert,
  markTaskNotified,
  startFailureWatcher,
} from "./failure_watcher.mjs";
import {
  buildEvidenceAwareAlertPrompt,
  gatherAlertEvidence,
  shouldUseAlertTemplate,
} from "./alert_evidence.mjs";
import { startDsAlertIngress } from "./ds_alert_ingress.mjs";
import {
  describeAlertMode,
  resolveAlertPollIntervalSeconds,
  resolveWebhookToken,
} from "./alert_mode.mjs";
import {
  welcomeCard,
  helpCard,
  confirmCard,
  doneCard,
  cancelledCard,
  diagnoseCard,
  forceSuccessPickCard,
  disabledConfirmCard,
  failedListCard,
  slowJobsCard,
  runningCard,
  boardCard,
  stageTimesSummaryCard,
  stageTimesDrillCard,
  fsWorkflowPickCard,
  fsDrillConfirmCard,
  fsQualityConfirmCard,
} from "./feishu_cards.mjs";
import {
  startCardCallbackServer,
  createConfirmStore,
} from "./card_callback.mjs";
import { createAuditLog } from "./audit_log.mjs";
import { startBoardPush, startTieredBoardPush, startStageTimesPush } from "./board_push.mjs";
import { startCountryDeadlineWatcher } from "./country_deadline_watcher.mjs";
import { createFeishuUrgentClient } from "./feishu_urgent.mjs";
import { DAILY_COUNTRIES } from "./country_schedule.mjs";
import {
  resolveSlowSqlOption,
  formatSlowSqlDetailText,
  hydrateSlowSqlFromLog,
} from "./slow_sql_store.mjs";
import { collectTopSqlRows } from "./slow_format.mjs";

loadDotEnv(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env"));

const EVENT_KEY = "im.message.receive_v1";
const DEFAULT_ALERT_PROMPT_PATH = path.join(
  os.homedir(),
  ".cursor/agents/alert/PROMPT.md",
);
const HELP_TEXT = `可以直接打字，自然语言交给 Agent（不固定句式；斜杠仍可用）。

示例（任意说法均可）：
「最近失败」「诊断 1939974」「重跑」「强制成功」
「id 分区进度」「各国天级看板」

写操作弹确认卡（点按钮或回 YES）；仍禁止改工作流定义。
告警卡可点：诊断 / 重跑 / 看日志。
快捷：/progress id  /board  /failed  /diagnose
高级：/slow /tasks /log /stage-times /mcp /status /help
换任务发「新话题」可清空 Chat 续聊上下文。`;

const CONFIRM_TTL_MS = 5 * 60 * 1000;
const autoFixInFlightByKey = new Map();
const pendingConfirms = createConfirmStore({ ttlMs: CONFIRM_TTL_MS });

/** Unified per-chat slots + lastResult (slow cache, ids, summary). */
const sessions = createSessionStore();

/** Compat Map-like: last FAILURE / diagnosed process instance — bare「重跑」. */
const lastFailureByChat = {
  get(chatId) {
    return sessions.get(chatId).processInstanceId || undefined;
  },
  set(chatId, id) {
    sessions.setProcessInstance(chatId, id);
  },
};

/** Compat Map-like: last FAILURE task — bare「强制成功」/「看日志」. */
const lastTaskByChat = {
  get(chatId) {
    return sessions.get(chatId).taskInstanceId || undefined;
  },
  set(chatId, id) {
    sessions.setTaskInstance(chatId, id);
  },
};

/** @type {Map<string, Array<{role: string, text: string}>>} */
const chatHistories = new Map();
const CHAT_HISTORY_MAX = 12;
const ALERT_HINTS = [
  "Exception",
  "DolphinScheduler",
  "beeline",
  "partition",
  "exit code",
  "工作流诊断",
  "InvalidInputException",
  "Glue",
  "JDBC",
  "任务失败",
];

/** Set by main() so p2p chats can register as alert recipients. */
let failureWatcher = null;
/** Shared config for card callback handler. */
let runtimeConfig = null;
/** Audit log for write operations (rerun / force-success). */
let auditLog = null;
function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, "utf8").split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

export function loadConfig(configPath) {
  const resolvedConfigPath = path.isAbsolute(configPath)
    ? configPath
    : path.resolve(process.cwd(), configPath);
  const raw = JSON.parse(fs.readFileSync(resolvedConfigPath, "utf8"));
  const config = {
    configPath: resolvedConfigPath,
    allowedUsers: new Set(raw.allowed_users ?? []),
    allowedChats: new Set(raw.allowed_chats ?? []),
    alertChatIds: new Set(raw.alert_chat_ids ?? []),
    projects: Object.fromEntries(
      Object.entries(raw.projects ?? {}).map(([name, projectPath]) => [
        name,
        path.resolve(projectPath),
      ]),
    ),
    model: raw.model ?? "composer-2.5",
    maxReplyChars: Number(raw.max_reply_chars ?? 6000),
    /** Feishu NL Chat: Agent.resume per chat (default on; FEISHU_CHAT_RESUME=0 to disable). */
    chatAgentResume: raw.chat_agent_resume !== false,
    /** Diagnose: auto Agent deep-dive when category is 未知/证据不足/执行失败. */
    agentDeepDiveAuto: raw.agent_deep_dive_auto !== false,
    agentDeepDiveTimeoutMs: Number(raw.agent_deep_dive_timeout_ms ?? 120_000),
    alertPromptPath: path.resolve(
      raw.alert_prompt_path ?? DEFAULT_ALERT_PROMPT_PATH,
    ),
    alertCwd: path.resolve(raw.alert_cwd ?? path.dirname(resolvedConfigPath)),
    dsProjectCode: String(raw.ds_project_code || process.env.DS_PROJECT_CODE || ""),
    dsReadonly: raw.ds_readonly !== false && process.env.DS_READONLY !== "false",
    sqlRepoPath: raw.sql_repo_path
      ? path.resolve(raw.sql_repo_path)
      : path.resolve(os.homedir(), "data-analysis-tiktok"),
    enablePrLookup: raw.enable_pr_lookup !== false,
    hiveProbe: (() => {
      const h = raw.hive_probe || {};
      return {
        enabled: h.enabled !== false,
        /** Alerts: default off (SHOW PARTITIONS can be slow). Diagnose: on. */
        onAlert: h.on_alert === true,
        onDiagnose: h.on_diagnose !== false,
        jdbcUrl:
          h.jdbc_url ||
          process.env.HIVE_JDBC_URL ||
          "jdbc:hive2://127.0.0.1:10001",
        jdbcJar: (() => {
          const fromCfg = h.jdbc_jar || process.env.HIVE_JDBC_JAR || "";
          if (fromCfg) return fromCfg;
          const ecsJar = "/app/lib/hive-jdbc-standalone.jar";
          try {
            if (fs.existsSync(ecsJar)) return ecsJar;
          } catch {
            /* ignore */
          }
          return "";
        })(),
        timeoutMs: Number(h.timeout_ms ?? 90_000),
      };
    })(),
    alertWatch: (() => {
      const w = raw.alert_watch || {};
      const statePath = path.resolve(
        path.dirname(resolvedConfigPath),
        w.state_path || ".data/alert-watch-state.json",
      );
      return {
        enabled: w.enabled !== false,
        intervalSeconds: Number(w.interval_seconds ?? 90),
        /** Used when ds_alert_webhook.prefer_push — slower compensation scan. */
        fallbackIntervalSeconds: Number(w.fallback_interval_seconds ?? 600),
        lookbackMinutes: Number(w.lookback_minutes ?? 180),
        pageSize: Number(w.page_size ?? 50),
        maxPages: Number(w.max_pages ?? 8),
        maxPerTick: Number(w.max_per_tick ?? 5),
        /** Wait for DS auto-retry before push; skip if workflow/task already SUCCESS. */
        healHoldMinutes: Number(w.heal_hold_minutes ?? 15),
        fetchLog: w.fetch_log !== false,
        autoRegister: w.auto_register !== false,
        notifyUserIds: Array.isArray(w.notify_user_ids) ? w.notify_user_ids : [],
        notifyChatIds: Array.isArray(w.notify_chat_ids) ? w.notify_chat_ids : [],
        auctionLiveChatId: String(w.auction_live_chat_id || AUCTION_LIVE_ALERT_CHAT_ID),
        statePath,
        dedupePath: path.resolve(
          path.dirname(resolvedConfigPath),
          w.dedupe_path || ".data/alert-dedupe.json",
        ),
      };
    })(),
    dsAlertWebhook: (() => {
      const d = raw.ds_alert_webhook || {};
      return {
        enabled: d.enabled === true,
        port: Number(d.port ?? 18766),
        path: d.path || "/ds-alert",
        bind: d.bind || "127.0.0.1",
        token: String(d.token || process.env.DS_ALERT_WEBHOOK_TOKEN || ""),
        /** When webhook enabled, default prefer_push=true (poll becomes fallback). */
        preferPush: d.enabled === true && d.prefer_push !== false,
      };
    })(),
    feishuCardCallback: (() => {
      const c = raw.feishu_card_callback || {};
      return {
        /** Default on so confirm buttons work when tunnel/URL is configured. */
        enabled: c.enabled !== false,
        port: Number(c.port ?? 18767),
        path: c.path || "/feishu/card",
        bind: c.bind || "127.0.0.1",
        verificationToken: String(
          c.verification_token || process.env.FEISHU_VERIFICATION_TOKEN || "",
        ),
        encryptKey: String(c.encrypt_key || process.env.FEISHU_ENCRYPT_KEY || ""),
      };
    })(),
    boardPush: (() => {
      const bp = raw.board_push || {};
      return {
        enabled: bp.enabled === true,
        chatId: String(bp.chat_id || ""),
        hours: Array.isArray(bp.hours) ? bp.hours.map(Number) : [9, 11, 15, 19],
        minute: Number(bp.minute ?? 0),
      };
    })(),
    countryDeadlineWatch: (() => {
      const watch = raw.country_deadline_watch || {};
      return {
        enabled: watch.enabled === true,
        chatId: String(watch.chat_id || raw.board_push?.chat_id || ""),
        countries: Array.isArray(watch.countries) && watch.countries.length
          ? [...new Set(watch.countries.map((country) => String(country).toLowerCase()))]
          : DAILY_COUNTRIES,
        statePath: path.resolve(path.dirname(resolvedConfigPath), watch.state_path || ".data/country-deadline-state.json"),
        queryTimeoutMs: Number(watch.query_timeout_ms ?? 45_000),
      };
    })(),
    tieredBoardPush: (() => {
      const tbp = raw.tiered_board_push || {};
      return {
        enabled: tbp.enabled === true,
        chatId: String(tbp.chat_id || ""),
        hour: Number(tbp.hour ?? 15),
        minute: Number(tbp.minute ?? 0),
      };
    })(),
    stageTimesPush: (() => {
      const stp = raw.stage_times_push || {};
      return {
        enabled: stp.enabled === true,
        chatId: String(stp.chat_id || ""),
        hour: Number(stp.hour ?? 18),
        minute: Number(stp.minute ?? 0),
        // Pilot: only "id" for now. Add more two-letter codes here to extend — no code change needed.
        countries: Array.isArray(stp.countries) && stp.countries.length
          ? stp.countries.map((c) => String(c).toLowerCase())
          : ["id"],
      };
    })(),
    cloudRepos: loadCloudReposMap(
      Object.prototype.hasOwnProperty.call(raw, "cloud_repos") ? raw.cloud_repos : {},
    ),
    defaultCloudRepoKey: normalizeCloudRepoKey(
      raw.default_cloud_repo_key || raw.default_ds_project || "tiktok",
    ),
    /** Cloud code analysis for diagnose/alert. Default off unless explicitly true. */
    cloudCodeOnDiagnose: raw.cloud_code_on_diagnose === true,
    cloudCodeOnAlert: raw.cloud_code_on_alert === true,
    cloudCodeTimeoutMs: Number(raw.cloud_code_timeout_ms ?? 120_000),
    /** Attach read-only ds-offline MCP to Feishu Chat Agent. Default on. */
    agentMcpDs: raw.agent_mcp_ds !== false,
    /** Attach read-only Metabase MCP when METABASE_API_KEY is set. Default on. */
    agentMcpMetabase: raw.agent_mcp_metabase !== false,
  };
  // Merge allowlist.json (committed to git) into allowed_users / notify_user_ids
  const allowlistPath = path.resolve(path.dirname(resolvedConfigPath), "allowlist.json");
  if (fs.existsSync(allowlistPath)) {
    const al = JSON.parse(fs.readFileSync(allowlistPath, "utf8"));
    for (const id of al.allowed_users ?? []) config.allowedUsers.add(id);
    for (const id of al.notify_user_ids ?? []) {
      if (!config.alertWatch.notifyUserIds.includes(id)) {
        config.alertWatch.notifyUserIds.push(id);
      }
    }
  }

  // board_push chat is implicitly allowed to send commands
  if (config.boardPush?.enabled && config.boardPush?.chatId) {
    config.alertChatIds.add(config.boardPush.chatId);
  }
  if (config.stageTimesPush?.enabled && config.stageTimesPush?.chatId) {
    config.alertChatIds.add(config.stageTimesPush.chatId);
  }
  if (config.countryDeadlineWatch?.enabled && config.countryDeadlineWatch?.chatId) {
    config.alertChatIds.add(config.countryDeadlineWatch.chatId);
  }
  // Auction alerts are pushed here; the same group must be able to @ the bot.
  if (config.alertWatch?.auctionLiveChatId) {
    config.alertChatIds.add(config.alertWatch.auctionLiveChatId);
  }

  // Effective poll interval after webhook mode is known
  config.alertWatch.effectiveIntervalSeconds = resolveAlertPollIntervalSeconds(config);
  return config;
}

export function parseContent(content) {
  if (!content) return "";
  try {
    const decoded = JSON.parse(content);
    if (typeof decoded?.text === "string") return decoded.text.trim();
  } catch {
    // Plain text content is fine.
  }
  return String(content).trim();
}

export function parseMessage(payload) {
  const event = payload.event ?? payload;
  const message = typeof event.message === "object" && event.message ? event.message : {};
  const sender = typeof event.sender === "object" && event.sender ? event.sender : {};

  const messageId = firstString(event.message_id, message.message_id, event.open_message_id);
  const chatId = firstString(event.chat_id, message.chat_id, event.chat?.chat_id);
  const chatType = firstString(event.chat_type, message.chat_type, event.chat?.chat_type);
  const senderId = firstString(
    event.sender_id,
    sender.sender_id?.open_id,
    sender.sender_id?.user_id,
  );
  const text = parseContent(firstString(event.content, message.content));

  if (!messageId || !chatId || !chatType || !senderId) return null;
  return { messageId, chatId, chatType, senderId, text };
}

/** Strip leading @mentions so group 「@bot /progress id」 parses as a slash command. */
export function stripBotMention(text) {
  return String(text || "")
    .replace(/^(?:\s*(?:@_user_\d+|@[\w.\-｜|\u4e00-\u9fff]+))+\s*/iu, "")
    .trim();
}

export function parseCommand(text) {
  const trimmed = stripBotMention(text);
  if (!trimmed.startsWith("/")) return null;
  const parts = trimmed.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  return parts.map((part) => part.replace(/^(['"])(.*)\1$/, "$2"));
}

export function looksLikeAlert(text) {
  const body = String(text ?? "").trim();
  if (body.length < 40) return false;
  return ALERT_HINTS.some((hint) => body.includes(hint));
}

export function isAlertChat(config, chatId) {
  return config.alertChatIds.has(chatId);
}

/**
 * Feishu IM text (--text) does not render Markdown.
 * Strip **, ###, fences, and flatten |tables| so Agent replies stay readable.
 */
export function sanitizeFeishuReply(text) {
  let s = String(text || "").replace(/\r\n/g, "\n");
  // fenced code blocks → keep inner text
  s = s.replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, body) => String(body || "").trimEnd());
  const lines = s.split("\n");
  const out = [];
  for (const raw of lines) {
    let line = raw.replace(/\s+$/g, "");
    if (/^\s*\|?\s*:?-{2,}\s*(\|\s*:?-{2,}\s*)+\|?\s*$/.test(line)) continue;
    if (/^\s*\|.+\|\s*$/.test(line)) {
      const cells = line
        .split("|")
        .map((c) => c.trim())
        .filter(Boolean)
        .map(stripInlineMarkdown);
      if (cells.length >= 2) out.push(`· ${cells.join(" — ")}`);
      else if (cells.length === 1) out.push(`· ${cells[0]}`);
      continue;
    }
    // ATX headings → plain title line
    line = line.replace(/^\s{0,3}#{1,6}\s+/, "");
    // list markers
    line = line.replace(/^\s*[-*+]\s+/, "· ");
    line = stripInlineMarkdown(line);
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function stripInlineMarkdown(line) {
  let s = String(line || "");
  // bold / italic
  s = s.replace(/\*\*\*(.+?)\*\*\*/g, "$1");
  s = s.replace(/\*\*(.+?)\*\*/g, "$1");
  s = s.replace(/__(.+?)__/g, "$1");
  s = s.replace(/(?<!\w)\*(?!\s)(.+?)(?<!\s)\*(?!\w)/g, "$1");
  s = s.replace(/(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)/g, "$1");
  // inline code / links
  s = s.replace(/`([^`]+)`/g, "$1");
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1");
  // leftover heading/emphasis markers
  s = s.replace(/^\s*>\s?/, "");
  return s;
}

export function looksLikeMcpQuestion(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  return (
    /^\/?mcp\b/i.test(t) ||
    /mcp\s*状态|mcp状态|MCP\s*(连|通|好不好|挂了|可用)/i.test(t) ||
    /有没有\s*mcp|mcp\s*连上|ds-offline\s*mcp|Cursor\s*MCP/i.test(t)
  );
}

/** Bot / DS 连通性、帮助 — 免 Agent。 */
export function looksLikeBotStatus(text) {
  const t = String(text || "").trim();
  if (!t || t.length > 80) return false;
  if (looksLikeMcpQuestion(t)) return false;
  if (/^(help|\/help|帮助|你好|在吗|hello)$/i.test(t)) return true;
  return (
    /bot\s*(在|还)?(运行|在跑|活着)|还在运行吗|在线吗|活着吗/i.test(t) ||
    /^(状态|\/status)\b/i.test(t) ||
    /ds\s*(通|连|状态)|token\s*(失效|过期|坏)|告警\s*(轮询|在跑吗)/i.test(t)
  );
}

/**
 * Feishu Chat Agent uses SDK-mounted ds-offline MCP. Probe DS REST + MCP file.
 */
export async function formatMcpArchitectureStatus(config) {
  const env = loadDsEnv();
  const repoRoot =
    config.projects?.remote ||
    config.alertCwd ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const mcpPath = path.join(repoRoot, "mcp/ds-server.mjs");
  const mcpFile = fs.existsSync(mcpPath);
  const mcpServers = buildDsOfflineMcpServers({
    projectCode: config.dsProjectCode || env.projectCode,
    repoRoot,
    allowWrite: false,
  });
  const metabaseServers = buildMetabaseMcpServers({ repoRoot });
  const metabaseEnv = loadMetabaseEnv();

  let dsLine = "未配置（缺 DS_API_URL / TOKEN）";
  if (env.apiUrl && env.apiToken) {
    try {
      const ds = getDsClient(config);
      await ds.listProcessInstances({ pageSize: 1 });
      let host = env.apiUrl;
      try {
        host = new URL(env.apiUrl).host;
      } catch {
        // keep
      }
      dsLine = `通（${host}）`;
    } catch (error) {
      dsLine = `失败：${error.message}`;
    }
  }

  let metabaseLine = "未挂载（缺 METABASE_API_KEY）";
  if (config.agentMcpMetabase === false) {
    metabaseLine = "关（agent_mcp_metabase=false）";
  } else if (!/^https:\/\//i.test(metabaseEnv.url)) {
    metabaseLine = "未挂载（METABASE_URL 必须是 https）";
  } else if (metabaseServers) {
    try {
      const dbs = await listDatabases({ timeoutMs: 15_000 });
      metabaseLine = `开（stdio metabase，只读，${metabaseHost(metabaseEnv.url)}，${dbs.length} 个库）`;
    } catch (error) {
      metabaseLine = `已配置但探活失败：${error.message}`;
    }
  }

  return [
    "【飞书 Agent ↔ DS / Metabase】",
    "",
    `DS 连通：${dsLine}`,
    `项目：${config.dsProjectCode || env.projectCode || "(unset)"}`,
    `只读：${config.dsReadonly ? "是" : "否（可 /rerun，经确认卡）"}`,
    `Chat Agent MCP：${config.agentMcpDs === false ? "关（agent_mcp_ds=false）" : mcpServers ? "开（stdio ds-offline，只读）" : "未挂载（缺凭证或 mcp/ds-server.mjs）"}`,
    `Metabase：${metabaseLine}`,
    `mcp/ds-server.mjs：${mcpFile ? "有" : "无"}`,
    "",
    "自然语言 Chat：local Agent + 只读 MCP ds_* / mb_*",
    "查数：Metabase mb_query / mb_execute_card（单条 SELECT）；密钥只在环境变量",
    "写操作：宿主确认卡 / YES（Chat MCP 永不挂 ds_rerun，Metabase 无写入工具）",
    "Cloud 读 pipeline SQL：仅 /diagnose / 告警 cloud_code（与 Chat 分离）",
    "IDE Cursor MCP（~/.cursor/mcp.json）与飞书会话相互独立",
  ].join("\n");
}

// Force-success is only allowed on leaf QUALITY TASK nodes (taskType=SHELL, name~=QUALITY TASK).
// Prevents accidentally skipping stage-level or sub-workflow nodes.
const FORCE_SUCCESS_TASK_NAME_RE = /quality[\s_-]?task/i;

const KNOWN_PROJECTS = {
  tiktok:  { code: "9892432515424",  label: "TikTok 天级" },
  daily:   { code: "9892432515424",  label: "TikTok 天级" },
  amazon:  { code: "15468494076768", label: "Amazon" },
  amz:     { code: "15468494076768", label: "Amazon" },
  shopee:  { code: "16419399873888", label: "Shopee" },
  tiered:  { code: "9903013351008",  label: "分级任务" },
  hourly:  { code: "9892430281952",  label: "小时任务" },
  test:    { code: "9895112718944",  label: "测试库" },
};

// Map<chatId, projectKey> — session-level project switch via /use
const sessionProjectByChat = new Map();

function getEffectiveProjectCode(chatId, override, config) {
  const env = loadDsEnv();
  const defaultCode = config.dsProjectCode || env.projectCode;
  const key = String(override || sessionProjectByChat.get(chatId) || "").toLowerCase();
  if (!key) return defaultCode;
  const p = KNOWN_PROJECTS[key];
  if (p) return p.code;
  if (/^\d+$/.test(key)) return key;
  return defaultCode;
}

function projectLabel(codeOrKey) {
  const key = String(codeOrKey || "").toLowerCase();
  const byKey = KNOWN_PROJECTS[key];
  if (byKey) return byKey.label;
  const byCode = Object.values(KNOWN_PROJECTS).find((p) => p.code === codeOrKey);
  return byCode ? byCode.label : codeOrKey;
}

function getDsClient(config, projectCode = null) {
  const env = loadDsEnv();
  return new Ds32Client({
    apiUrl: env.apiUrl,
    apiToken: env.apiToken,
    projectCode: projectCode || config.dsProjectCode || env.projectCode,
  });
}

/**
 * Parse [project] [country] [YYYY-MM-DD] [nodeName] from command args.
 * If command[1] is a plain number or #id, returns it as instanceId (legacy).
 * Returns { projectCode, country, dataDate, instanceId, nodeName }.
 */
export function parseInstanceLookupArgs(command, chatId, config) {
  const args = command.slice(1);
  let idx = 0;

  const first = String(args[idx] || "").toLowerCase();
  if (!first) {
    return { projectCode: getEffectiveProjectCode(chatId, null, config), country: null, dataDate: null, instanceId: null, nodeName: null };
  }
  const asId = parseNumericIdToken(first);
  if (asId != null) {
    return {
      projectCode: getEffectiveProjectCode(chatId, null, config),
      country: null,
      dataDate: null,
      instanceId: asId,
      nodeName: args.slice(idx + 1).join(" ").trim() || null,
    };
  }

  let projectOverride = null;
  if (KNOWN_PROJECTS[first]) {
    projectOverride = first;
    idx++;
  }

  const countryArg = String(args[idx] || "").toLowerCase();
  let country = null;
  if (countryArg && /^[a-z]{2}$/.test(countryArg)) {
    country = countryArg;
    idx++;
  }

  const rawDateArg = String(args[idx] || "");
  let dataDate = null;
  const dateArg = /^\d{8}$/.test(rawDateArg)
    ? `${rawDateArg.slice(0, 4)}-${rawDateArg.slice(4, 6)}-${rawDateArg.slice(6, 8)}`
    : rawDateArg;
  if (dateArg && /^\d{4}-\d{2}-\d{2}$/.test(dateArg)) {
    dataDate = dateArg;
    idx++;
  }

  // Everything remaining is an optional node/sub-process name filter
  const nodeName = args.slice(idx).join(" ").trim() || null;

  return {
    projectCode: getEffectiveProjectCode(chatId, projectOverride, config),
    country,
    dataDate,
    instanceId: null,
    nodeName,
  };
}

/** Accept `123` or `#123` as a numeric instance/task id. */
export function parseNumericIdToken(token) {
  const s = String(token || "").trim();
  if (!/^#?\d+$/.test(s)) return null;
  const n = Number(s.replace(/^#/, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Collect QUALITY TASK nodes eligible for force-success from a workflow instance.
 * - Checks direct failed tasks (non-SUB_PROCESS).
 * - Drills into failed SUB_PROCESS tasks via getSubProcessInstanceId.
 * - nodeName: if provided, only drills into sub-processes whose name includes this string.
 * Each result includes _parentName (sub-process task name) when nested.
 */
async function collectEligibleFsTasks(ds, processInstanceId, { nodeName = null, maxDepth = 5, _depth = 0, _parentName = null } = {}) {
  if (_depth >= maxDepth) return [];

  let page = await ds.listTaskInstances({ processInstanceId, stateType: "FAILURE", pageSize: 50 });
  let failed = page?.totalList || [];
  if (!failed.length) {
    page = await ds.listTaskInstances({ processInstanceId, pageSize: 100 });
    failed = (page?.totalList || []).filter((t) => /FAILURE|KILL/i.test(String(t.state || "")));
  }

  const eligible = [];
  for (const t of failed) {
    if (t.taskType === "SUB_PROCESS") {
      // If this node matches nodeName → clear filter so all QUALITY TASKs inside are collected.
      // If it doesn't match → keep searching deeper with the same filter.
      // If no nodeName → drill into all sub-processes.
      const nodeNameMatches = !nodeName || String(t.name || "").toLowerCase().includes(nodeName.toLowerCase());
      try {
        const childId = await ds.getSubProcessInstanceId(t.id);
        if (!childId) continue;
        const childEligible = await collectEligibleFsTasks(ds, childId, {
          nodeName: nodeNameMatches ? null : nodeName,
          maxDepth,
          _depth: _depth + 1,
          _parentName: t.name || _parentName,
        });
        for (const ct of childEligible) {
          eligible.push({ ...ct, _parentName: ct._parentName || t.name || null });
        }
      } catch {
        // ignore drill-down failure for individual sub-process
      }
    } else if (!nodeName && FORCE_SUCCESS_TASK_NAME_RE.test(t.name || "")) {
      // nodeName=null means either no filter or we're inside the matched subtree
      eligible.push({ ...t, _parentName: _parentName || null });
    }
  }
  return eligible;
}

async function runCommand(config, command, message) {
  const name = command[0].replace(/^\//, "");
  if (name === "status") {
    const projectNames = Object.keys(config.projects).sort().join(", ") || "(none)";
    const alertChats = [...config.alertChatIds].join(", ") || "(none)";
    const webhook = process.env.CURSOR_WEBHOOK_ALERT_URL ? "configured" : "local-agent";
    const env = loadDsEnv();
    const dsReady = Boolean(env.apiUrl && env.apiToken);
    const watch = config.alertWatch;
    return (
      `online\nprojects: ${projectNames}\nalert_chats: ${alertChats}\nalert_backend: ${webhook}\n` +
      `ds: ${dsReady ? "configured" : "missing"}\n` +
      `ds_project: ${config.dsProjectCode || env.projectCode || "(none)"}\n` +
      `ds_readonly: ${config.dsReadonly ? "yes" : "no"}\n` +
      `ds_api: ${env.apiUrl || "(none)"}\n` +
      `alert_watch: ${watch?.enabled ? "on" : "off"}` +
      (watch?.enabled
        ? ` every ${watch.effectiveIntervalSeconds ?? watch.intervalSeconds}s lookback ${watch.lookbackMinutes}m`
        : "") +
      `\nalert_mode: ${describeAlertMode(config)}` +
      `\nds_push: ${config.dsAlertWebhook?.enabled ? `on :${config.dsAlertWebhook.port}${config.dsAlertWebhook.path}` : "off"}` +
      `\ncard_callback: ${config.feishuCardCallback?.enabled ? `on :${config.feishuCardCallback.port}${config.feishuCardCallback.path}` : "off"}` +
      `\nagent_chat: local+mcp` +
      (config.agentMcpDs === false ? " (ds mcp off)" : "") +
      (config.agentMcpMetabase === false ? " (metabase off)" : "") +
      `\ncloud_code: diagnose=${config.cloudCodeOnDiagnose ? "on" : "off"} alert=${config.cloudCodeOnAlert ? "on" : "off"}` +
      `\nmcp: 飞书 Chat 挂 ds-offline` +
      (config.agentMcpMetabase === false
        ? ""
        : process.env.METABASE_API_KEY
          ? " + metabase"
          : "（metabase 缺 METABASE_API_KEY）") +
      "；详询 /mcp"
    );
  }
  if (name === "help") {
    return {
      card: helpCard({ dsReadonly: config.dsReadonly }),
      text: HELP_TEXT,
    };
  }
  if (name === "mcp") return formatMcpArchitectureStatus(config);
  if (name === "use" || name === "switch-project") {
    const key = String(command[1] || "").toLowerCase();
    if (!key) {
      const cur = sessionProjectByChat.get(message?.chatId);
      const curLabel = cur ? projectLabel(cur) : `默认（${projectLabel(config.dsProjectCode)}）`;
      const list = Object.entries(KNOWN_PROJECTS)
        .filter(([, v], i, arr) => arr.findIndex(([, vv]) => vv.code === v.code) === i)
        .map(([k, v]) => `${k} → ${v.label}（${v.code}）`)
        .join("\n");
      return `当前项目：${curLabel}\n\n可切换：\n${list}\n\n用法：/use <名称>`;
    }
    if (!KNOWN_PROJECTS[key]) {
      const keys = [...new Set(Object.keys(KNOWN_PROJECTS))].join(" ");
      return `未知项目「${key}」，可选：${keys}`;
    }
    sessionProjectByChat.set(message.chatId, key);
    if (message?.chatId) {
      sessions.setLastIntent(message.chatId, "use", {
        projectCode: String(KNOWN_PROJECTS[key].code),
      });
    }
    const p = KNOWN_PROJECTS[key];
    const cloudKey = normalizeCloudRepoKey(key);
    const cloud = config.cloudRepos?.[cloudKey] || config.cloudRepos?.tiktok;
    const cloudLine =
      (config.cloudCodeOnDiagnose || config.cloudCodeOnAlert) && cloud?.url
        ? `\n诊断/告警代码仓（Cloud）：${cloud.url}@${cloud.startingRef || "main"}`
        : "";
    return `已切换到 **${p.label}**（project: ${p.code}）\n本群后续指令均使用此项目（Chat=local+MCP）。${cloudLine}\n恢复默认：/use tiktok`;
  }
  if (name === "board" || name === "countries" || name === "country-board") {
    const projectOverride = KNOWN_PROJECTS[String(command[1] || "").toLowerCase()] ? command[1] : null;
    const projectCode = getEffectiveProjectCode(message?.chatId, projectOverride, config);
    const ds = getDsClient(config, projectCode);
    if (projectCode === KNOWN_PROJECTS.tiktok.code) {
      const board = await listCountryDailyBoard(ds, {});
      const text = formatCountryDailyBoard(board);
      if (message?.chatId) {
        sessions.setLastIntent(message.chatId, "board", {
          projectCode: String(projectCode || ""),
          summary: String(text).slice(0, 500),
        });
      }
      return { card: boardCard(board), text };
    }
    if (projectCode === KNOWN_PROJECTS.tiered.code) {
      const board = await listTieredBoard(ds, {});
      return {
        card: boardCard({ ...board, cardTitle: `📊 分级看板 · T-2 ${board.targetDate || "?"}`, overdueLabel: "超时未完成" }),
        text: formatTieredBoard(board),
      };
    }
    const board = await listSimpleBoard(ds, {});
    return { card: boardCard(board), text: formatSimpleBoard(board) };
  }
  if (name === "progress" || name === "status-country") {
    // /progress              → all RUNNING (effective project)
    // /progress <project>    → one-off project override
    // /progress id|vn|th…   → filter by country
    const raw = String(command[1] || "").trim().toLowerCase();
    const projectOverride = KNOWN_PROJECTS[raw] ? raw : null;
    const country = projectOverride
      ? null
      : resolveCountryCode(raw) || (raw && /^[a-z]{2}$/.test(raw) ? raw : null) || null;
    const projectCode = getEffectiveProjectCode(message?.chatId, projectOverride, config);
    const ds = getDsClient(config, projectCode);
    const result = await listRunningProgress(ds, { country, pageSize: 20 });
    const env = loadDsEnv();
    const progressText = formatProgressReport(result);
    if (message?.chatId) {
      sessions.setLastIntent(message.chatId, "progress", {
        projectCode: String(projectCode || ""),
        country: country || null,
        summary: String(progressText).slice(0, 500),
      });
    }
    return {
      card: runningCard({
        enrich: result.enrich,
        total: result.page?.total,
        uiUrlBuilder: (inst) =>
          buildProcessInstanceUiUrl({
            apiUrl: env?.apiUrl,
            projectCode,
            processInstanceId: inst.id,
          }),
      }),
      text: progressText,
    };
  }
  if (name === "failed") {
    const firstArg = String(command[1] || "").toLowerCase();
    const projectOverride = KNOWN_PROJECTS[firstArg] ? firstArg : null;
    const n = Math.min(Math.max(Number(projectOverride ? command[2] : command[1]) || 8, 1), 20);
    const projectCode = getEffectiveProjectCode(message?.chatId, projectOverride, config);
    const ds = getDsClient(config, projectCode);
    const page = await ds.listProcessInstances({ stateType: "FAILURE", pageSize: n });
    const top = page?.totalList?.[0];
    if (top?.id && message?.chatId) lastFailureByChat.set(message.chatId, Number(top.id));

    // Best-effort country/dataDate enrich for the rows the card actually renders (capped at 8).
    const enrich = [];
    for (const row of (page?.totalList || []).slice(0, 8)) {
      try {
        const inst = await ds.getProcessInstance(row.id);
        enrich.push({
          id: row.id,
          country: getGlobalParam(inst, "country_code") || null,
          dataDate: getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day") || null,
        });
      } catch (err) {
        console.error(`[failed] context lookup failed for #${row.id}: ${err.message}`);
      }
    }

    const text = formatFailedList(page, { enrich });
    if (message?.chatId) {
      const ids = (page?.totalList || [])
        .map((r) => Number(r.id))
        .filter((id) => Number.isFinite(id) && id > 0)
        .slice(0, 10);
      sessions.setLastIntent(message.chatId, "failed", {
        projectCode: String(projectCode || ""),
        processInstanceId: top?.id
          ? Number(top.id)
          : sessions.get(message.chatId).processInstanceId,
        failedIds: ids,
        summary: String(text).slice(0, 500),
      });
    }
    const env = loadDsEnv();
    return {
      card: failedListCard({
        rows: page?.totalList || [],
        total: page?.total,
        dsReadonly: config.dsReadonly,
        projectCode,
        enrich,
        uiUrlBuilder: (row) =>
          buildProcessInstanceUiUrl({
            apiUrl: env.apiUrl,
            projectCode,
            processInstanceId: row.id,
            processDefinitionCode: row.processDefinitionCode,
          }),
      }),
      text,
    };
  }
  if (name === "tasks") {
    const id = Number(command[1]);
    if (!id) return "Usage: /tasks <processInstanceId>";
    const projectCode = getEffectiveProjectCode(message?.chatId, null, config);
    const ds = getDsClient(config, projectCode);
    const page = await ds.listTaskInstances({ processInstanceId: id });
    return formatTaskList(id, page);
  }
  if (name === "slow") {
    // Default: US+ID 各自最新 SUCCESS 天级 → 数仓 stage → Beeline Top SQL（不含 RUNNING）
    // /slow
    // /slow sql 10              — 列出 Beeline SQL≥10m（优先用本群上次扫描缓存）
    // /slow date 2026-10-26
    // /slow wh us | /slow wh id
    // /slow all …              — 任意 stage（含前置检测）
    // /slow id <processInstanceId> …
    const args = command.slice(1);
    let projectCode = null;
    let pageSize = 50;
    let maxPages = 10;
    let stageMin = 15;
    let jobMin = 5;
    let processInstanceId = null;
    let country = null;
    /** @type {string[]|null} */
    let countries = ["us", "id"];
    let dataDate = null;
    let latestSuccessByCountry = true;
    let stageNameRe = WH_STAGE_NAME_RE;
    let nestDepth = 1;
    let enrichSql = true;
    /** @type {number} Beeline statement floor minutes; 0 = default Top8 card */
    let sqlMinMinutes = 0;
    let preferSlowCache = false;

    const parseTailNums = (from, { defaultPage = 50 } = {}) => {
      const a = args[from];
      const b = args[from + 1];
      const c = args[from + 2];
      if (a != null && /^\d{4}-\d{2}-\d{2}$/.test(String(a))) {
        dataDate = String(a);
        pageSize = Math.min(Math.max(Number(b || defaultPage) || defaultPage, 1), 50);
        stageMin = Number(c || 15) || 15;
        jobMin = Number(args[from + 3] || 5) || 5;
        return;
      }
      if (a != null && Number.isNaN(Number(a))) {
        country = String(a).toLowerCase();
        countries = [country];
        pageSize = Math.min(Math.max(Number(b || defaultPage) || defaultPage, 1), 50);
        stageMin = Number(c || 15) || 15;
        jobMin = Number(args[from + 3] || 5) || 5;
      } else {
        pageSize = Math.min(Math.max(Number(a || defaultPage) || defaultPage, 1), 50);
        stageMin = Number(b || 15) || 15;
        jobMin = Number(c || 5) || 5;
      }
    };

    if (args[0] === "sql" || args[0] === "minsql" || args[0] === "min-sql") {
      sqlMinMinutes = Number(args[1] || 10) || 10;
      preferSlowCache = true;
      // optional: /slow sql 10 date 2026-10-26 → force rescan
      if (args[2] === "date" && /^\d{4}-\d{2}-\d{2}$/.test(String(args[3] || ""))) {
        dataDate = String(args[3]);
        preferSlowCache = false;
      } else if (args[2] === "refresh" || args[2] === "rescan") {
        preferSlowCache = false;
      }
    } else if (args[0] === "all" || args[0] === "any") {
      stageNameRe = null;
      nestDepth = 0;
      enrichSql = false;
      latestSuccessByCountry = false;
      countries = null;
      parseTailNums(1, { defaultPage: 20 });
    } else if (args[0] === "date" || args[0] === "--date") {
      dataDate = String(args[1] || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dataDate)) {
        return "Usage: /slow date YYYY-MM-DD\n例：/slow date 2026-10-26";
      }
      parseTailNums(2, { defaultPage: 50 });
    } else if (args[0] === "countries" && (args[1] === "all" || args[1] === "any")) {
      countries = null;
      latestSuccessByCountry = false;
      parseTailNums(2, { defaultPage: 25 });
    } else if (args[0] === "recent") {
      latestSuccessByCountry = false;
      parseTailNums(1, { defaultPage: 25 });
    } else if (args[0] === "nosql" || args[0] === "no-sql") {
      enrichSql = false;
      parseTailNums(1, { defaultPage: 50 });
    } else if (args[0] === "wh" || args[0] === "warehouse" || args[0] === "layers") {
      parseTailNums(1, { defaultPage: 50 });
    } else if (args[0] === "project" || args[0] === "--project") {
      const rawArg = String(args[1] || "");
      if (!rawArg) {
        return "Usage: /slow project <名称或projectCode> [n] [stageMinutes] [jobMinutes]\n可选名称：tiktok amazon shopee tiered hourly test";
      }
      projectCode = getEffectiveProjectCode(message?.chatId, rawArg, config);
      if (args[2] === "all" || args[2] === "any") {
        stageNameRe = null;
        nestDepth = 0;
        enrichSql = false;
        latestSuccessByCountry = false;
        pageSize = Math.min(Math.max(Number(args[3] || 20) || 20, 1), 50);
        stageMin = Number(args[4] || 15) || 15;
        jobMin = Number(args[5] || 5) || 5;
      } else {
        pageSize = Math.min(Math.max(Number(args[2] || 50) || 50, 1), 50);
        stageMin = Number(args[3] || 15) || 15;
        jobMin = Number(args[4] || 5) || 5;
      }
    } else if (args[0] === "id" || args[0] === "--id") {
      processInstanceId = Number(args[1]);
      if (!processInstanceId) {
        return "Usage: /slow id <processInstanceId> [stageMinutes] [jobMinutes]\n指定日：/slow date YYYY-MM-DD\n默认：US+ID 最新 SUCCESS 天级 + Beeline SQL";
      }
      countries = null;
      latestSuccessByCountry = false;
      if (args[2] === "all" || args[2] === "any") {
        stageNameRe = null;
        nestDepth = 0;
        enrichSql = false;
        stageMin = Number(args[3] || 15) || 15;
        jobMin = Number(args[4] || 5) || 5;
      } else {
        stageMin = Number(args[2] || 15) || 15;
        jobMin = Number(args[3] || 5) || 5;
      }
    } else if (args[0] && /^\d{4}-\d{2}-\d{2}$/.test(String(args[0]))) {
      dataDate = String(args[0]);
      parseTailNums(1, { defaultPage: 50 });
    } else {
      parseTailNums(0, { defaultPage: 50 });
    }
    const effectiveCode = projectCode || getEffectiveProjectCode(message?.chatId, null, config);
    const env = loadDsEnv();
    const sqlMinSec = sqlMinMinutes > 0 ? sqlMinMinutes * 60 : 0;
    const sqlLimit = sqlMinSec > 0 ? 40 : 8;

    let result = null;
    const sess = message?.chatId ? sessions.get(message.chatId) : null;
    if (
      preferSlowCache &&
      sessions.hasSlowCache(message?.chatId) &&
      String(sess?.projectCode || "") === String(effectiveCode)
    ) {
      result = sess.slowResult;
      console.error(
        `[slow] reuse cache chat=${message.chatId} sql≥${sqlMinMinutes}m hits=${result.hits.length}`,
      );
    } else {
      const ds = getDsClient(config, effectiveCode);
      const useLatest =
        latestSuccessByCountry && !processInstanceId && Boolean(countries?.length || country);
      result = await ds.findSlowStageJobs({
        projectCode: effectiveCode,
        pageSize,
        maxPages: processInstanceId ? 1 : maxPages,
        processInstanceId,
        stageMinSec: stageMin * 60,
        jobMinSec: jobMin * 60,
        country,
        countries: country ? [country] : countries,
        dataDate,
        latestSuccessByCountry: useLatest,
        stageNameRe,
        nestDepth,
        enrichSql,
        // 0 = 命中的数仓 leaf job 全量拉 Beeline，再按 SQL 秒数全局排
        enrichJobLimit: 0,
        stmtTopK: sqlMinSec > 0 ? 40 : 5,
        stmtMinSec: sqlMinSec > 0 ? sqlMinSec : 60,
      });
    }

    const body = formatSlowStageJobs(result, {
      sqlLimit,
      sqlMinSec,
    });
    if (message?.chatId && result?.hits?.length) {
      const slowSqlRows = collectTopSqlRows(result.hits, {
        limit: 40,
        minSec: sqlMinSec || 0,
        allowJobFallback: false,
      }).map((r) => ({
        jobId: Number(r.jobId) || 0,
        processInstanceId: r.processInstanceId || null,
        sec: Number(r.sec) || 0,
        label: String(r.table || r.script || "").slice(0, 48),
      }));
      sessions.setLastIntent(message.chatId, "slow", {
        projectCode: String(effectiveCode || ""),
        country: country || result?.countries?.[0] || null,
        dataDate: result?.dataDate || dataDate || null,
        sqlMinSec: sqlMinSec || null,
        slowResult: result,
        slowSqlRows,
        summary: String(body).slice(0, 800),
      });
    }
    return {
      card: slowJobsCard({
        hits: result?.hits || [],
        stageMinSec: result?.stageMinSec ?? stageMin * 60,
        jobMinSec: result?.jobMinSec ?? jobMin * 60,
        scannedInstances: result?.scannedInstances,
        country,
        countries: result?.countries || countries,
        dataDate: result?.dataDate || dataDate,
        selectionMode: result?.selectionMode,
        selectedInstances: result?.selectedInstances,
        stageNameRe: stageNameRe ? String(stageNameRe) : null,
        enrichSql: result?.enrichSql ?? enrichSql,
        dsReadonly: config.dsReadonly,
        projectCode: effectiveCode,
        sqlMinSec,
        sqlLimit,
        uiUrlBuilder: (hit) =>
          buildTaskInstanceUiUrl({
            apiUrl: env.apiUrl,
            projectCode: effectiveCode,
            // leaf only — never top-level 天级 / wrong-country fallback
            processInstanceId: hit.processInstanceId || null,
            taskInstanceId: hit.jobId || hit.taskInstanceId,
          }),
      }),
      text:
        `project ${effectiveCode}\n` +
        `【单位=Beeline SQL 语句秒数，不是 job 墙钟】\n` +
        body,
    };
  }
  if (name === "stage-times") {
    // /stage-times [project] <country> <YYYY-MM-DD> [节点名] — 分层/节点耗时（只读）
    // /stage-times <instanceId> [节点名]
    const { projectCode, country, dataDate, instanceId, nodeName } = parseInstanceLookupArgs(
      command, message?.chatId, config,
    );
    const ds = getDsClient(config, projectCode);

    let id = instanceId;
    if (!id && country) {
      const matches = await resolveInstanceByCountryDate(ds, { country, dataDate });
      if (!matches.length) {
        return (
          `未找到匹配实例（country=${country}${dataDate ? ` date=${dataDate}` : ""}）。\n` +
          `可先用 /failed /progress 确认实例状态，或直接 /stage-times <id>。`
        );
      }
      if (matches.length > 1) {
        const list = matches
          .slice(0, 5)
          .map((inst) => {
            const dd = getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day");
            return `#${inst.id}  ${inst.name || "?"}  数据日:${dd || "?"}  ${inst.state || ""}`;
          })
          .join("\n");
        return `找到多个匹配实例，请用 /stage-times <id> [节点名] 精确指定：\n${list}`;
      }
      id = Number(matches[0].id);
    }
    if (!id) {
      return (
        "Usage: /stage-times [project] <country> <YYYY-MM-DD> [节点名]\n" +
        "或：/stage-times <processInstanceId> [节点名]"
      );
    }

    const env = loadDsEnv();
    const uiUrl = buildProcessInstanceUiUrl({ apiUrl: env.apiUrl, projectCode, processInstanceId: id });
    const inst = await ds.getProcessInstance(id, projectCode).catch(() => null);
    const instCountry = inst ? getGlobalParam(inst, "country_code") : null;
    const instDataDate = inst
      ? getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day")
      : null;

    if (!nodeName) {
      const stages = await ds.getStageTimesSummary(id, projectCode);
      return {
        card: stageTimesSummaryCard({
          processInstanceId: id,
          stages,
          uiUrl,
          country: instCountry,
          dataDate: instDataDate,
        }),
        text: formatStageTimesSummary(id, stages),
      };
    }

    const result = await ds.findStageNodeChildren(id, nodeName, { projectCode });
    if (result.kind === "not_found") {
      return `没找到名字包含「${nodeName}」的节点。检查下拼写，或先用 /stage-times ${id} 看顶层节点名再下钻。`;
    }
    if (result.kind === "error") {
      return result.message;
    }
    if (result.kind === "ambiguous") {
      const list = result.matches
        .map((m) => `- ${m.name}（所属：${m.parentName || "顶层"}，耗时 ${formatDurationShort(m.durationSec)}）`)
        .join("\n");
      return `名字「${nodeName}」匹配到多个节点，请换个更具体的名字重新查：\n${list}`;
    }
    if (result.kind === "leaf") {
      return (
        `节点「${result.node.name}」（所属：${result.parentName || "顶层"}）是叶子任务，没有下一层。\n` +
        `耗时：${formatDurationShort(result.node.durationSec)}（${result.node.state || "?"}）`
      );
    }
    return {
      card: stageTimesDrillCard({
        processInstanceId: id,
        parentName: result.parentNode.name,
        children: result.children,
        country: instCountry,
        dataDate: instDataDate,
      }),
      text: formatStageTimesDrill(id, { parentName: result.parentNode.name, children: result.children }),
    };
  }
  if (name === "log") {
    const id = Number(command[1]);
    if (!id) return "Usage: /log <taskInstanceId>";
    return handleLog(config, id, message);
  }
  if (name === "diagnose") {
    const id = command[1] ? Number(command[1]) : null;
    if (command[1] && !id) return "Usage: /diagnose [processInstanceId]";
    return handleDiagnose(config, id, message);
  }
  if (name === "rerun" || name === "rerun-all") {
    if (config.dsReadonly) {
      return (
        "当前为只读模式（ds_readonly=true）：禁止重跑 / 恢复 / 强制成功等写操作。\n" +
        "需要时在 config.json 设 ds_readonly=false 并重启 bot。"
      );
    }
    const { projectCode, country, dataDate, instanceId } = parseInstanceLookupArgs(
      command, message?.chatId, config,
    );
    const ds = getDsClient(config, projectCode);
    const executeType = name === "rerun-all" ? "REPEAT_RUNNING" : "START_FAILURE_TASK_PROCESS";
    const opLabel =
      executeType === "REPEAT_RUNNING"
        ? "整实例重跑"
        : "从失败处恢复";

    let id = instanceId;

    if (!id && country) {
      const matches = await resolveInstanceByCountryDate(ds, {
        country,
        dataDate,
        stateType: ["FAILURE", "STOP"],
      });
      if (!matches.length) {
        return (
          `未找到匹配实例（country=${country}${dataDate ? ` date=${dataDate}` : ""}）。\n` +
          `可先用 /failed /progress 确认实例状态，或直接 /${name} <id>。`
        );
      }
      if (matches.length > 1) {
        const list = matches
          .slice(0, 5)
          .map((inst) => {
            const dd = getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day");
            return `#${inst.id}  ${inst.name || "?"}  数据日:${dd || "?"}  ${inst.state || ""}`;
          })
          .join("\n");
        return `找到多个匹配实例，请用 /${name} <id> 精确指定：\n${list}`;
      }
      id = Number(matches[0].id);
    }

    if (!id) id = Number(lastFailureByChat.get(message.chatId) || 0);
    if (!id) {
      for (const st of ["FAILURE", "STOP"]) {
        const page = await ds.listProcessInstances({ stateType: st, pageSize: 1 });
        const cand = Number(page?.totalList?.[0]?.id || 0);
        if (cand) { id = cand; break; }
      }
    }
    if (!id) {
      return (
        `Usage: /${name} [project] <country> [YYYY-MM-DD]\n` +
        `或：/${name} <processInstanceId>\n` +
        `或先 /failed、/diagnose，再发「重跑」/「确认」。`
      );
    }
    lastFailureByChat.set(message.chatId, id);

    let instanceContext = null;
    try {
      const inst = await ds.getProcessInstance(id);
      instanceContext = {
        project: projectLabel(projectCode),
        country: getGlobalParam(inst, "country_code") || null,
        dataDate: getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day") || null,
        workflowName: inst?.name || `#${id}`,
      };
    } catch { /* ignore */ }

    const pending = pendingConfirms.set(message.chatId, {
      kind: "execute",
      processInstanceId: id,
      executeType,
      projectCode,
      openId: message.senderId,
      summary: opLabel,
    });
    const env = loadDsEnv();
    const uiUrl = buildProcessInstanceUiUrl({
      apiUrl: env.apiUrl,
      projectCode,
      processInstanceId: id,
    });
    return {
      card: confirmCard({
        title: executeType === "REPEAT_RUNNING" ? "确认整实例重跑？" : "确认从失败处恢复？",
        summary: opLabel,
        risk: executeType === "REPEAT_RUNNING"
          ? "会重跑全部任务节点，影响范围最大。"
          : "只重跑失败节点，影响范围小。",
        nonce: pending.nonce,
        kind: pending.kind,
        processInstanceId: id,
        executeType,
        uiUrl,
        showRerunOptions: false,
        instanceContext,
      }),
      text: `将要对实例 #${id} 执行：${opLabel}\n5 分钟内确认或取消。`,
    };
  }
  if (name === "stop" || name === "pause" || name === "resume") {
    const executeType =
      name === "stop" ? "STOP" : name === "pause" ? "PAUSE" : "RECOVER_SUSPENDED_PROCESS";
    return handleExecuteCommand(config, message, command, name, executeType);
  }
  if (name === "force-success" || name === "fs") {
    if (config.dsReadonly) {
      return (
        "当前为只读模式（ds_readonly=true）：禁止强制成功等写操作。\n" +
        "需要时在 config.json 设 ds_readonly=false 并重启 bot。"
      );
    }
    // /force-success <country> <date> → guided card flow
    {
      const arg1 = String(command[1] || "").toLowerCase();
      const rawArg2 = String(command[2] || "");
      const arg2 = /^\d{8}$/.test(rawArg2)
        ? `${rawArg2.slice(0, 4)}-${rawArg2.slice(4, 6)}-${rawArg2.slice(6, 8)}`
        : rawArg2;
      if (/^[a-z]{2}$/.test(arg1) && /^\d{4}-\d{2}-\d{2}$/.test(arg2)) {
        return handleFsCountryDate(config, arg1, arg2, message);
      }
    }

    // command[1] is a plain number or #id → treat as taskId (existing behavior)
    const firstArg = String(command[1] || "").toLowerCase();
    const taskId = parseNumericIdToken(firstArg);

    if (taskId != null) {
      // --- Legacy: explicit taskId path ---
      const ds = getDsClient(config);
      const task = await ds.resolveTaskInstance(taskId, {
        processInstanceId: lastFailureByChat.get(message.chatId) || null,
      });
      if (task && (task.taskType === "SUB_PROCESS" || !FORCE_SUCCESS_TASK_NAME_RE.test(task.name || ""))) {
        return (
          `任务 #${taskId}（${task.name || "?"}，类型 ${task.taskType || "?"}）不符合强制成功条件。\n` +
          `强制成功仅限最小叶子节点（名称含 "QUALITY TASK"，非子流程类型）。`
        );
      }
      let inst = null;
      if (task?.processInstanceId) {
        try {
          inst = await ds.getProcessInstance(task.processInstanceId);
          lastFailureByChat.set(message.chatId, Number(task.processInstanceId));
        } catch { /* ignore */ }
      }
      lastTaskByChat.set(message.chatId, taskId);
      const label = formatTaskIdentity(task || { id: taskId, name: "?" }, { inst });
      const pending = pendingConfirms.set(message.chatId, {
        kind: "force-success",
        taskInstanceId: taskId,
        processInstanceId: task?.processInstanceId ? Number(task.processInstanceId) : undefined,
        projectCode: getEffectiveProjectCode(message?.chatId, null, config),
        openId: message.senderId,
        summary: `强制成功 #${taskId} ${label}`,
      });
      const env = loadDsEnv();
      const uiUrl = pending.processInstanceId
        ? buildProcessInstanceUiUrl({
            apiUrl: env.apiUrl,
            projectCode: getEffectiveProjectCode(message?.chatId, null, config),
            processInstanceId: pending.processInstanceId,
            processDefinitionCode: inst?.processDefinitionCode,
          })
        : "";
      const fsContext = inst
        ? {
            project: projectLabel(getEffectiveProjectCode(message?.chatId, null, config)),
            country: getGlobalParam(inst, "country_code") || null,
            dataDate: getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day") || null,
            workflowName: inst.name || null,
          }
        : null;
      return {
        card: confirmCard({
          title: "确认强制成功？",
          summary: "强制成功",
          risk: "跳过真实执行；下游可能还需重跑实例。",
          nonce: pending.nonce,
          kind: pending.kind,
          taskInstanceId: taskId,
          processInstanceId: pending.processInstanceId,
          uiUrl,
          instanceContext: fsContext,
          taskName: task?.name || null,
        }),
        text: `将要强制成功任务 #${taskId}（${label}）。\n5 分钟内确认或取消。`,
      };
    }

    // --- New: locate instance by [project] [country] [date] [nodeName] → pick QUALITY TASK ---
    const { projectCode, country, dataDate, nodeName } = parseInstanceLookupArgs(
      command, message?.chatId, config,
    );
    const ds = getDsClient(config, projectCode);

    let wfId = null;
    if (country) {
      const matches = await resolveInstanceByCountryDate(ds, { country, dataDate, stateType: "FAILURE" });
      if (!matches.length) {
        return (
          `未找到匹配实例（country=${country}${dataDate ? ` date=${dataDate}` : ""}）。\n` +
          `可先用 /failed 确认实例状态，或直接 /force-success <taskId>。`
        );
      }
      if (matches.length > 1) {
        const list = matches
          .slice(0, 5)
          .map((inst) => {
            const dd = getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day");
            return `#${inst.id}  ${inst.name || "?"}  数据日:${dd || "?"}  ${inst.state || ""}`;
          })
          .join("\n");
        return `找到多个匹配实例，请用 /force-success <taskId> 或 /tasks <id> 查看后指定：\n${list}`;
      }
      wfId = Number(matches[0].id);
    }

    if (!wfId) wfId = Number(lastFailureByChat.get(message.chatId) || 0);
    if (!wfId) {
      const page = await ds.listProcessInstances({ stateType: "FAILURE", pageSize: 1 });
      wfId = Number(page?.totalList?.[0]?.id || 0);
    }
    if (!wfId) {
      return (
        "请先指定参数，或先 /failed、/diagnose 定位。\n" +
        "用法：/force-success [project] <country> [YYYY-MM-DD] [子流程名]\n" +
        "或：/force-success <taskId>"
      );
    }

    const inst = await ds.getProcessInstance(wfId);
    // Collect QUALITY TASK nodes, including those nested inside SUB_PROCESS tasks
    const eligible = await collectEligibleFsTasks(ds, wfId, { nodeName });
    if (!eligible.length) {
      const hint = nodeName ? `（子流程过滤：${nodeName}）` : "";
      return (
        `实例 #${wfId} 无可强制成功的节点${hint}。\n` +
        `强制成功仅限叶子 QUALITY TASK 节点（会向下钻取子流程）。`
      );
    }
    lastFailureByChat.set(message.chatId, wfId);
    const text = formatFailedTasksPickList(wfId, eligible, { inst, instName: inst?.name || "" });
    const env = loadDsEnv();
    return {
      card: forceSuccessPickCard({
        processInstanceId: wfId,
        instName: inst?.name || "",
        tasks: eligible,
        projectCode,
        uiUrl: buildProcessInstanceUiUrl({
          apiUrl: env.apiUrl,
          projectCode,
          processInstanceId: wfId,
          processDefinitionCode: inst?.processDefinitionCode,
        }),
      }),
      text,
    };
  }
  if (name === "yes" || name === "YES" || name === "确认") {
    return handleConfirm(config, message, true);
  }
  if (name === "no" || name === "NO" || name === "取消") {
    return handleConfirm(config, message, false);
  }
  if (name === "alert") {
    const alertText = command.slice(1).join(" ").trim() || message.text.replace(/^\/alert\s*/i, "").trim();
    if (!alertText) return "Usage: /alert <告警原文>";
    return handleAlert(config, alertText, message);
  }
  if (name === "ask") return ask(config, command);
  if (name === "review") return review(config, command);
  return "Unknown command. Try /help.";
}

async function handleLog(config, taskInstanceId, message = null, projectCodeOverride = null) {
  const projectCode = getEffectiveProjectCode(
    message?.chatId,
    projectCodeOverride || message?.projectCode || null,
    config,
  );
  const ds = getDsClient(config, projectCode);
  const logText = await ds.getTaskLogChunks(taskInstanceId);
  const highlight = extractLogHighlights(logText);
  if (message?.chatId) {
    lastTaskByChat.set(message.chatId, Number(taskInstanceId));
    sessions.setLastIntent(message.chatId, "log", {
      projectCode: String(projectCode || ""),
      taskInstanceId: Number(taskInstanceId),
      summary: `task #${taskInstanceId} log`,
    });
  }
  if (highlight.purged) {
    return `任务 #${taskInstanceId}\n${highlight.summary}\n${highlight.lines.join("\n")}`;
  }
  return (
    `任务 #${taskInstanceId} 日志摘录：\n` +
    "```\n" +
    highlight.lines.join("\n") +
    "\n```\n" +
    "需要处置卡可发：/alert 再贴上面内容，或 /diagnose <实例id>"
  );
}

async function handleDiagnose(config, processInstanceId, message, projectCodeOverride = null) {
  const projectCode = getEffectiveProjectCode(
    message?.chatId,
    projectCodeOverride || message?.projectCode || null,
    config,
  );
  const ds = getDsClient(config, projectCode);
  let instId = processInstanceId;
  if (!instId) {
    const page = await ds.listProcessInstances({ stateType: "FAILURE", pageSize: 10 });
    const rows = page?.totalList || [];
    if (!rows.length) return "最近没有 FAILURE 实例可诊断。";
    instId = rows[0].id;
  }

  if (message?.chatId) {
    lastFailureByChat.set(message.chatId, Number(instId));
    sessions.setLastIntent(message.chatId, "diagnose", {
      projectCode: String(projectCode || ""),
      processInstanceId: Number(instId),
    });
  }
  const inst = await ds.getProcessInstance(instId);
  let page = await ds.listTaskInstances({
    processInstanceId: instId,
    stateType: "FAILURE",
  });
  let failed = page?.totalList || [];
  if (!failed.length) {
    page = await ds.listTaskInstances({ processInstanceId: instId });
    failed = (page?.totalList || []).filter((t) => t.state === "FAILURE");
  }
  if (!failed.length) {
    return `实例 #${instId}（${inst?.state || "?"}）没有 FAILURE 任务。\n可用 /tasks ${instId}`;
  }

  // Prefer the task that ran longest / last failed
  failed.sort((a, b) => String(b.endTime || "").localeCompare(String(a.endTime || "")));
  const task = failed[0];
  if (message?.chatId && task?.id) lastTaskByChat.set(message.chatId, Number(task.id));
  const logText = await ds.getTaskLogChunks(task.id);
  const highlight = extractLogHighlights(logText, { maxLines: 20 });
  const classification = classifyFailure({
    task,
    logText,
    purged: highlight.purged,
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
      livy: classification.livy,
    },
    task,
    nearbyFailureCount: failed.length,
    workflowState: inst?.state,
    processInstanceId: instId,
    dsReadonly: config.dsReadonly,
  });
  applyPlaybookToClassification(classification, playbook);

  let repoAnalysis = null;
  if (config.sqlRepoPath && classification.sqlFile) {
    try {
      repoAnalysis = await enrichFailureContext({
        repoRoot: config.sqlRepoPath,
        sqlFile: classification.sqlFile,
        logText,
        category: classification.category,
        varsMap: classification.varsMap || {},
        hiveProbe: config.hiveProbe
          ? {
              ...config.hiveProbe,
              // diagnose path: honor onDiagnose (default true)
              onAlert: config.hiveProbe.onDiagnose !== false,
            }
          : null,
        enablePrLookup: config.enablePrLookup !== false,
      });
    } catch {
      try {
        repoAnalysis = analyzeSqlAgainstFailure({
          repoRoot: config.sqlRepoPath,
          sqlFile: classification.sqlFile,
          logText,
          category: classification.category,
          varsMap: classification.varsMap || {},
        });
      } catch {
        repoAnalysis = null;
      }
    }
  }

  repoAnalysis = await maybeAttachCloudCodeAnalysis({
    config,
    chatId: message?.chatId,
    classification,
    logText,
    repoAnalysis,
    mode: "diagnose",
    projectCode,
  });

  let evidenceLines = [];
  if (highlight?.purged) {
    evidenceLines = [highlight.summary, classification.rawScript].filter(Boolean);
  } else if (classification.evidence?.length) {
    evidenceLines = classification.evidence.slice(0, 4);
  } else if (highlight?.lines?.length) {
    evidenceLines = highlight.lines.slice(0, 8);
  }

  const env = loadDsEnv();
  const uiUrl = buildProcessInstanceUiUrl({
    apiUrl: env.apiUrl,
    projectCode,
    processInstanceId: instId,
    processDefinitionCode: inst?.processDefinitionCode,
  });

  const textReport = formatPracticalDiagnosis({
    inst: { ...inst, id: instId },
    task,
    highlight,
    classification,
  });
  let text = textReport;
  if (repoAnalysis?.useful && repoAnalysis.lines?.length) {
    const facing = repoAnalysis.lines
      .map((l) => String(l || "").trim())
      .filter(Boolean)
      .filter((l) => !/^Cloud[：:]/i.test(l))
      .slice(0, 3);
    if (facing.length) {
      text += `\n\n【定责/验数】\n${facing.map((l) => `- ${l}`).join("\n")}`;
    }
  }

  if (message?.chatId) {
    sessions.setLastIntent(message.chatId, "diagnose", {
      projectCode: String(projectCode || ""),
      processInstanceId: Number(instId),
      taskInstanceId: Number(task.id),
      summary: String(text).slice(0, 800),
    });
  }

  // 弱类别：自动 Agent 深挖（时间盒）；强类别只出卡，可点「Agent 深挖」
  let deepDiveText = "";
  if (
    config.agentDeepDiveAuto !== false &&
    needsAgentDeepDive(classification.category) &&
    process.env.CURSOR_API_KEY
  ) {
    try {
      console.error(
        `[diagnose] auto Agent deep-dive category=${classification.category} #${instId}`,
      );
      deepDiveText = await runDiagnoseAgentDeepDive(config, message, {
        processInstanceId: instId,
        taskId: task.id,
        category: classification.category,
        summary: text,
        projectCode,
      });
      if (deepDiveText) {
        text = `${text}\n\n【Agent 深挖】\n${deepDiveText}`;
        if (message?.chatId) {
          sessions.update(message.chatId, {
            summary: String(text).slice(0, 1200),
            agentDive: String(deepDiveText).slice(0, 800),
          });
        }
      }
    } catch (error) {
      console.error(`[diagnose] deep-dive failed: ${error.message}`);
      deepDiveText = `（Agent 深挖失败：${error.message}）`;
      text = `${text}\n\n${deepDiveText}`;
    }
  }

  return {
    card: diagnoseCard({
      processInstanceId: instId,
      narrative: deepDiveText,
      instName: inst?.name,
      instState: inst?.state,
      taskId: task.id,
      taskName: task.name,
      taskMeta: `${task.taskType || "?"}，重试 ${task.retryTimes || 0}/${task.maxRetryTimes || 0}，耗时 ${task.duration || "?"}`,
      sqlFile: classification.sqlFile,
      evidenceLines,
      fixes: classification.fixes || [],
      repoLines: repoAnalysis?.useful ? repoAnalysis.lines || [] : [],
      extraFailed: failed.slice(1, 6).map((t) => ({ id: t.id, name: t.name })),
      uiUrl,
      dsReadonly: config.dsReadonly,
      projectCode,
    }),
    text,
  };
}

async function runDiagnoseAgentDeepDive(config, message, ctx) {
  const runtimeOpts = agentRuntimeForChat(config, message?.chatId);
  const mcpNames = runtimeOpts.mcpServers
    ? Object.keys(runtimeOpts.mcpServers).join(", ")
    : "ds-offline";
  const prompt = buildDiagnoseDeepDivePrompt({
    ...ctx,
    mcpNames,
  });
  const timeoutMs = Number(config.agentDeepDiveTimeoutMs || 120_000);
  return runCursor(prompt, {
    model: config.model,
    timeoutMs,
    ...runtimeOpts,
    chatId: message?.chatId || null,
    resumeChat: false,
  });
}

async function runSlowAgentInterpret(config, message, userAsk = "") {
  const snap = sessions.snapshot(message?.chatId);
  const runtimeOpts = agentRuntimeForChat(config, message?.chatId);
  const mcpNames = runtimeOpts.mcpServers
    ? Object.keys(runtimeOpts.mcpServers).join(", ")
    : "ds-offline";
  const prompt = buildSlowInterpretPrompt({
    summary: sessions.get(message?.chatId).summary || "",
    slowSqlRows: snap.slowSqlRows || [],
    projectCode: snap.projectCode || "",
    mcpNames,
    userAsk: userAsk || "请解读最慢的几条 Beeline SQL，并给优化方向",
  });
  const timeoutMs = Number(config.agentDeepDiveTimeoutMs || 120_000);
  const answer = await runCursor(prompt, {
    model: config.model,
    timeoutMs,
    ...runtimeOpts,
    chatId: message?.chatId || null,
    resumeChat: config.chatAgentResume !== false,
  });
  if (message?.chatId && answer) {
    sessions.update(message.chatId, {
      agentDive: String(answer).slice(0, 800),
      summary: `slow interpret: ${String(answer).slice(0, 600)}`,
    });
    pushChat(message.chatId, "user", userAsk || "Agent 解读慢 SQL");
    pushChat(message.chatId, "assistant", answer);
  }
  return answer;
}

async function handleConfirm(config, message, accepted) {
  const pending = pendingConfirms.getByChat(message.chatId);
  if (!pending) return { text: "没有待确认操作。" };
  pendingConfirms.delByChat(message.chatId);
  if (!accepted) {
    return {
      card: cancelledCard(),
      text: "已取消。",
    };
  }
  if (config.dsReadonly) {
    return {
      text: "当前为只读模式：已拒绝执行写操作（重跑/恢复/强制成功等）。",
    };
  }
  const resultText = await executePendingWrite(config, pending);
  const env = loadDsEnv();
  const uiUrl =
    pending.processInstanceId != null
      ? buildProcessInstanceUiUrl({
          apiUrl: env.apiUrl,
          projectCode: getEffectiveProjectCode(message?.chatId, null, config),
          processInstanceId: pending.processInstanceId,
        })
      : "";
  return {
    card: doneCard({ body: resultText, uiUrl, processInstanceId: pending.processInstanceId }),
    text: resultText,
  };
}

/** Fetch failed workflows matching country + dataDate, return card 1. */
async function handleFsCountryDate(config, country, dataDate, message) {
  const projectCode = getEffectiveProjectCode(message?.chatId, null, config);
  const ds = getDsClient(config, projectCode);
  // resolveInstanceByCountryDate fetches detail for each candidate (N+1) to read globalParams
  const results = await resolveInstanceByCountryDate(ds, { country, dataDate, stateType: "FAILURE" });
  if (!results.length) {
    return `未找到 ${country.toUpperCase()} / ${dataDate} 的失败工作流（最近50条内）。\n可先 /failed 确认实例状态。`;
  }
  const matched = results.map((inst) => ({
    id: inst.id,
    name: inst.name || "",
    country: (getGlobalParam(inst, "country_code") || country).toUpperCase(),
    dataDate: getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day") || dataDate,
  }));
  if (message?.chatId) lastFailureByChat.set(message.chatId, Number(matched[0].id));
  return {
    card: fsWorkflowPickCard({ instances: matched, country: country.toUpperCase(), dataDate }),
    text: `找到 ${matched.length} 个失败工作流（${country.toUpperCase()} / ${dataDate}）：`,
  };
}

/**
 * Recursively drill into SUB_PROCESS nodes to collect leaf quality-task instances.
 * Returns [{ id, name, parentName }]
 */
async function drillForQualityTasks(ds, processInstanceId, depth = 0, maxDepth = 4, scriptName = null) {
  if (depth >= maxDepth) return [];
  const page = await ds.listTaskInstances({
    processInstanceId,
    stateType: "FAILURE",
    pageSize: 100,
  });
  const tasks = page?.totalList || [];
  const results = [];
  for (const t of tasks) {
    if (t.taskType === "SUB_PROCESS") {
      const subId = await ds.getSubProcessInstanceId(t.id).catch(() => null);
      if (subId) {
        const sub = await drillForQualityTasks(ds, subId, depth + 1, maxDepth, t.name || scriptName);
        results.push(...sub);
      }
    } else if (FORCE_SUCCESS_TASK_NAME_RE.test(t.name || "")) {
      results.push({
        id: t.id,
        name: t.name || `#${t.id}`,
        parentName: scriptName || t.processInstanceName || String(processInstanceId),
      });
    }
  }
  return results;
}

const EXECUTE_OP_META = {
  REPEAT_RUNNING: {
    label: "整实例重跑",
    title: "确认整实例重跑？",
    risk: "会重跑全部任务节点，影响范围最大。",
    searchState: "FAILURE",
  },
  START_FAILURE_TASK_PROCESS: {
    label: "从失败处恢复",
    title: "确认从失败处恢复？",
    risk: "只重跑失败节点，影响范围小。",
    searchState: "FAILURE",
  },
  STOP: {
    label: "停止",
    title: "确认停止？",
    risk: "会终止正在运行的实例；已跑完的任务不受影响，未跑的任务不会继续。",
    searchState: "RUNNING_EXECUTION",
  },
  PAUSE: {
    label: "暂停",
    title: "确认暂停？",
    risk: "正在运行的任务会跑完后暂停；后续任务不会派发，可再发「恢复」续跑。",
    searchState: "RUNNING_EXECUTION",
  },
  RECOVER_SUSPENDED_PROCESS: {
    label: "恢复",
    title: "确认恢复？",
    risk: "从暂停处继续派发后续任务。",
    searchState: "PAUSE",
  },
};

function executeTypeLabel(executeType) {
  const meta = EXECUTE_OP_META[executeType];
  return meta ? `${meta.label} (${executeType})` : executeType || "?";
}

/** Shared handler for /stop /pause /resume: parse args → resolve instance → confirm card. */
async function handleExecuteCommand(config, message, command, name, executeType) {
  const meta = EXECUTE_OP_META[executeType];
  if (config.dsReadonly) {
    return (
      `当前为只读模式（ds_readonly=true）：禁止${meta.label}等写操作。\n` +
      "需要时在 config.json 设 ds_readonly=false 并重启 bot。"
    );
  }
  const { projectCode, country, dataDate, instanceId } = parseInstanceLookupArgs(
    command, message?.chatId, config,
  );
  const ds = getDsClient(config, projectCode);

  let id = instanceId;
  if (!id && country) {
    const matches = await resolveInstanceByCountryDate(ds, {
      country,
      dataDate,
      stateType: meta.searchState,
    });
    if (!matches.length) {
      return (
        `未找到匹配实例（country=${country}${dataDate ? ` date=${dataDate}` : ""}，状态=${meta.searchState}）。\n` +
        `可先用 /progress /failed 确认实例状态，或直接 /${name} <processInstanceId>。`
      );
    }
    if (matches.length > 1) {
      const list = matches
        .slice(0, 5)
        .map((inst) => {
          const dd = getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day");
          return `#${inst.id}  ${inst.name || "?"}  数据日:${dd || "?"}  ${inst.state || ""}`;
        })
        .join("\n");
      return `找到多个匹配实例，请用 /${name} <id> 精确指定：\n${list}`;
    }
    id = Number(matches[0].id);
  }
  if (!id) {
    return (
      `Usage: /${name} [project] <country> [YYYY-MM-DD]\n` +
      `或：/${name} <processInstanceId>`
    );
  }

  let instanceContext = null;
  try {
    const inst = await ds.getProcessInstance(id);
    instanceContext = {
      project: projectLabel(projectCode),
      country: getGlobalParam(inst, "country_code") || null,
      dataDate: getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day") || null,
      workflowName: inst?.name || `#${id}`,
    };
  } catch { /* ignore */ }

  const pending = pendingConfirms.set(message.chatId, {
    kind: "execute",
    processInstanceId: id,
    executeType,
    projectCode,
    openId: message.senderId,
    summary: meta.label,
  });
  const env = loadDsEnv();
  const uiUrl = buildProcessInstanceUiUrl({ apiUrl: env.apiUrl, projectCode, processInstanceId: id });
  return {
    card: confirmCard({
      title: meta.title,
      summary: meta.label,
      risk: meta.risk,
      nonce: pending.nonce,
      kind: pending.kind,
      processInstanceId: id,
      executeType,
      uiUrl,
      showRerunOptions: false,
      instanceContext,
    }),
    text: `将要对实例 #${id} 执行：${meta.label}\n5 分钟内确认或取消。`,
  };
}

/** Best-effort fetch of workflow name/country/dataDate for a process instance; null on failure. */
async function fetchInstanceContext(ds, processInstanceId) {
  if (!processInstanceId) return null;
  const inst = await ds.getProcessInstance(processInstanceId);
  return {
    workflowName: inst?.name || `#${processInstanceId}`,
    country: getGlobalParam(inst, "country_code") || null,
    dataDate: getGlobalParam(inst, "data_date") || getGlobalParam(inst, "partition_day") || null,
  };
}

function countryDateLine(ctx) {
  return [ctx?.country ? ctx.country.toUpperCase() : null, ctx?.dataDate]
    .filter(Boolean)
    .join(" / ");
}

async function executePendingWrite(config, pending) {
  const ds = getDsClient(config, pending.projectCode || null);
  const auditBase = {
    openId: pending.openId || "unknown",
    action: pending.kind,
    detail: pending.summary || "",
  };
  try {
    let resultText;
    if (pending.kind === "force-success") {
      const taskId = Number(pending.taskInstanceId);
      await ds.forceTaskSuccess(taskId);
      resultText =
        `已强制成功：任务 #${taskId} → FORCED_SUCCESS\n` +
        `若工作流仍红/下游未继续，可再点告警卡「重跑」或回「重跑 <实例id>」。`;
      try {
        const task = await ds.resolveTaskInstance(taskId, {
          processInstanceId: pending.processInstanceId || null,
        });
        const processInstanceId = task?.processInstanceId || pending.processInstanceId || null;
        const ctx = await fetchInstanceContext(ds, processInstanceId);
        if (ctx) {
          const lines = [`#${processInstanceId} ${clipToast(ctx.workflowName, 60)}`];
          const cd = countryDateLine(ctx);
          if (cd) lines.push(cd);
          lines.push(`任务 #${taskId} ${task?.name || "?"}`);
          lines.push("");
          lines.push("若工作流仍红/下游未继续，可再点告警卡「重跑」或回「重跑 <实例id>」。");
          resultText = lines.join("\n");
        }
      } catch (err) {
        console.error(`[executePendingWrite] force-success context lookup failed: ${err.message}`);
      }
    } else {
      await ds.execute(pending.processInstanceId, pending.executeType);
      resultText =
        `已提交：实例 #${pending.processInstanceId} → ${pending.executeType}\n` +
        `请到 DS UI 或稍后 /tasks ${pending.processInstanceId} 查看状态。`;
      try {
        const ctx = await fetchInstanceContext(ds, pending.processInstanceId);
        if (ctx) {
          const lines = [`#${pending.processInstanceId} ${clipToast(ctx.workflowName, 60)}`];
          const cd = countryDateLine(ctx);
          if (cd) lines.push(cd);
          lines.push(executeTypeLabel(pending.executeType));
          lines.push("");
          lines.push(`请到 DS UI 或稍后 /tasks ${pending.processInstanceId} 查看状态。`);
          resultText = lines.join("\n");
        }
      } catch (err) {
        console.error(`[executePendingWrite] rerun context lookup failed: ${err.message}`);
      }
    }
    auditLog?.write({ ...auditBase, ok: true });
    return resultText;
  } catch (err) {
    auditLog?.write({ ...auditBase, ok: false, error: err.message });
    throw err;
  }
}

async function handleAlert(config, alertText, message) {
  let evidence = null;
  try {
    const ds = getDsClient(config);
    evidence = await gatherAlertEvidence(ds, { text: alertText });
  } catch (error) {
    evidence = {
      useful: false,
      block: `取证异常：${error.message}`,
      processInstanceId: null,
      taskId: null,
      classification: null,
    };
  }

  if (message?.chatId && evidence?.processInstanceId) {
    lastFailureByChat.set(message.chatId, Number(evidence.processInstanceId));
  }
  if (message?.chatId && evidence?.taskId) {
    lastTaskByChat.set(message.chatId, Number(evidence.taskId));
  }

  const enrichedText = evidence?.block
    ? `${alertText}\n\n---\n【桥接取证】\n${evidence.block}`
    : alertText;

  const cat = evidence?.classification?.category || "";
  const forceAgentExplore =
    needsAgentDeepDive(cat) || !shouldUseAlertTemplate(evidence);

  const webhookUrl = process.env.CURSOR_WEBHOOK_ALERT_URL;
  const webhookKey = process.env.CURSOR_WEBHOOK_ALERT_KEY;
  let cardText;
  let interactive = null;
  if (webhookUrl && webhookKey && !forceAgentExplore) {
    cardText = await runAlertWebhook(webhookUrl, webhookKey, enrichedText, message);
  } else if (shouldUseAlertTemplate(evidence) && !forceAgentExplore) {
    const env = loadDsEnv();
    const fields = {
      task: evidence.task || { id: evidence.taskId, processInstanceId: evidence.processInstanceId },
      inst: evidence.inst || { id: evidence.processInstanceId },
      classification: evidence.classification,
      highlight: evidence.highlight,
      projectCode: getEffectiveProjectCode(message?.chatId, null, config),
      apiUrl: env.apiUrl,
      dsReadonly: config.dsReadonly,
    };
    cardText = formatAlertReport(fields);
    interactive = formatAlertCard(fields);
    console.error(
      `[alert] template card category=${evidence.classification?.category || "?"} task=#${evidence.taskId}`,
    );
  } else {
    console.error(
      `[alert] unknown/weak category=${cat || "?"} → force Agent explore`,
    );
    const projectCode = getEffectiveProjectCode(message?.chatId, null, config);
    const runtimeOpts = agentRuntimeForChat(config, message?.chatId);
    const mcpNames = runtimeOpts.mcpServers
      ? Object.keys(runtimeOpts.mcpServers).join(", ")
      : "ds-offline";
    try {
      if (process.env.CURSOR_API_KEY) {
        const prompt = buildAlertExplorePrompt({
          alertText,
          evidenceBlock: evidence?.block || "",
          category: cat || "未知",
          processInstanceId: evidence?.processInstanceId,
          taskId: evidence?.taskId,
          projectCode,
          mcpNames,
        });
        cardText = await runCursor(prompt, {
          model: config.model,
          timeoutMs: Number(config.agentDeepDiveTimeoutMs || 120_000),
          ...runtimeOpts,
          chatId: message?.chatId || null,
          resumeChat: false,
        });
      } else {
        cardText = await runAlertLocal(config, alertText, evidence?.block || "", message);
      }
    } catch (error) {
      console.error(`[alert] Agent explore failed: ${error.message}`);
      cardText = await runAlertLocal(config, alertText, evidence?.block || "", message);
    }
  }

  if (message?.chatId) {
    sessions.setLastIntent(message.chatId, "diagnose", {
      projectCode: String(
        getEffectiveProjectCode(message.chatId, null, config) || "",
      ),
      processInstanceId: evidence?.processInstanceId
        ? Number(evidence.processInstanceId)
        : sessions.get(message.chatId).processInstanceId,
      taskInstanceId: evidence?.taskId
        ? Number(evidence.taskId)
        : sessions.get(message.chatId).taskInstanceId,
      summary: String(cardText || "").slice(0, 1200),
      agentDive: forceAgentExplore ? String(cardText || "").slice(0, 800) : undefined,
    });
  }

  if (interactive) {
    return { card: interactive, text: cardText };
  }
  if (shouldUseAlertTemplate(evidence) && !webhookUrl && !forceAgentExplore) {
    return cardText;
  }
  return cardText;
}

async function runAlertWebhook(url, key, alertText, message) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      agent: "alert",
      text: alertText,
      chat_id: message.chatId,
      message_id: message.messageId,
      sender: message.senderId,
      evidence_first: true,
    }),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`Alert webhook HTTP ${response.status}: ${raw.slice(0, 500)}`);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return raw.trim() || "(empty webhook response)";
  }
  const text = firstString(
    payload.text,
    payload.result,
    payload.output,
    payload.message,
    payload?.data?.text,
    payload?.data?.result,
  );
  if (text) return text;
  // Async run: return acknowledgment with ids for debugging.
  const runId = firstString(payload.id, payload.runId, payload.run_id, payload.uuid);
  if (runId) {
    return (
      `已提交 Alert Automation（run=${runId}）。` +
      `若 Webhook 为异步，请在 Cursor Automations 查看输出后，把结果贴回或后续再接轮询。\n` +
      `原始响应摘要: ${raw.slice(0, 400)}`
    );
  }
  return `Webhook 已接受，未解析到处置卡文本。响应: ${raw.slice(0, 800)}`;
}

async function runAlertLocal(config, alertText, evidenceBlock = "", message = null) {
  if (!fs.existsSync(config.alertPromptPath)) {
    throw new Error(`Alert prompt missing: ${config.alertPromptPath}`);
  }
  const system = fs.readFileSync(config.alertPromptPath, "utf8");
  const prompt = buildEvidenceAwareAlertPrompt(system, alertText, evidenceBlock);
  return runCursor(prompt, {
    model: config.model,
    timeoutMs: 300_000,
    ...agentRuntimeForChat(config, message?.chatId),
  });
}

async function handleChat(config, message, enrich = null) {
  const history = chatHistories.get(message.chatId) || [];
  const historyBlock = history
    .slice(-CHAT_HISTORY_MAX)
    .map((m) => `${m.role}: ${m.text}`)
    .join("\n");
  const sessionBlock = sessions.formatForPrompt(message.chatId);
  const snap = sessions.snapshot(message.chatId);
  const projectKeys = Object.keys(KNOWN_PROJECTS);
  const enrichBlock = enrich
    ? buildEnrichmentPromptBlock(enrich, snap)
    : buildEnrichmentPromptBlock(resolveChatEnrichment(message.text, snap), snap);
  const env = loadDsEnv();
  const projectCode =
    getEffectiveProjectCode(message.chatId, null, config) ||
    config.dsProjectCode ||
    env.projectCode ||
    "(unset)";
  const runtimeOpts = agentRuntimeForChat(config, message.chatId);
  const mcpNames = runtimeOpts.mcpServers
    ? Object.keys(runtimeOpts.mcpServers).join(", ")
    : "(none)";
  const repoHint = `本地 bot 工作区可读；调度数据请用 MCP「ds-offline」工具（已挂载：${mcpNames}）`;
  const metabaseHint = mcpNames.includes("metabase")
    ? `
【Metabase — 只读查数】
- 已挂载 metabase。工具：mb_status、mb_list_databases、mb_list_tables、mb_search、mb_get_card、mb_execute_card、mb_query
- 核对行数、分区、豁免结果用 mb_query（单条 SELECT/WITH，必须带分区条件）或 mb_execute_card
- 查不到就写没查到，不要编造行数。没有写入工具`
    : "";

  const prompt = `你是通过飞书接入的 Cursor Agent（体验尽量接近 IDE 里连续对话）。
用户说法不固定，先理解本轮意图，判断是否能用下列宿主卡片完整回答。
用中文简洁回答。

【选择进度卡片或看板】
先判断用户要看运行节点，还是要看排程状态分布。「今天」「各国」只说明查询范围，单凭这些词不能选命令。用近期对话补全省略的对象，以本轮问法为准。

- progress 回答「在跑什么、跑到哪一步」。卡片展示当前正在运行的工作流、阶段和节点，只覆盖运行中的实例。问「查看今天各国进度」「各国现在跑到哪了」时，返回 {"feishu_command":"progress","args":[]}。问「美国卡在哪个节点」时，返回 {"feishu_command":"progress","args":["us"]}。
- board 回答「当前整批排程的状态怎么分布」。天级看板按国家列出已完成、进行中、待开始和超时等状态。问「查看今天各国看板」「今天哪些国家已完成、哪些还没开跑」时，返回 {"feishu_command":"board","args":[]}。这里的「今天」是当前排程批次，卡片上的数据日可以是昨天。
- 两条命令默认查当前项目。progress 可传一个两位国家代码或一个项目别名，board 只接受项目别名。可用项目别名：${projectKeys.join("、")}。只有用户明确指定项目时才传别名。
- 单张卡片能完整回答时，只返回对应的 JSON。宿主负责查询和发送卡片，Agent 无需调用 MCP 或附带说明。
- 如果同时要状态分布和运行节点，或需要筛选指定的多个国家、查历史数据日、查某个实例、解释原因、做对比，则按下面要求查证后用文字答复。例：「美国为什么卡在采集检测」「美国今天几点跑完」都需要查证。写操作按下面的确认流程引导。

【自然语言体验硬约束】
- 未命中卡片时，查 DolphinScheduler 优先调用 MCP 工具 ds_*（ds-offline）。禁止用「请使用 /slow」「请用 /diagnose」结束对话
- 能查就先查；只缺关键槽（国家/日期/实例）时最多追问一句
- 同主题多轮：沿用会话状态与工具结果，不要每次重做整表排行

【MCP / DS — 只读核心能力】
- 已挂载 MCP：${mcpNames}（只读；没有 ds_rerun）
- 原子工具：ds_status、ds_list_failed、ds_list_tasks、ds_get_log、ds_diagnose、ds_slow、ds_progress、ds_board
- 自行组合上述工具回答运维只读问题；缺证据就继续查，不要编造
- 写操作：引导用户发「重跑 <实例id>」或「强制成功 任务 #<id>」（宿主确认卡）；不要假装已提交
- 当前项目 code=${projectCode}${metabaseHint}

【代码上下文】
- ${repoHint}
- /use tiktok|amz|shopee 切换项目；深挖 pipeline 可建议宿主 /diagnose（Cloud 读仓）

【飞书排版】
- 禁止 Markdown 表格；少用粗体；回复宜短

【跟进】
- 优先用下方会话状态里的 id / lastIntent / summary
- lastIntent=slow：单位=Beeline SQL 秒数，禁止改成 job 墙钟列表塞给用户

约束：
- 不要 commit/push/删数据/开 PR；禁止建议改工作流定义
- 不输出 token、密码、完整 JDBC 连接串

${enrichBlock ? `【以下补充规则仅用于文字答复】\n${enrichBlock}\n` : ""}
${sessionBlock ? `${sessionBlock}\n` : ""}
${historyBlock ? `## 近期对话\n${historyBlock}\n` : ""}
## 用户本轮
${message.text}`;

  const answer = await runCursor(prompt, {
    model: config.model,
    ...runtimeOpts,
    chatId: message.chatId,
    resumeChat: config.chatAgentResume !== false,
    // 群聊和私聊同一条路径：有进展就继续，只有流静默或连接失败才停。
    noTimeout: true,
  });
  const command = parseAgentCardCommand(answer, projectKeys);
  let response = answer;
  if (command) {
    console.error(`[nl-agent] → ${command.join(" ")}`);
    response = await runCommand(config, command, message);
  } else {
    sessions.ingestIdsFromText(message.chatId, answer);
  }
  pushChat(message.chatId, "user", message.text);
  pushChat(message.chatId, "assistant", replyToHistoryText(response));
  return response;
}

function pushChat(chatId, role, text) {
  const list = chatHistories.get(chatId) || [];
  list.push({ role, text: String(text).slice(0, 4000) });
  while (list.length > CHAT_HISTORY_MAX) list.shift();
  chatHistories.set(chatId, list);
}

async function ask(config, command) {
  if (command.length < 3) return "Usage: /ask <project> <question>";
  const projectName = command[1];
  const question = command.slice(2).join(" ").trim();
  const projectPath = projectPathFor(config, projectName);
  const prompt =
    "You are running from a Feishu mobile bridge. Answer the user's question " +
    "about this local project. Do not modify files, install dependencies, " +
    "commit, push, or run destructive commands.\n\n" +
    `Question: ${question}`;
  return runCursor(prompt, {
    model: config.model,
    runtime: "local",
    localCwd: projectPath,
  });
}

async function review(config, command) {
  if (command.length !== 2) return "Usage: /review <project>";
  const projectPath = projectPathFor(config, command[1]);
  const prompt =
    "Review the current git changes in this project. Prioritize bugs, " +
    "regressions, security risks, and missing tests. Do not modify files, " +
    "install dependencies, commit, push, or run destructive commands. " +
    "Return concise findings first. If there are no findings, say so.";
  return runCursor(prompt, {
    model: config.model,
    runtime: "local",
    localCwd: projectPath,
  });
}

function projectPathFor(config, projectName) {
  const projectPath = config.projects[projectName];
  if (!projectPath) {
    const known = Object.keys(config.projects).sort().join(", ") || "(none)";
    throw new Error(`Unknown project '${projectName}'. Known projects: ${known}`);
  }
  if (!fs.existsSync(projectPath)) throw new Error(`Configured project path does not exist: ${projectPath}`);
  return projectPath;
}

/**
 * Feishu Chat Agent: local + read-only ds-offline MCP (DS is core).
 * Writes never via Agent MCP — host confirm cards only.
 * Pipeline SQL GitHub read stays on cloud_code_on_diagnose/alert.
 */
function agentRuntimeForChat(config, chatId) {
  const localCwd =
    config.projects.remote ||
    config.alertCwd ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const projectCode = getEffectiveProjectCode(chatId, null, config);
  const mcpServers = buildChatMcpServers({
    projectCode,
    repoRoot: localCwd,
    agentMcpDs: config.agentMcpDs !== false,
    agentMcpMetabase: config.agentMcpMetabase !== false,
  });
  return {
    runtime: "local",
    localCwd,
    mcpServers,
    projectCode,
  };
}

/**
 * Local sql_repo enrich first; if necessary, Cloud Agent reads GitHub pipeline repo.
 * @param {"diagnose"|"alert"} mode
 */
async function maybeAttachCloudCodeAnalysis({
  config,
  chatId = null,
  classification,
  logText = "",
  repoAnalysis = null,
  mode = "diagnose",
  projectCode = "",
} = {}) {
  const enabled =
    mode === "diagnose" ? config.cloudCodeOnDiagnose === true : config.cloudCodeOnAlert === true;
  if (!enabled || !process.env.CURSOR_API_KEY) return repoAnalysis;

  const sessionKey =
    (chatId && sessionProjectByChat.get(chatId)) || config.defaultCloudRepoKey || "tiktok";
  const need = shouldCloudCodeAnalyze({
    sqlFile: classification?.sqlFile,
    category: classification?.category,
    logText,
    repoAnalysis,
    // No per-category force: whitelist (SQL/分区/…) decides; force only if caller sets it.
  });
  if (!need) return repoAnalysis;

  const cloudRepos = resolveCloudReposForCodeAnalysis(config, {
    sessionProjectKey: sessionKey,
    projectCode:
      projectCode ||
      getEffectiveProjectCode(chatId, null, config) ||
      config.dsProjectCode ||
      "",
  });
  if (!cloudRepos.length) return repoAnalysis;

  console.error(
    `[cloud-code] ${mode} sql=${classification.sqlFile} repos=${cloudRepos.map((r) => r.url).join(",")}`,
  );
  const cloud = await runCloudCodeAnalysis({
    runAgent: runCursor,
    model: config.model,
    timeoutMs: config.cloudCodeTimeoutMs || 120_000,
    cloudRepos,
    sqlFile: classification.sqlFile,
    category: classification.category,
    logText,
    varsMap: classification.varsMap || {},
    mode,
  });

  const cloudLines = (cloud.lines || [])
    .map((l) => String(l || "").replace(/^Cloud：/, "").trim())
    .filter(Boolean);
  if (!cloudLines.length) return repoAnalysis;

  const base = repoAnalysis || {
    found: false,
    useful: false,
    lines: [],
    relativePath: classification.sqlFile,
  };
  // Alert cards: keep Cloud for internal accuracy only — do not dump into 代码/Git.
  if (mode === "alert") {
    return {
      ...base,
      cloud: true,
      cloudLines,
      relativePath: base.relativePath || classification.sqlFile,
    };
  }
  const localLines = (base.lines || []).filter((l) => !/仓库未找到脚本/.test(l));
  const merged = [...localLines, ...cloudLines.map((l) => `定责：${l}`)].slice(0, 4);
  return {
    ...base,
    useful: merged.length > 0,
    cloud: true,
    cloudLines,
    lines: merged,
  };
}

/**
 * @param {string} prompt
 * @param {{ model?: string, timeoutMs?: number, runtime?: "cloud"|"local", localCwd?: string, cloudRepos?: Array<{url:string,startingRef?:string}>, mcpServers?: object|null, cancellable?: boolean, chatId?: string, resumeChat?: boolean, autoCreatePR?: boolean }} opts
 */
async function runCursor(prompt, opts = {}) {
  const {
    model = "composer-2.5",
    timeoutMs = 180_000,
    runtime = "local",
    localCwd = null,
    cloudRepos = [],
    mcpServers = null,
    cancellable = false,
    chatId = null,
    resumeChat = false,
    autoCreatePR = false,
    noTimeout = false,
  } = opts;
  if (!process.env.CURSOR_API_KEY) {
    throw new Error("CURSOR_API_KEY is required for chat / /alert / /ask（写在项目 .env）");
  }
  const resolvedModel = modelOption(model, { runtime });
  const agentOpts = buildAgentPromptOptions({
    apiKey: process.env.CURSOR_API_KEY,
    model: resolvedModel.id,
    runtime,
    localCwd,
    cloudRepos,
    autoCreatePR: Boolean(autoCreatePR),
    mcpServers,
  });
  const mcpLabel = mcpServers ? Object.keys(mcpServers).join(",") : "none";
  console.error(
    `[cursor] runtime=${runtime} model=${resolvedModel.id} mcp=${mcpLabel}` +
      (runtime === "cloud"
        ? ` repos=${(cloudRepos || []).map((r) => r.url).join(",") || "(none)"}`
        : ` cwd=${localCwd}`),
  );

  const watchChatRun = (run) =>
    waitForLiveRun(run, { log: (line) => console.error(line) }).catch((error) => {
      if (error?.liveness) return error.message;
      throw error;
    });

  const waitForRun = (run) =>
    run.wait().then((result) => {
      if (result?.status === "error") {
        return `Cursor run failed: ${result.result ?? result.id ?? "unknown error"}`;
      }
      return String(result?.result ?? "").trim();
    });

  const waitWithTimeout = (run, agentLabel = "Agent") => {
    if (noTimeout) return watchChatRun(run);
    const waited = waitForRun(run);
    const timeout = new Promise((_, reject) => {
      setTimeout(async () => {
        try {
          if (run && typeof run.supports === "function" && run.supports("cancel")) {
            await run.cancel();
          }
        } catch {
          // ignore
        }
        reject(
          new Error(
            `Cursor ${agentLabel} 超时（>${Math.round(timeoutMs / 1000)}s），请重发或改用 /diagnose /slow`,
          ),
        );
      }, timeoutMs);
    });
    return Promise.race([waited, timeout]);
  };

  // Cloud code analysis: create+send so we can cancel on timeout (Agent.prompt cannot).
  if (cancellable && runtime === "cloud") {
    const agent = await Agent.create(agentOpts);
    let run = null;
    try {
      run = await agent.send(prompt, { model: resolvedModel });
      return await waitWithTimeout(run);
    } finally {
      try {
        if (typeof agent.close === "function") agent.close();
        else if (agent[Symbol.asyncDispose]) await agent[Symbol.asyncDispose]();
      } catch {
        // ignore
      }
    }
  }

  // Feishu NL Chat: durable agent per chat (resume) when enabled.
  // Local resume does not keep model — must pass model on every send().
  const resumeEnabled =
    resumeChat &&
    chatId &&
    runtime === "local" &&
    process.env.FEISHU_CHAT_RESUME !== "0";
  if (resumeEnabled) {
    const prevId = sessions.get(chatId).agentId;
    let agent = null;
    try {
      if (prevId) {
        try {
          agent = await Agent.resume(prevId, {
            apiKey: process.env.CURSOR_API_KEY,
            model: resolvedModel,
            ...(localCwd ? { cwd: localCwd } : {}),
            ...(mcpServers ? { mcpServers } : {}),
          });
          console.error(`[cursor] resume agentId=${prevId}`);
        } catch (error) {
          console.error(
            `[cursor] resume failed (${error.message}); create new agent`,
          );
          sessions.clearAgentId(chatId);
          agent = await Agent.create(agentOpts);
        }
      } else {
        agent = await Agent.create(agentOpts);
      }
      const run = await agent.send(prompt, { model: resolvedModel });
      const text = await waitWithTimeout(run, "Chat");
      if (agent.agentId) sessions.setAgentId(chatId, agent.agentId);
      return text;
    } finally {
      try {
        if (agent) {
          if (typeof agent.close === "function") agent.close();
          else if (agent[Symbol.asyncDispose]) await agent[Symbol.asyncDispose]();
        }
      } catch {
        // ignore
      }
    }
  }

  const run = Agent.prompt(prompt, agentOpts).then((result) => {
    if (result.status === "error") {
      return `Cursor run failed: ${result.result ?? result.id ?? "unknown error"}`;
    }
    return String(result.result ?? "").trim();
  });
  if (noTimeout) {
    const agent = await Agent.create(agentOpts);
    try {
      const liveRun = await agent.send(prompt, { model: resolvedModel });
      return await watchChatRun(liveRun);
    } finally {
      try {
        if (typeof agent.close === "function") agent.close();
        else if (agent[Symbol.asyncDispose]) await agent[Symbol.asyncDispose]();
      } catch {
        // ignore
      }
    }
  }
  const timeout = new Promise((_, reject) => {
    setTimeout(
      () =>
        reject(
          new Error(
            `Cursor Agent 超时（>${Math.round(timeoutMs / 1000)}s），请重发或改用 /diagnose /slow`,
          ),
        ),
      timeoutMs,
    );
  });
  return Promise.race([run, timeout]);
}

function startEventConsumer() {
  const args = ["event", "consume", EVENT_KEY, "--as", "bot"];
  const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE;
  if (profile) args.unshift("--profile", profile);
  const child = spawn("lark-cli", args, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  child.stdout.setEncoding("utf8");
  return child;
}

function isRemoteBusBusy(stderrText = "") {
  return /another event bus|online_instance_cnt\s*=\s*[1-9]|only one bus should run/i.test(
    stderrText,
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait until lark-cli prints ready, or reject on early exit / timeout.
 * Collects stderr for bus-conflict detection (lark-cli exits when remote bus exists).
 */
async function waitForReady(child, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    let stderrBuf = "";
    const timeout = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const err = new Error("Timed out waiting for lark-cli event consumer to become ready.");
      err.stderr = stderrBuf;
      reject(err);
    }, timeoutMs);

    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk;
      process.stderr.write(chunk);
      if (chunk.includes(`[event] ready event_key=${EVENT_KEY}`)) {
        clearTimeout(timeout);
        resolve({ stderr: stderrBuf });
      }
    });

    child.on("exit", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        const err = new Error(`lark-cli event consumer exited early with code ${code}`);
        err.exitCode = code;
        err.stderr = stderrBuf;
        err.busy = isRemoteBusBusy(stderrBuf);
        reject(err);
      }
    });
  });
}

/**
 * lark-cli refuses a second global WS when online_instance_cnt>0 (CLI guard, not Feishu hard limit).
 * During ECS rollouts the old task still holds the bus — retry until it drops or attempts exhaust.
 */
export async function startEventConsumerUntilReady({
  maxAttempts = Number(process.env.LARK_EVENT_READY_ATTEMPTS || 60),
  baseDelayMs = Number(process.env.LARK_EVENT_READY_DELAY_MS || 5000),
  maxDelayMs = Number(process.env.LARK_EVENT_READY_MAX_DELAY_MS || 30_000),
  readyTimeoutMs = Number(process.env.LARK_EVENT_READY_TIMEOUT_MS || 30_000),
  log = console.error,
  start = startEventConsumer,
  wait = waitForReady,
  sleepFn = sleep,
} = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const child = start();
    try {
      await wait(child, { timeoutMs: readyTimeoutMs });
      if (attempt > 1) log(`[event] ready after ${attempt} attempt(s)`);
      return child;
    } catch (error) {
      lastErr = error;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const busy = error.busy || isRemoteBusBusy(error.stderr || "");
      const delay = Math.min(baseDelayMs * attempt, maxDelayMs);
      log(
        `[event] ready attempt ${attempt}/${maxAttempts} failed: ${error.message}` +
          (busy ? " (remote event bus still held; waiting for previous instance to release)" : ""),
      );
      if (attempt >= maxAttempts) break;
      await sleepFn(delay);
    }
  }
  throw lastErr || new Error("lark-cli event consumer failed to become ready");
}

async function reply(messageId, text) {
  const args = [
    "im",
    "+messages-reply",
    "--message-id",
    messageId,
    "--text",
    text,
    "--as",
    "bot",
  ];
  const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE;
  if (profile) args.unshift("--profile", profile);
  await runProcess("lark-cli", args);
}

async function replyCard(messageId, card) {
  const args = [
    "im",
    "+messages-reply",
    "--message-id",
    messageId,
    "--msg-type",
    "interactive",
    "--content",
    JSON.stringify(card),
    "--as",
    "bot",
  ];
  const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE;
  if (profile) args.unshift("--profile", profile);
  await runProcess("lark-cli", args);
}

/** Proactive push (alert watch). Prefer chatId for p2p bots. Supports interactive card. */
async function sendText({ chatId, userId, text, card }) {
  if (card) {
    try {
      await sendCard({ chatId, userId, card });
      return;
    } catch (error) {
      console.error(`[sendCard] fallback to text: ${error.message}`);
    }
  }
  const plain = sanitizeFeishuReply(text || "(empty)") || "(empty)";
  const args = ["im", "+messages-send", "--as", "bot", "--text", plain];
  if (chatId) args.push("--chat-id", chatId);
  else if (userId) args.push("--user-id", userId);
  else throw new Error("sendText requires chatId or userId");
  const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE;
  if (profile) args.unshift("--profile", profile);
  await runProcess("lark-cli", args);
}

/** Feishu markdown/post — native code blocks (language + copy). */
async function sendMarkdown({ chatId, userId, markdown }) {
  const args = [
    "im",
    "+messages-send",
    "--as",
    "bot",
    "--markdown",
    String(markdown || ""),
  ];
  if (chatId) args.push("--chat-id", chatId);
  else if (userId) args.push("--user-id", userId);
  else throw new Error("sendMarkdown requires chatId or userId");
  const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE;
  if (profile) args.unshift("--profile", profile);
  await runProcess("lark-cli", args);
}

async function sendCard({ chatId, userId, card }) {
  const args = [
    "im",
    "+messages-send",
    "--as",
    "bot",
    "--msg-type",
    "interactive",
    "--content",
    JSON.stringify(card),
  ];
  if (chatId) args.push("--chat-id", chatId);
  else if (userId) args.push("--user-id", userId);
  else throw new Error("sendCard requires chatId or userId");
  const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE;
  if (profile) args.unshift("--profile", profile);
  await runProcess("lark-cli", args);
}

async function deliverReply(messageId, response, config) {
  if (response && typeof response === "object" && response.card) {
    try {
      await replyCard(messageId, response.card);
      // 诊断自动深挖等：卡片之外再跟一条 Agent 结论
      const rawText = response.text != null ? String(response.text) : "";
      if (/【Agent 深挖】/.test(rawText)) {
        const dive = rawText.split("【Agent 深挖】")[1]?.trim();
        if (dive) {
          await reply(
            messageId,
            trimReply(`🔎 Agent 深挖\n${dive}`, config.maxReplyChars),
          );
        }
      }
      return;
    } catch (error) {
      console.error(`[replyCard] fallback to text: ${error.message}`);
      const fallback = response.text != null ? response.text : JSON.stringify(response.card);
      await reply(messageId, trimReply(String(fallback), config.maxReplyChars));
      return;
    }
  }
  const text =
    response && typeof response === "object" && response.text != null
      ? response.text
      : response;
  await reply(messageId, trimReply(String(text ?? ""), config.maxReplyChars));
}

function replyToHistoryText(response) {
  if (response && typeof response === "object") {
    return String(response.text || "").slice(0, 4000);
  }
  return String(response || "").slice(0, 4000);
}

async function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let stdout = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (process.env.LARK_REPLY_DEBUG) process.stderr.write(chunk);
    });
    child.on("exit", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${command} exited with code ${code}: ${stderr}`));
    });
  });
}

function trimReply(text, maxChars) {
  const clean = sanitizeFeishuReply(String(text).trim() || "(empty response)");
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 80).trimEnd()}\n\n[truncated locally; see computer logs for full output]`;
}

/** Immediate ack: react OnIt on the user message. Returns reaction_id when available. */
async function ackReaction(messageId, emojiType = "OnIt") {
  if (!messageId) return null;
  try {
    const args = [
      "im",
      "reactions",
      "create",
      "--params",
      JSON.stringify({ message_id: messageId }),
      "--data",
      JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
      "--as",
      "bot",
      "--format",
      "json",
    ];
    const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE;
    if (profile) args.unshift("--profile", profile);
    const stdout = await runProcess("lark-cli", args);
    const parsed = safeJson(stdout);
    return (
      parsed?.data?.reaction_id ||
      parsed?.reaction_id ||
      parsed?.data?.reactionId ||
      null
    );
  } catch (error) {
    console.error(`[ackReaction] ${error.message}`);
    return null;
  }
}

async function clearReaction(messageId, reactionId) {
  if (!messageId || !reactionId) return;
  try {
    const args = [
      "im",
      "reactions",
      "delete",
      "--params",
      JSON.stringify({ message_id: messageId, reaction_id: reactionId }),
      "--as",
      "bot",
    ];
    const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE;
    if (profile) args.unshift("--profile", profile);
    await runProcess("lark-cli", args);
  } catch (error) {
    console.error(`[clearReaction] ${error.message}`);
  }
}

/** Replace OnIt with CheckMark / CrossMark when work finishes. */
async function finishAck(messageId, reactionId, ok) {
  if (!messageId) return;
  await clearReaction(messageId, reactionId);
  await ackReaction(messageId, ok ? "CheckMark" : "CrossMark");
}

function safeJson(text) {
  try {
    return JSON.parse(String(text || "").trim());
  } catch {
    return null;
  }
}

function firstString(...values) {
  return values.find((value) => typeof value === "string" && value.length > 0);
}

async function handleMessage(config, message) {
  const alertChat = isAlertChat(config, message.chatId);
  const isP2p = message.chatType === "p2p";
  // Default: personal bot DM. Groups only if explicitly listed in alert_chat_ids.
  if (!isP2p && !alertChat) {
    console.error(`Ignored non-p2p chat ${message.chatId} (${message.chatType})`);
    return;
  }
  if (config.allowedUsers.size > 0 && !config.allowedUsers.has(message.senderId)) {
    console.error(`[auth] blocked sender ${message.senderId} (not in allowlist)`);
    await sendText({ chatId: message.chatId, text: "您无权使用此 Bot，如需访问请联系管理员。" });
    return;
  }
  if (config.allowedChats.size > 0 && !config.allowedChats.has(message.chatId) && !alertChat) {
    console.error(`Ignored chat ${message.chatId}`);
    return;
  }

  // Remember p2p chat_id for more reliable pushes (user_id alone also works).
  if (isP2p && failureWatcher?.registerRecipient) {
    failureWatcher.registerRecipient({
      userId: message.senderId,
      chatId: message.chatId,
      chatType: message.chatType,
    });
  }

  // Groups often send 「@bot /cmd …」; strip mentions before routing.
  const trimmed = stripBotMention(message.text);
  message = { ...message, text: trimmed };

  if (looksLikeMcpQuestion(trimmed)) {
    const response = await formatMcpArchitectureStatus(config);
    await deliverReply(message.messageId, response, config);
    return;
  }

  if (/^(help|\/help|帮助|你好|hello)$/i.test(trimmed)) {
    await deliverReply(
      message.messageId,
      { card: welcomeCard({ dsReadonly: config.dsReadonly }), text: HELP_TEXT },
      config,
    );
    return;
  }

  if (looksLikeBotStatus(trimmed)) {
    const response = await runCommand(config, ["/status"], message);
    await deliverReply(message.messageId, response, config);
    return;
  }

  // Explicit topic switch → new Chat agent + drop task caches (keep project).
  if (/^(新话题|换个话题|换话题|重新开始|清空上下文)$/i.test(trimmed)) {
    sessions.resetTopic(message.chatId);
    await deliverReply(
      message.messageId,
      "已开新话题（Chat 上下文已清空）。直接说下一件事即可。",
      config,
    );
    return;
  }

  // Plain YES/NO / 确认/取消 for pending rerun (no leading slash required).
  if (
    /^(YES|NO|确认|取消|是的?|否)$/i.test(trimmed) &&
    pendingConfirms.has(message.chatId)
  ) {
    const accepted = /^(YES|确认|是的?)$/i.test(trimmed);
    const response = await handleConfirm(config, message, accepted);
    await deliverReply(message.messageId, response, config);
    return;
  }

  let command = parseCommand(message.text);
  // Slash → runCommand.
  // Why/how/optimize after slow|diagnose → Chat Agent first（禁止当列表意图）.
  // Other high-confidence NL → host. Else → Chat.
  let chatEnrich = null;
  if (!command) {
    const snap = sessions.snapshot(message.chatId);
    chatEnrich = resolveChatEnrichment(message.text, snap);
    const explainFirst =
      isAgentExplainIntent(message.text) &&
      (snap.lastIntent === "slow" ||
        snap.lastIntent === "diagnose" ||
        snap.lastIntent === "failed" ||
        snap.lastIntent === "log" ||
        snap.hasSlowCache);
    if (explainFirst) {
      if (!chatEnrich) {
        chatEnrich =
          snap.lastIntent === "slow" || snap.hasSlowCache
            ? { mode: "interpret_slow", label: "解读慢 SQL" }
            : { mode: "interpret_diagnose", label: "解读诊断" };
      }
      console.error(`[nl-chat] enrich-first=${chatEnrich.mode}`);
    } else {
      command = parseNlHostCommand(message.text, snap);
      if (command) {
        console.error(`[nl-host] → ${command.join(" ")}`);
      } else if (chatEnrich) {
        console.error(`[nl-chat] enrich=${chatEnrich.mode} (${chatEnrich.label})`);
      }
    }
  }

  let response;
  let ackId = null;
  let workOk = true;
  try {
    if (command) {
      const needsAck = ["/diagnose", "/slow", "/progress", "/board"].includes(command[0]);
      if (needsAck) {
        try {
          ackId = await ackReaction(message.messageId);
        } catch {
          // ignore
        }
      }
      response = await runCommand(config, command, message);
      // Keep shortcut results in history so follow-ups like「怎么修复」can chat over them.
      if (
        response &&
        ["/diagnose", "/failed", "/log", "/tasks", "/slow", "/progress", "/board", "/rerun", "/rerun-all", "/force-success", "/fs"].includes(
          command[0],
        )
      ) {
        pushChat(message.chatId, "user", message.text);
        pushChat(message.chatId, "assistant", replyToHistoryText(response));
      }
    } else if ((isP2p || alertChat) && looksLikeAlert(message.text)) {
      response = await handleAlert(config, message.text, message);
      pushChat(message.chatId, "user", message.text.slice(0, 1500));
      pushChat(message.chatId, "assistant", replyToHistoryText(response));
    } else if (isP2p || alertChat) {
      try {
        ackId = await ackReaction(message.messageId);
      } catch {
        // ignore
      }
      // Open NL → Chat Agent（解释类带 enrichment，发挥分析能力）
      response = await handleChat(config, message, chatEnrich);
    } else {
      return;
    }
  } catch (error) {
    workOk = false;
    response = `Error: ${error.message}`;
  }
  try {
    await deliverReply(message.messageId, response, config);
  } catch (error) {
    workOk = false;
    console.error(`[deliverReply] ${error.message}`);
    try {
      await reply(message.messageId, `Error: ${error.message}`);
    } catch {
      // ignore
    }
  } finally {
    if (ackId) {
      const ok =
        workOk && !String(replyToHistoryText(response) || "").startsWith("Error:");
      await finishAck(message.messageId, ackId, ok);
    }
  }
}

async function handleCardAction(action) {
  const config = runtimeConfig;
  if (!config) {
    return { toast: { type: "error", content: "bot 未就绪" } };
  }
  if (config.allowedUsers.size > 0) {
    if (!action.openId || !config.allowedUsers.has(action.openId)) {
      console.error(`[auth] blocked card action openId=${action.openId || "(none)"} action=${action.action}`);
      return { toast: { type: "error", content: "无权限：您不在授权用户列表中" } };
    }
  }

  const chatId = action.chatId;
  const v = action.value || {};
  const name = action.action;

  try {
    if (name === "diagnose") {
      const id = Number(v.processInstanceId);
      if (!id) return { toast: { type: "error", content: "缺少实例 id" } };
      const fakeMsg = {
        chatId: chatId || `cb:${action.openId || "anon"}`,
        senderId: action.openId,
        messageId: action.messageId,
      };
      const result = await handleDiagnose(config, id, fakeMsg, v.projectCode);
      if (chatId && result?.card) {
        await sendCard({ chatId, card: result.card });
      } else if (action.openId && result?.card) {
        await sendCard({ userId: action.openId, card: result.card });
      }
      if (result?.text && /【Agent 深挖】/.test(String(result.text))) {
        const dive = String(result.text).split("【Agent 深挖】")[1]?.trim();
        if (dive) {
          if (chatId) await sendText({ chatId, text: `🔎 Agent 深挖\n${dive}` });
          else if (action.openId) await sendText({ userId: action.openId, text: `🔎 Agent 深挖\n${dive}` });
        }
      }
      return { toast: { type: "success", content: `诊断 #${id} 已发送` } };
    }

    if (name === "agent_deep_dive") {
      const id = Number(v.processInstanceId);
      if (!id) return { toast: { type: "error", content: "缺少实例 id" } };
      if (!process.env.CURSOR_API_KEY) {
        return { toast: { type: "error", content: "未配置 CURSOR_API_KEY" } };
      }
      const fakeMsg = {
        chatId: chatId || `cb:${action.openId || "anon"}`,
        senderId: action.openId,
        messageId: action.messageId,
      };
      const sess = sessions.get(fakeMsg.chatId);
      const projectCode = getEffectiveProjectCode(
        fakeMsg.chatId,
        v.projectCode || null,
        config,
      );
      const dive = await runDiagnoseAgentDeepDive(config, fakeMsg, {
        processInstanceId: id,
        taskId: Number(v.taskId) || sess.taskInstanceId,
        category: v.category || "未知",
        summary: sess.summary || "",
        projectCode,
      });
      sessions.setLastIntent(fakeMsg.chatId, "diagnose", {
        processInstanceId: id,
        taskInstanceId: Number(v.taskId) || sess.taskInstanceId,
        projectCode: String(projectCode || ""),
        summary: String(dive || "").slice(0, 1200),
        agentDive: String(dive || "").slice(0, 800),
      });
      const out = `🔎 Agent 深挖 #${id}\n${dive || "(empty)"}`;
      if (chatId) await sendText({ chatId, text: out });
      else if (action.openId) await sendText({ userId: action.openId, text: out });
      return { toast: { type: "success", content: "Agent 深挖完成" } };
    }

    if (name === "agent_interpret_slow") {
      if (!process.env.CURSOR_API_KEY) {
        return { toast: { type: "error", content: "未配置 CURSOR_API_KEY" } };
      }
      const fakeMsg = {
        chatId: chatId || `cb:${action.openId || "anon"}`,
        senderId: action.openId,
        messageId: action.messageId,
      };
      if (!sessions.hasSlowCache(fakeMsg.chatId)) {
        return { toast: { type: "error", content: "请先 /slow" } };
      }
      const dive = await runSlowAgentInterpret(
        config,
        fakeMsg,
        "请解读最慢 Beeline SQL 并给优化方向",
      );
      const out = `🔎 Agent 慢 SQL 解读\n${dive || "(empty)"}`;
      if (chatId) await sendText({ chatId, text: out });
      else if (action.openId) await sendText({ userId: action.openId, text: out });
      return { toast: { type: "success", content: "Agent 解读完成" } };
    }

    if (name === "log" || name === "slow_sql_log") {
      const taskId = Number(v.option || v.taskId);
      if (!taskId) return { toast: { type: "error", content: "缺少任务 id" } };
      const fakeMsg = {
        chatId: chatId || `cb:${action.openId || "anon"}`,
        senderId: action.openId,
        messageId: action.messageId,
      };
      const text = await handleLog(config, taskId, fakeMsg, v.projectCode);
      if (chatId) await sendText({ chatId, text });
      else if (action.openId) await sendText({ userId: action.openId, text });
      return { toast: { type: "success", content: `日志 #${taskId}` } };
    }

    if (name === "slow_sql_detail") {
      let row = resolveSlowSqlOption(v.option ?? v.index, v.bundleId);
      if (!row) {
        return {
          toast: {
            type: "error",
            content: "明细已过期，请重新 /slow",
          },
        };
      }
      const env = loadDsEnv();
      const projectCode = getEffectiveProjectCode(
        chatId,
        v.projectCode || null,
        config,
      );
      try {
        const ds = getDsClient(config, projectCode);
        row = await hydrateSlowSqlFromLog(ds, row);
      } catch (error) {
        console.error(`[slow_sql_detail] hydrate: ${error.message}`);
      }
      const jobUrl = buildTaskInstanceUiUrl({
        apiUrl: env.apiUrl,
        projectCode,
        processInstanceId: row.processInstanceId || null,
        taskInstanceId: row.jobId,
      });
      const markdown = formatSlowSqlDetailText(row, { jobUrl });
      try {
        if (chatId) await sendMarkdown({ chatId, markdown });
        else if (action.openId) await sendMarkdown({ userId: action.openId, markdown });
      } catch (error) {
        console.error(`[slow_sql_detail] markdown failed: ${error.message}`);
        if (chatId) await sendText({ chatId, text: markdown });
        else if (action.openId) await sendText({ userId: action.openId, text: markdown });
      }
      return { toast: { type: "success", content: `SQL #${row.jobId || "?"}` } };
    }

    if (name === "auto_fix_request") {
      const processInstanceId = Number(v.processInstanceId);
      const fixTaskId = v.taskId ? Number(v.taskId) : null;
      const sqlFile = String(v.sqlFile || "");
      const taskName = String(v.taskName || "");
      if (!processInstanceId || !sqlFile) {
        return { toast: { type: "error", content: "缺少实例或脚本信息" } };
      }
      const dedupeKey = `${processInstanceId}:${fixTaskId || ""}`;
      if (autoFixInFlightByKey.has(dedupeKey)) {
        return { toast: { type: "info", content: "该任务修复已在进行中" } };
      }
      autoFixInFlightByKey.set(dedupeKey, Date.now());
      const fixProjectCode = getEffectiveProjectCode(chatId, v.projectCode || null, config);
      const target = chatId ? { chatId } : { userId: action.openId };
      (async () => {
        try {
          await sendMarkdown({
            ...target,
            markdown: `🔧 **修复 Agent 已启动**\n任务 #${fixTaskId || "?"} ${taskName}\n脚本：\`${sqlFile}\`\n自动定位根因，能修会直接开 PR 推给你（几分钟）。`,
          });
          const ds = getDsClient(config);
          let logText = "";
          try {
            if (fixTaskId) logText = await ds.getTaskLogChunks(fixTaskId);
          } catch (e) {
            console.error(`[auto_fix] getTaskLogChunks: ${e.message}`);
          }
          let dataDate = "";
          const varsMap = {};
          try {
            const inst = await ds.getProcessInstance(processInstanceId);
            dataDate = getGlobalParam(inst, "data_date") || "";
            const gp =
              typeof inst?.globalParams === "string"
                ? JSON.parse(inst.globalParams)
                : inst?.globalParams;
            if (Array.isArray(gp)) {
              for (const p of gp) {
                if (p?.prop) varsMap[p.prop] = String(p.value ?? "");
              }
            }
          } catch {}
          const cloudRepos = resolveCloudReposForCodeAnalysis(config, {
            sessionProjectKey:
              (chatId && sessionProjectByChat.get(chatId)) || config.defaultCloudRepoKey || "tiktok",
            projectCode: fixProjectCode || config.dsProjectCode || "",
          });
          const result = await runCloudCodeFix({
            runAgent: runCursor,
            model: config.model,
            timeoutMs: 15 * 60 * 1000,
            cloudRepos,
            sqlFile,
            category: "",
            logText,
            varsMap,
            taskName,
            dataDate,
          });
          if (result.prUrl) {
            await sendMarkdown({
              ...target,
              markdown: `✅ **修复 PR 已开**\n${result.prUrl}\n\n**Agent 根因判断：**\n${result.notes || "（无）"}\n\n下一步：找人 approve 合并 → 回告警卡点「一键重跑」`,
            });
          } else {
            const reason = result.noPrReason || result.error || result.message || "Agent 未产出 PR";
            await sendMarkdown({
              ...target,
              markdown: `ℹ️ **未自动提 PR**\n原因：${reason}\n${result.notes ? `\n**Agent 分析：**\n${result.notes}` : ""}\n\n可点「诊断」看详情或手动处理`,
            });
          }
        } catch (e) {
          console.error(`[auto_fix] failed: ${e.message}`);
          try {
            await sendMarkdown({ ...target, markdown: `⚠️ 修复 Agent 异常：${String(e.message).slice(0, 150)}` });
          } catch {}
        } finally {
          autoFixInFlightByKey.delete(dedupeKey);
        }
      })();
      return { toast: { type: "info", content: "修复 Agent 启动中" } };
    }

    if (name === "rerun_request") {
      if (config.dsReadonly) {
        return { toast: { type: "error", content: "只读模式，禁止重跑" } };
      }
      const id = Number(v.processInstanceId);
      if (!id) return { toast: { type: "error", content: "缺少实例 id" } };
      const executeType = v.executeType || "START_FAILURE_TASK_PROCESS";
      const key = chatId || `user:${action.openId}`;
      if (chatId) lastFailureByChat.set(chatId, id);
      const projectCode = getEffectiveProjectCode(
        chatId,
        v.projectCode || null,
        config,
      );
      const pending = pendingConfirms.set(key, {
        kind: "execute",
        processInstanceId: id,
        executeType,
        projectCode,
        openId: action.openId,
        summary: `实例 #${id}`,
      });
      const env = loadDsEnv();
      const uiUrl = buildProcessInstanceUiUrl({
        apiUrl: env.apiUrl,
        projectCode,
        processInstanceId: id,
      });
      const card = confirmCard({
        title: "确认重跑？",
        summary: pending.summary,
        risk: "会改生产实例状态；不改工作流定义。整实例重跑影响更大。",
        nonce: pending.nonce,
        kind: pending.kind,
        processInstanceId: id,
        executeType,
        uiUrl,
        showRerunOptions: true,
      });
      if (chatId) await sendCard({ chatId, card });
      else if (action.openId) await sendCard({ userId: action.openId, card });
      return { toast: { type: "info", content: "请选择重跑方式" } };
    }

    if (name === "force_success_request") {
      if (config.dsReadonly) {
        return { toast: { type: "error", content: "只读模式，禁止强制成功" } };
      }
      const taskId = Number(v.taskId);
      if (!taskId) return { toast: { type: "error", content: "缺少任务 id" } };
      const processInstanceId = v.processInstanceId
        ? Number(v.processInstanceId)
        : undefined;
      const key = chatId || `user:${action.openId}`;
      if (chatId && processInstanceId) lastFailureByChat.set(chatId, processInstanceId);
      if (chatId) lastTaskByChat.set(chatId, taskId);
      const projectCode = getEffectiveProjectCode(
        chatId,
        v.projectCode || null,
        config,
      );
      const pending = pendingConfirms.set(key, {
        kind: "force-success",
        taskInstanceId: taskId,
        processInstanceId,
        projectCode,
        openId: action.openId,
        summary: `强制成功任务 #${taskId}`,
      });
      const env = loadDsEnv();
      const uiUrl = processInstanceId
        ? buildProcessInstanceUiUrl({
            apiUrl: env.apiUrl,
            projectCode,
            processInstanceId,
          })
        : "";
      const card = confirmCard({
        title: "确认强制成功？",
        summary: pending.summary,
        risk: "跳过真实执行；下游可能还需重跑实例。",
        nonce: pending.nonce,
        kind: pending.kind,
        taskInstanceId: taskId,
        processInstanceId,
        uiUrl,
      });
      if (chatId) await sendCard({ chatId, card });
      else if (action.openId) await sendCard({ userId: action.openId, card });
      return { toast: { type: "info", content: "请确认强制成功" } };
    }

    if (name === "fs_wf_picked") {
      const processInstanceId = Number(v.processInstanceId);
      if (!processInstanceId) return { toast: { type: "error", content: "缺少实例 id" } };
      const ds = getDsClient(config);
      const page = await ds.listTaskInstances({
        processInstanceId,
        stateType: "FAILURE",
        pageSize: 100,
      });
      const failedNodes = (page?.totalList || []).map((t) => ({
        id: t.id,
        name: t.name || `#${t.id}`,
        taskType: t.taskType || "?",
      }));
      const card = fsDrillConfirmCard({
        processInstanceId,
        instName: v.instName || "",
        country: v.country || "",
        dataDate: v.dataDate || "",
        failedNodes,
      });
      if (chatId) await sendCard({ chatId, card });
      else if (action.openId) await sendCard({ userId: action.openId, card });
      return { toast: { type: "info", content: "请确认下钻" } };
    }

    if (name === "fs_drill_cancel") {
      return { toast: { type: "info", content: "已取消" } };
    }

    if (name === "fs_drill_confirm") {
      if (config.dsReadonly) return { toast: { type: "error", content: "只读模式，禁止强制成功" } };
      const processInstanceId = Number(v.processInstanceId);
      if (!processInstanceId) return { toast: { type: "error", content: "缺少实例 id" } };
      const ds = getDsClient(config, getEffectiveProjectCode(chatId, null, config));
      const qualityTasks = await drillForQualityTasks(ds, processInstanceId);
      if (!qualityTasks.length) {
        const text =
          `实例 #${processInstanceId} 下未找到失败的 quality-task。\n` +
          `可用 /tasks ${processInstanceId} 手动查看节点状态。`;
        if (chatId) await sendText({ chatId, text });
        else if (action.openId) await sendText({ userId: action.openId, text });
        return { toast: { type: "info", content: "未找到 quality-task" } };
      }
      const [first, ...rest] = qualityTasks;
      const card = fsQualityConfirmCard({
        taskInstanceId: first.id,
        taskName: first.name,
        parentName: first.parentName,
        processInstanceId,
        remainingJson: JSON.stringify(rest),
        current: 1,
        total: qualityTasks.length,
      });
      if (chatId) await sendCard({ chatId, card });
      else if (action.openId) await sendCard({ userId: action.openId, card });
      return { toast: { type: "info", content: `找到 ${qualityTasks.length} 个 quality-task，开始逐个确认` } };
    }

    if (name === "fs_quality_confirm" || name === "fs_quality_skip") {
      if (name === "fs_quality_confirm" && config.dsReadonly) {
        return { toast: { type: "error", content: "只读模式，禁止强制成功" } };
      }
      const taskInstanceId = Number(v.taskInstanceId);
      const processInstanceId = Number(v.processInstanceId);
      const current = Number(v.current || 1);
      const total = Number(v.total || 1);
      let remaining = [];
      try { remaining = JSON.parse(v.remainingJson || "[]"); } catch { remaining = []; }

      if (name === "fs_quality_confirm" && taskInstanceId) {
        const ds = getDsClient(config, getEffectiveProjectCode(chatId, null, config));
        await ds.forceTaskSuccess(taskInstanceId);
        auditLog?.write({
          openId: action.openId || "unknown",
          action: "force-success",
          detail: `quality-task #${taskInstanceId} via guided flow`,
          ok: true,
        });
      }

      if (!remaining.length) {
        const text = `强制成功流程完成：${current}/${total} 已处理。`;
        if (chatId) await sendText({ chatId, text });
        else if (action.openId) await sendText({ userId: action.openId, text });
        return {
          toast: {
            type: "success",
            content: name === "fs_quality_confirm" ? `已强制成功 #${taskInstanceId}` : `已跳过`,
          },
        };
      }

      const [next, ...rest] = remaining;
      const card = fsQualityConfirmCard({
        taskInstanceId: next.id,
        taskName: next.name,
        parentName: next.parentName,
        processInstanceId,
        remainingJson: JSON.stringify(rest),
        current: current + 1,
        total,
      });
      if (chatId) await sendCard({ chatId, card });
      else if (action.openId) await sendCard({ userId: action.openId, card });
      return {
        toast: {
          type: name === "fs_quality_confirm" ? "success" : "info",
          content: name === "fs_quality_confirm" ? `已强制成功 #${taskInstanceId}` : "已跳过",
        },
      };
    }

    if (name === "confirm_yes" || name === "confirm_no") {
      const nonce = v.nonce;
      const pending = nonce
        ? pendingConfirms.getByNonce(nonce)
        : chatId
          ? pendingConfirms.getByChat(chatId)
          : null;
      if (!pending) {
        return {
          toast: { type: "info", content: "确认已过期或不存在" },
          card: cancelledCard({ reason: "确认已过期或不存在。" }),
        };
      }
      if (pending.openId && action.openId && pending.openId !== action.openId) {
        return { toast: { type: "error", content: "仅发起人可确认" } };
      }
      pendingConfirms.delByChat(pending.chatId);
      if (name === "confirm_no") {
        return {
          toast: { type: "info", content: "已取消" },
          card: cancelledCard(),
        };
      }
      if (config.dsReadonly) {
        return {
          toast: { type: "error", content: "只读模式已拒绝" },
          card: cancelledCard({ reason: "只读模式：已拒绝写操作。" }),
        };
      }
      // Option buttons may override executeType / kind
      if (v.executeType) pending.executeType = v.executeType;
      if (v.kind) pending.kind = v.kind;
      if (v.taskInstanceId) pending.taskInstanceId = Number(v.taskInstanceId);
      if (v.processInstanceId) pending.processInstanceId = Number(v.processInstanceId);
      if (pending.kind === "execute" && pending.executeType) {
        pending.summary = `实例 #${pending.processInstanceId} → ${pending.executeType}`;
      }
      const resultText = await executePendingWrite(config, pending);
      const env = loadDsEnv();
      const uiUrl =
        pending.processInstanceId != null
          ? buildProcessInstanceUiUrl({
              apiUrl: env.apiUrl,
              projectCode: getEffectiveProjectCode(chatId, null, config),
              processInstanceId: pending.processInstanceId,
            })
          : "";
      return {
        toast: { type: "success", content: "已提交" },
        card: disabledConfirmCard({
          summary: pending.summary,
          resultText,
          ok: true,
          uiUrl,
        }),
      };
    }

    return { toast: { type: "info", content: `未知操作: ${name}` } };
  } catch (error) {
    console.error(`[card-action] ${name}: ${error.message}`);
    return { toast: { type: "error", content: clipToast(error.message, 60) } };
  }
}

function clipToast(s, n) {
  const t = String(s || "").replace(/\n/g, " ");
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

async function main() {
  const configFlagIndex = process.argv.indexOf("--config");
  const configPath = configFlagIndex >= 0 ? process.argv[configFlagIndex + 1] : "config.json";
  const config = loadConfig(configPath);
  runtimeConfig = config;
  auditLog = createAuditLog(
    path.resolve(path.dirname(config.configPath), ".data/audit.jsonl"),
  );

  const profile = process.env.LARK_PROFILE || process.env.FEISHU_PROFILE || "(default)";
  console.error(`config: ${config.configPath}`);
  console.error(
    `lark profile: ${profile}; allowed_users: ${
      config.allowedUsers.size ? [...config.allowedUsers].join(", ") : "(any)"
    }; Alert chats: ${[...config.alertChatIds].join(", ") || "(none)"}; ` +
      `backend: ${process.env.CURSOR_WEBHOOK_ALERT_URL ? "webhook" : "local-agent"}; ` +
      `alert_mode: ${describeAlertMode(config)}`,
  );
  console.error(
    `mcp: ds=${config.agentMcpDs === false ? "off" : "on"} metabase=${
      config.agentMcpMetabase === false
        ? "off"
        : process.env.METABASE_API_KEY
          ? "on"
          : "missing METABASE_API_KEY"
    }`,
  );

  // Resolve / persist webhook token before starting ingress
  if (config.dsAlertWebhook?.enabled) {
    config.dsAlertWebhook.token = resolveWebhookToken(
      config,
      path.dirname(config.configPath),
    );
  }

  // HTTP health / card callback FIRST so ALB stays healthy while waiting for Feishu WS.
  // lark-cli exits if another remote bus is still online (ECS rollout race).
  let cardCallback = null;
  if (config.feishuCardCallback?.enabled) {
    cardCallback = startCardCallbackServer({
      port: config.feishuCardCallback.port,
      path: config.feishuCardCallback.path,
      bind: config.feishuCardCallback.bind || "127.0.0.1",
      verificationToken: config.feishuCardCallback.verificationToken,
      encryptKey: config.feishuCardCallback.encryptKey,
      onAction: handleCardAction,
      log: (line) => console.error(line),
    });
    console.error(
      `card_callback: http://${config.feishuCardCallback.bind || "127.0.0.1"}:${config.feishuCardCallback.port}${config.feishuCardCallback.path}` +
        "（飞书填公网同 path；ECS 例：https://ds-offline.kalowave.com/dolphin-bot/feishu/card）",
    );
  }

  failureWatcher = startFailureWatcher({
    getDs: () => getDsClient(config),
    config,
    sendText,
    log: (line) => console.error(line),
    cloudCodeAnalyze: (args) =>
      maybeAttachCloudCodeAnalysis({
        config,
        classification: args.classification,
        logText: args.logText,
        repoAnalysis: args.repoAnalysis,
        mode: args.mode || "alert",
        projectCode: args.projectCode || "",
      }),
    // Weak-evidence one-shot: local Agent + read-only ds-offline MCP auto-probes.
    runProbeAgent: async (prompt, { timeoutMs } = {}) => {
      const runtime = agentRuntimeForChat(config, null);
      return runCursor(prompt, {
        model: config.model,
        timeoutMs: timeoutMs || 120_000,
        ...runtime,
      });
    },
    onAlertSent: ({ chatId, userId, alert }) => {
      if (alert?.taskId != null && config.alertWatch?.statePath) {
        markTaskNotified(config.alertWatch.statePath, alert.taskId);
      }
    },
  });

  const boardPusher = startBoardPush({
    config,
    getDs: () => getDsClient(config, KNOWN_PROJECTS.tiktok.code),
    sendText,
    log: (line) => console.error(line),
  });

  const countryDeadlineWatcher = startCountryDeadlineWatcher({
    config: config.countryDeadlineWatch,
    getDs: () => getDsClient(config, KNOWN_PROJECTS.tiktok.code),
    delivery: createFeishuUrgentClient(),
    log: (line) => console.error(line),
  });

  const tieredBoardPusher = startTieredBoardPush({
    config,
    getDs: () => getDsClient(config, KNOWN_PROJECTS.tiered.code),
    sendText,
    log: (line) => console.error(line),
  });

  const stageTimesPusher = startStageTimesPush({
    config,
    getDs: () => getDsClient(config, KNOWN_PROJECTS.tiktok.code),
    sendText,
    log: (line) => console.error(line),
  });

  let dsIngress = null;
  if (config.dsAlertWebhook?.enabled) {
    dsIngress = startDsAlertIngress({
      port: config.dsAlertWebhook.port,
      path: config.dsAlertWebhook.path,
      bind: config.dsAlertWebhook.bind || "127.0.0.1",
      token: config.dsAlertWebhook.token,
      dedupePath: config.alertWatch.dedupePath,
      log: (line) => console.error(line),
      onAlert: async (evt) => {
        const ds = getDsClient(config);
        const alert = await materializeTaskAlert(ds, evt, {
          fetchLog: config.alertWatch.fetchLog !== false,
          sqlRepoPath: config.sqlRepoPath,
          dsReadonly: config.dsReadonly,
          dedupePath: config.alertWatch.dedupePath,
          hiveProbe: config.hiveProbe
            ? { ...config.hiveProbe, onAlert: config.hiveProbe.onAlert === true }
            : null,
          enablePrLookup: config.enablePrLookup !== false,
          cloudCodeAnalyze: (args) =>
            maybeAttachCloudCodeAnalysis({
              config,
              classification: args.classification,
              logText: args.logText,
              repoAnalysis: args.repoAnalysis,
              mode: args.mode || "alert",
              projectCode: args.projectCode || "",
            }),
          runProbeAgent: async (prompt, { timeoutMs } = {}) => {
            const runtime = agentRuntimeForChat(config, null);
            return runCursor(prompt, {
              model: config.model,
              timeoutMs: timeoutMs || 120_000,
              ...runtime,
            });
          },
        });
        if (alert?.silenced || alert?.category === "分支跳过" || alert?.category === "非数仓") {
          markTaskNotified(config.alertWatch.statePath, alert.taskId);
          return {
            skipped: true,
            reason:
              alert.reason === "logical_dedupe"
                ? "logical_dedupe"
                : alert.reason === "wave_dedupe"
                  ? "wave_dedupe"
                  : "designed_skip",
          };
        }
        if (!alert?.text && !alert?.card) return { skipped: true, reason: "no_card" };
        markTaskNotified(config.alertWatch.statePath, alert.taskId);
        const sendResult = await failureWatcher?.notifyAlert?.(alert);
        return { pushed: true, ...sendResult, taskId: alert.taskId };
      },
    });
    console.error(
      `ds_alert_webhook: http://${config.dsAlertWebhook.bind || "127.0.0.1"}:${config.dsAlertWebhook.port}${config.dsAlertWebhook.path}` +
        (config.dsAlertWebhook.preferPush
          ? ` (push primary; poll fallback ${config.alertWatch.effectiveIntervalSeconds}s)`
          : "") +
        (config.dsAlertWebhook.token ? "; token=set" : "; token=MISSING"),
    );
  } else {
    console.error(
      "ds_alert_webhook: off (poll-only). Set ds_alert_webhook.enabled=true for push-primary.",
    );
  }

  let eventChild = null;
  let shuttingDown = false;
  const stopWatcher = () => {
    shuttingDown = true;
    try {
      eventChild?.kill?.("SIGTERM");
    } catch {
      // ignore
    }
    try {
      failureWatcher?.stop?.();
    } catch {
      // ignore
    }
    try {
      boardPusher?.stop?.();
    } catch {
      // ignore
    }
    try {
      countryDeadlineWatcher?.stop?.();
    } catch {
      // ignore
    }
    try {
      tieredBoardPusher?.stop?.();
    } catch {
      // ignore
    }
    try {
      stageTimesPusher?.stop?.();
    } catch {
      // ignore
    }
    try {
      dsIngress?.stop?.();
    } catch {
      // ignore
    }
    try {
      cardCallback?.stop?.();
    } catch {
      // ignore
    }
  };
  process.on("SIGINT", stopWatcher);
  process.on("SIGTERM", stopWatcher);

  const HANDLE_DEADLINE_MS = 600_000; // adaptive DS scans can take a few minutes

  while (!shuttingDown) {
    console.error(
      `[event] acquiring Feishu long connection (lark-cli exits if online_instance_cnt>0)…`,
    );
    eventChild = await startEventConsumerUntilReady({
      log: (line) => console.error(line),
    });
    console.error(`Listening for ${EVENT_KEY}. Press Ctrl+C to stop.`);
    console.error(`[source] feishu-websocket: connected`);

    const lines = readline.createInterface({ input: eventChild.stdout });
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const message = parseMessage(JSON.parse(line));
        if (!message) continue;
        const started = Date.now();
        console.error(
          `[msg] ${message.chatId} ${(message.text || "").slice(0, 80).replace(/\n/g, " ")}`,
        );
        await Promise.race([
          handleMessage(config, message),
          new Promise((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    `处理超时（>${Math.round(HANDLE_DEADLINE_MS / 1000)}s），已跳过本条以免卡死`,
                  ),
                ),
              HANDLE_DEADLINE_MS,
            ),
          ),
        ]).catch(async (error) => {
          console.error(`[msg-error] ${error.message} (+${Date.now() - started}ms)`);
          if (/超时/.test(error.message)) return;
          try {
            await reply(
              message.messageId,
              `Error: ${error.message}\n可重发，或改用 /failed /diagnose /slow（勿长聊拖死）。`,
            );
          } catch (replyErr) {
            console.error(`[reply-error] ${replyErr.message}`);
          }
        });
      } catch (error) {
        console.error(`Error while handling event: ${error.message}`);
      }
    }

    if (shuttingDown) break;
    console.error("[event] consumer ended; reconnecting after short backoff…");
    await sleep(3000);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
