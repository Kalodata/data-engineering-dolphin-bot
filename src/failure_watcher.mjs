import fs from "node:fs";
import path from "node:path";

import {
  classifyFailure,
  extractLogHighlights,
  buildProcessInstanceUiUrl,
  buildActionPlaybook,
} from "./ds32_client.mjs";
import { applyPlaybookToClassification } from "./alert_playbook.mjs";
import {
  alertLogicalDedupeKey,
  claimAlert,
  claimAlertWithLogical,
  claimHttpFailureWave,
  normalizeAlertNodeName,
} from "./alert_dedupe.mjs";
import { enrichFailureContext } from "./deep_enrich.mjs";
import { analyzeSqlAgainstFailure } from "./sql_repo_analysis.mjs";
import { buildAlertCardFromReportFields } from "./feishu_cards.mjs";
import { needsAutoProbe, autoProbeAlert } from "./alert_auto_probe.mjs";
import { investigateAlert } from "./alert_investigation.mjs";

/** Auction-live failures go to this dedicated chat instead of the general notify list. */
export const AUCTION_LIVE_ALERT_CHAT_ID = "oc_0608a5f17e3677f24e6f3409503c03b1";

/**
 * 竞拍直播专用链路。不要用 auction 关键词分流：叶子任务都在通用
 * TASK_SCRIPT_UNIT 里，可靠锚点是 DS 实例 varPool 里的 task_script。
 * 共享上游（如 scraper_live_collection）不在这里分流。
 */
export const AUCTION_LIVE_TASK_SCRIPTS = new Set([
  // DS task_script is usually the sub-process node name (without layer dir).
  "dwd_scraper_live_auction",
  "dwm_live_auction",
  "dws_live_auction",
  "ads_live_auction",
  // Repo-path forms appear in parsed sqlFile fallback and some export nodes.
  "dwd/dwd_scraper_live_auction",
  "dwm/dwm_live_auction",
  "dws/dws_live_auction",
  "ads/ads_live_auction",
  "output/clickhouse/app_live_auction",
]);

function parseJsonMaybe(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function normalizeTaskScriptPath(value) {
  return String(value || "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/^sql\//i, "")
    .replace(/\.sql$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function extractTaskScript(task) {
  for (const rawPool of [task?.varPool, task?.dependency?.varPool]) {
    const pool = parseJsonMaybe(rawPool);
    if (!Array.isArray(pool)) continue;
    const hit = pool.find((item) => String(item?.prop || "") === "task_script");
    if (hit?.value) return String(hit.value);
  }
  return "";
}

/** Exact hard routing only; task/workflow names are deliberately ignored. */
export function isAuctionLiveChainAlert({ task = null, sqlFile = "" } = {}) {
  const candidates = [extractTaskScript(task), sqlFile]
    .map(normalizeTaskScriptPath)
    .filter(Boolean);
  return candidates.some((script) => AUCTION_LIVE_TASK_SCRIPTS.has(script));
}

/** Noise tasks that fire often but are not real workflow alerts. */
const NOISE_NAME_RE = /^(ROUTER|CHECK VALID)$/i;
const NOISE_TYPE_RE = /^(CONDITIONS|SWITCH|DEPENDENT)$/i;
/** Parent wrappers: logs are empty / “子流程在跑”, root cause is always a leaf child. */
const WRAPPER_TYPE_RE = /^(SUB_PROCESS)$/i;

/**
 * Real execution failures worth notifying (JDBC/SQL/QUALITY leaf), not router/parent noise.
 */
export function isMeaningfulFailure(task) {
  if (!task || String(task.state || "").toUpperCase() !== "FAILURE") return false;
  const name = String(task.name || "").trim();
  const type = String(task.taskType || "").toUpperCase();
  if (NOISE_NAME_RE.test(name)) return false;
  if (NOISE_TYPE_RE.test(type)) return false;
  if (WRAPPER_TYPE_RE.test(type)) return false;
  if (/CHECK\s*VALID|ROUTER/i.test(name)) return false;
  // Prefer known work types / names; still allow other non-noise leaves.
  if (
    /^(SQL|SPARK|FLINK|DATAX|HTTP|SEATUNNEL|MR|HIVE|SQOOP)$/i.test(type) ||
    /JDBC|SQL|\.sql|QUALITY/i.test(name) ||
    /^(SHELL|PYTHON)$/i.test(type)
  ) {
    return true;
  }
  return Boolean(name);
}

export function parseEndTimeMs(task) {
  const raw = task?.endTime || task?.startTime;
  if (!raw) return null;
  const ms = Date.parse(String(raw).replace(" ", "T"));
  return Number.isFinite(ms) ? ms : null;
}

export function withinLookback(task, lookbackMinutes, now = Date.now()) {
  if (!lookbackMinutes || lookbackMinutes <= 0) return true;
  const ms = parseEndTimeMs(task);
  if (ms == null) return true;
  return now - ms <= lookbackMinutes * 60_000;
}

export function loadNotifyState(statePath) {
  try {
    if (!fs.existsSync(statePath)) {
      return { seeded: false, notified: {} };
    }
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return {
      seeded: Boolean(raw.seeded),
      notified: raw.notified && typeof raw.notified === "object" ? raw.notified : {},
    };
  } catch {
    return { seeded: false, notified: {} };
  }
}

export function saveNotifyState(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const slim = { seeded: state.seeded, notified: {} };
  const entries = Object.entries(state.notified || {}).sort((a, b) => b[1] - a[1]);
  for (const [id, ts] of entries.slice(0, 2000)) {
    slim.notified[id] = ts;
  }
  fs.writeFileSync(statePath, JSON.stringify(slim, null, 2));
}

/** Mark task notified so poll fallback will not re-push. */
export function markTaskNotified(statePath, taskId, now = Date.now()) {
  if (!statePath || taskId == null) return;
  const state = loadNotifyState(statePath);
  state.notified[String(taskId)] = now;
  if (!state.seeded) state.seeded = true;
  saveNotifyState(statePath, state);
}

/** Normalize agent disposition for user-facing cards (no 【不要】; legacy titles → 事实/处置). */
export function stripDontSections(text) {
  return String(text || "")
    .replace(/\n*【不要】[\s\S]*?(?=\n【|$)/g, "")
    .replace(/【证据】/g, "【事实】")
    .replace(/【立刻做】/g, "【处置】")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function formatAlertReport({
  task,
  inst,
  classification,
  highlight,
  projectCode,
  apiUrl,
  repoAnalysis,
  narrative = "",
}) {
  const lines = [];
  lines.push("【工作流告警】");
  const instId = inst?.id ?? task.processInstanceId;
  const uiUrl = buildProcessInstanceUiUrl({
    apiUrl,
    projectCode,
    processInstanceId: instId,
    processDefinitionCode: inst?.processDefinitionCode,
  });
  if (uiUrl) lines.push(`位置：${uiUrl}`);
  lines.push(
    `任务：#${task.id} ${shortName(task.name) || "?"}${task.duration ? `（${task.duration}）` : ""}`,
  );
  const scriptLabel =
    repoAnalysis?.relativePath || classification?.sqlFile || null;
  if (scriptLabel) lines.push(`脚本：${scriptLabel}`);
  const when = task.endTime || task.startTime;
  if (when) lines.push(`时间：${when}`);

  const story =
    String(narrative || "").trim() ||
    (highlight?.purged ? String(highlight.summary || "").trim() : "") ||
    (classification?.evidence?.[0] ? String(classification.evidence[0]).trim() : "");
  if (story) lines.push("", story);

  return lines.join("\n");
}

/** Interactive Feishu card for the same alert (Nova-style). */
export function formatAlertCard(fields = {}) {
  return buildAlertCardFromReportFields(fields);
}

/** Card body is the model write-up. Failure here must not drop the alert. */
async function attachInvestigation(fields, options = {}, logText = "") {
  let investigated;
  try {
    investigated = await investigateAlert({
      runAgent: options.runProbeAgent,
      timeoutMs: options.probeTimeoutMs || 90_000,
      task: fields.task,
      inst: fields.inst,
      logText,
      highlight: fields.highlight,
      sqlFile: fields.repoAnalysis?.relativePath || fields.classification?.sqlFile || "",
      varsMap: fields.classification?.varsMap,
      hiveLines: [
        ...(fields.classification?.probeLines || []),
        ...alertFacingRepoLines(fields.repoAnalysis),
      ],
      waveNote: fields.classification?.waveNote || "",
    });
  } catch {
    investigated = { text: "AI 探查未完成，告警已发出。点「看日志」或「诊断」。", source: "fallback" };
  }
  return { ...fields, narrative: investigated.text, narrativeSource: investigated.source };
}

function shortName(name) {
  const s = String(name || "").trim();
  if (!s) return "";
  return s.length > 48 ? `${s.slice(0, 47)}…` : s;
}

function clipAlert(s, maxLen = 100) {
  const t = String(s || "").trim();
  if (!t) return "";
  return t.length > maxLen ? `${t.slice(0, maxLen - 1)}…` : t;
}

/** Alert-facing only: partition probe / PR — never Cloud script dumps. */
export function alertFacingRepoLines(repoAnalysis) {
  return (repoAnalysis?.lines || [])
    .map((l) => String(l || "").trim())
    .filter(Boolean)
    .filter((l) => !/^Cloud[：:]/i.test(l) && !/^定责[：:]/i.test(l))
    .filter((l) => /验分区|已查|行数|相关 PR|^PR[：:]/i.test(l))
    .slice(0, 3);
}

/**
 * FAILURE 列表常被 ROUTER / CHECK VALID 淹没，需多翻几页才摸到 JDBC/SQL。
 */
export async function listMeaningfulFailures(ds, options = {}) {
  const {
    pageSize = 50,
    maxPages = 8,
    lookbackMinutes = 180,
    now = Date.now(),
    stopWhen = null,
  } = options;

  const rows = [];
  const candidates = [];
  for (let pageNo = 1; pageNo <= maxPages; pageNo++) {
    const page = await ds.listTaskInstances({
      stateType: "FAILURE",
      pageNo,
      pageSize,
    });
    const batch = page?.totalList || [];
    if (!batch.length) break;
    rows.push(...batch);
    for (const t of batch) {
      if (isMeaningfulFailure(t) && withinLookback(t, lookbackMinutes, now)) {
        candidates.push(t);
      }
    }
    if (typeof stopWhen === "function" && stopWhen({ rows, candidates, pageNo })) break;
    if (batch.length < pageSize) break;
  }
  return { rows, candidates };
}

/**
 * Decide whether a FAILURE should notify, wait for DS auto-retry, or be skipped as self-healed.
 *
 * - skip: workflow already SUCCESS, or same task later SUCCESS (retry healed) → never push
 * - hold: retries remain and failure is still young → wait next poll, do not mark notified
 * - notify: settled failure that still needs attention
 */
/**
 * Quality failures rarely self-heal via DS retry; connection/engine jitter often does.
 * Name-based before log fetch; optional category override after classify.
 */
export function resolveHealHoldMinutes({
  task,
  category = "",
  defaultMinutes = 15,
  qualityMinutes = 0,
  transientMinutes = 5,
} = {}) {
  const name = String(task?.name || "");
  const cat = String(category || "");
  if (/QUALITY|数据质量|\bDQ\b/i.test(name) || cat === "数据质量") {
    return Math.max(0, Number(qualityMinutes));
  }
  if (
    cat === "连接/会话" ||
    cat === "引擎/集群" ||
    /TTransport|连接|会话/i.test(name)
  ) {
    return Math.min(Number(defaultMinutes) || 15, Number(transientMinutes) || 5);
  }
  return Number(defaultMinutes) || 15;
}

export function evaluateSelfHeal({
  task,
  inst,
  siblings = [],
  now = Date.now(),
  holdMinutes = 15,
  category = "",
} = {}) {
  const instState = String(inst?.state || "").toUpperCase();
  if (instState === "SUCCESS") {
    return { action: "skip", reason: "workflow_success" };
  }

  const effectiveHold = resolveHealHoldMinutes({
    task,
    category,
    defaultMinutes: holdMinutes,
  });

  const name = String(task?.name || "");
  const failEnd = parseEndTimeMs(task) ?? 0;
  const sameName = (siblings || []).filter((t) => String(t?.name || "") === name);
  const healed = sameName.find((t) => {
    if (String(t.id) === String(task.id)) return false;
    if (String(t.state || "").toUpperCase() !== "SUCCESS") return false;
    const end = parseEndTimeMs(t) ?? 0;
    return (
      end >= failEnd || Number(t.retryTimes || 0) > Number(task.retryTimes || 0) || Number(t.id) > Number(task.id)
    );
  });
  if (healed) {
    return { action: "skip", reason: "retry_success", healedTaskId: healed.id };
  }

  const retryRunning = sameName.find((t) => {
    if (String(t.id) === String(task.id)) return false;
    return /RUNNING|SUBMITTED_SUCCESS|ACCEPT|DELAY_EXECUTION/i.test(String(t.state || ""));
  });
  if (retryRunning) {
    return {
      action: "hold",
      reason: "retry_running",
      runningTaskId: retryRunning.id,
    };
  }

  const maxRetry = Number(task?.maxRetryTimes || 0);
  const retryTimes = Number(task?.retryTimes || 0);
  const ageMin = (now - (parseEndTimeMs(task) ?? now)) / 60_000;
  const terminalBad = ["FAILURE", "STOP", "KILL"].includes(instState);
  const stillOpen = !terminalBad && instState !== "SUCCESS";

  if (
    effectiveHold > 0 &&
    maxRetry > 0 &&
    retryTimes < maxRetry &&
    ageMin < effectiveHold &&
    stillOpen
  ) {
    return {
      action: "hold",
      reason: "awaiting_retry",
      ageMin: Math.round(ageMin * 10) / 10,
      retryTimes,
      maxRetry,
      holdMinutes: effectiveHold,
    };
  }

  return { action: "notify", reason: "not_healed", holdMinutes: effectiveHold };
}

function waveDataDate(classification) {
  const vars = classification?.varsMap || {};
  const fromVars = vars.data_date || vars.dataDate || vars.partition_day || "";
  if (fromVars) return String(fromVars).slice(0, 10);
  const param = (classification?.http?.params || []).find((p) =>
    /^dataDate=/i.test(String(p)),
  );
  return param ? String(param).split("=")[1].slice(0, 10) : "";
}

/** Other country runs of the same node that failed in the same burst. */
function httpWavePeers(task, pool, windowMinutes = 15) {
  const name = normalizeAlertNodeName(task?.name);
  const t0 = parseEndTimeMs(task);
  if (!name) return [];
  const win = windowMinutes * 60_000;
  return (pool || []).filter((peer) => {
    if (String(peer?.id) === String(task?.id)) return false;
    if (normalizeAlertNodeName(peer?.name) !== name) return false;
    const t1 = parseEndTimeMs(peer);
    if (t0 == null || t1 == null) return true;
    return Math.abs(t1 - t0) <= win;
  });
}

export function isMutedAlertCategory(category) {
  return category === "分支跳过" || category === "非数仓";
}

/** Count meaningful failures near this task end time (same incident window). */
export function countNearbyFailures(task, pool = [], windowMinutes = 30) {
  const t0 = parseEndTimeMs(task);
  if (t0 == null) return 1;
  const win = windowMinutes * 60_000;
  let n = 0;
  for (const t of pool) {
    if (!isMeaningfulFailure(t)) continue;
    const t1 = parseEndTimeMs(t);
    if (t1 == null) continue;
    if (Math.abs(t1 - t0) <= win) n += 1;
  }
  return Math.max(n, 1);
}

/**
 * One poll tick: discover new meaningful failures and build reports.
 * First successful poll only seeds state (no spam of historical failures).
 * Self-healed (DS auto-retry SUCCESS) failures are recorded but not pushed.
 */
export async function collectNewFailureAlerts(ds, options = {}) {
  const {
    pageSize = 50,
    maxPages = 8,
    lookbackMinutes = 180,
    maxPerTick = 5,
    statePath,
    fetchLog = true,
    now = Date.now(),
    sqlRepoPath = null,
    healHoldMinutes = 15,
    dedupePath = null,
  } = options;

  const state = loadNotifyState(statePath);
  const unifiedDedupePath =
    dedupePath ||
    path.join(path.dirname(statePath || "."), "alert-dedupe.json");
  const { rows, candidates } = await listMeaningfulFailures(ds, {
    pageSize,
    maxPages,
    lookbackMinutes,
    now,
    // Seed / poll: once we have enough lookback hits, stop early to save API.
    stopWhen: ({ candidates: c }) => c.length >= Math.max(maxPerTick * 3, 15),
  });

  if (!state.seeded) {
    for (const t of candidates) {
      state.notified[String(t.id)] = now;
    }
    // Also mark other visible failures so they don't notify after lookback widens.
    for (const t of rows.filter(isMeaningfulFailure)) {
      state.notified[String(t.id)] = now;
    }
    state.seeded = true;
    saveNotifyState(statePath, state);
    return {
      seeded: true,
      alerts: [],
      scanned: rows.length,
      candidates: candidates.length,
      skippedHealed: 0,
      held: 0,
    };
  }

  const fresh = candidates.filter((t) => !state.notified[String(t.id)]);
  const alerts = [];
  let skippedHealed = 0;
  let skippedDesigned = 0;
  let held = 0;
  let dirty = false;

  for (const task of fresh) {
    if (alerts.length >= maxPerTick) break;

    let inst = null;
    try {
      if (task.processInstanceId) {
        inst = await ds.getProcessInstance(task.processInstanceId);
      }
    } catch {
      inst = { id: task.processInstanceId, name: "", state: "?" };
    }

    let siblings = [];
    try {
      if (task.processInstanceId) {
        const page = await ds.listTaskInstances({
          processInstanceId: task.processInstanceId,
          pageSize: 200,
        });
        siblings = page?.totalList || [];
      }
    } catch {
      siblings = [];
    }

    const decision = evaluateSelfHeal({
      task,
      inst,
      siblings,
      now,
      holdMinutes: healHoldMinutes,
    });

    if (decision.action === "hold") {
      held += 1;
      continue;
    }
    if (decision.action === "skip") {
      state.notified[String(task.id)] = now;
      skippedHealed += 1;
      dirty = true;
      continue;
    }

    const claim = claimAlertWithLogical(
      unifiedDedupePath,
      {
        taskId: task.id,
        processInstanceId: task.processInstanceId,
        taskName: task.name,
        state: "FAILURE",
      },
      { now },
    );
    if (!claim.claimed) {
      state.notified[String(task.id)] = now;
      dirty = true;
      if (claim.reason === "logical_duplicate") {
        console.error(
          `[alert-watch] logical-dedupe skip task#${task.id} name=${task.name || "?"} wf#${task.processInstanceId}`,
        );
      }
      continue;
    }

    let logText = "";
    let highlight = { purged: false, lines: [], summary: "" };
    if (fetchLog) {
      try {
        logText = await ds.getTaskLogChunks(task.id);
        highlight = extractLogHighlights(logText, { maxLines: 12 });
      } catch (error) {
        highlight = {
          purged: true,
          lines: [],
          summary: `拉日志失败：${error.message}`,
        };
      }
    }

    let classification = classifyFailure({
      task,
      logText,
      purged: highlight.purged,
    });
    // Designed country/scope gate: FAILURE is routing, not a real outage — silence.
    if (isMutedAlertCategory(classification.category)) {
      state.notified[String(task.id)] = now;
      skippedDesigned += 1;
      dirty = true;
      console.error(
        `[alert-watch] muted ${classification.category} task#${task.id} name=${task.name || "?"} wf#${task.processInstanceId}`,
      );
      continue;
    }

    const wave = claimHttpFailureWave(
      unifiedDedupePath,
      {
        taskName: task.name,
        http: classification.http,
        dataDate: waveDataDate(classification),
      },
      { now },
    );
    if (wave.apply && !wave.claimed) {
      state.notified[String(task.id)] = now;
      dirty = true;
      console.error(
        `[alert-watch] wave-dedupe skip task#${task.id} name=${task.name || "?"} wf#${task.processInstanceId}`,
      );
      continue;
    }
    if (wave.apply && wave.claimed) {
      const peers = httpWavePeers(task, fresh);
      for (const peer of peers) {
        claimAlertWithLogical(
          unifiedDedupePath,
          {
            taskId: peer.id,
            processInstanceId: peer.processInstanceId,
            taskName: peer.name,
            state: "FAILURE",
          },
          { now },
        );
        state.notified[String(peer.id)] = now;
      }
      if (peers.length) {
        classification.waveNote = [
          `本任务 实例#${task.processInstanceId} 任务#${task.id}`,
          ...peers
            .slice(0, 12)
            .map((p) => `实例#${p.processInstanceId || "?"} 任务#${p.id}`),
        ].join("、");
        dirty = true;
      }
    }

    let agentText = null;
    // Weak evidence → Bot/Agent auto-probe for one-shot disposition (never "go look yourself").
    if (needsAutoProbe(classification, logText)) {
      try {
        const probe = await autoProbeAlert(ds, {
          task,
          inst,
          siblings,
          logText,
          purged: highlight.purged,
          dsReadonly: Boolean(options.dsReadonly),
          timeoutMs: options.probeTimeoutMs || 120_000,
        });
        classification = probe.classification;
        highlight = probe.highlight || highlight;
        logText = probe.logText || logText;
        agentText = probe.agentText;
        if (probe.notes?.length) {
          console.error(
            `[alert-watch] auto-probe task#${task.id}: ${probe.notes.join("; ")}`,
          );
        }
      } catch (error) {
        console.error(`[alert-watch] auto-probe failed task#${task.id}: ${error.message}`);
      }
    }

    // Branch-skip may appear only after deepen — silence then.
    if (isMutedAlertCategory(classification.category)) {
      state.notified[String(task.id)] = now;
      skippedDesigned += 1;
      dirty = true;
      continue;
    }

    const nearbyFailureCount = countNearbyFailures(task, candidates, 30);
    const retryRunning = (siblings || []).some(
      (t) =>
        String(t.id) !== String(task.id) &&
        String(t.name || "") === String(task.name || "") &&
        /RUNNING|SUBMITTED_SUCCESS|ACCEPT|DELAY_EXECUTION/i.test(String(t.state || "")),
    );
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
        http: classification.http,
      },
      task,
      nearbyFailureCount,
      retryRunning,
      workflowState: inst?.state,
      processInstanceId: task.processInstanceId,
      dsReadonly: Boolean(options.dsReadonly),
    });
    // Keep upstream/agent classification if already one-shot; only fill gaps from playbook.
    if (classification.category !== "上游失败") {
      // Always merge playbook; quality [已查] comes from qualityProbe on signal
      if (!classification.probeSource || classification.probeSource === "quality_boundary") {
        applyPlaybookToClassification(classification, playbook);
      } else if (playbook.severity && !classification.severity) {
        classification.severity = playbook.severity;
      }
    }
    if (agentText) agentText = stripDontSections(agentText);

    let repoAnalysis = null;
    const wantEnrich =
      (sqlRepoPath && classification.sqlFile) ||
      (classification.category === "数据质量" && classification.quality?.table);
    if (wantEnrich) {
      try {
        repoAnalysis = await enrichFailureContext({
          repoRoot: sqlRepoPath || "",
          sqlFile: classification.sqlFile || null,
          logText,
          category: classification.category,
          varsMap: classification.varsMap || {},
          hiveProbe: options.hiveProbe || null,
          enablePrLookup: options.enablePrLookup !== false,
          quality: classification.quality || null,
        });
      } catch {
        if (sqlRepoPath && classification.sqlFile) {
          try {
            repoAnalysis = analyzeSqlAgainstFailure({
              repoRoot: sqlRepoPath,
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
    }
    // Merge Hive 验数 into probeLines for classic card 验数 section
    if (repoAnalysis?.qualityHive?.lines?.length) {
      classification.probeLines = [
        ...(classification.probeLines || []),
        ...repoAnalysis.qualityHive.lines,
      ].slice(0, 4);
    }
    if (typeof options.cloudCodeAnalyze === "function" && classification.sqlFile) {
      try {
        repoAnalysis = await options.cloudCodeAnalyze({
          classification,
          logText,
          repoAnalysis,
          mode: "alert",
          projectCode: ds.projectCode,
        });
      } catch (error) {
        console.error(`[alert] cloud code analyze failed: ${error.message}`);
      }
    }
    const reportFields = await attachInvestigation(
      {
        task,
        inst,
        classification,
        highlight,
        projectCode: ds.projectCode,
        apiUrl: ds.apiUrl,
        repoAnalysis,
        dsReadonly: Boolean(options.dsReadonly),
      },
      options,
      logText,
    );
    const text = formatAlertReport(reportFields);
    const card = formatAlertCard(reportFields);
    alerts.push({
      taskId: task.id,
      processInstanceId: task.processInstanceId,
      text,
      card,
      category: classification.category,
      probed: reportFields.narrativeSource === "ai" || Boolean(agentText),
      auctionLive: isAuctionLiveChainAlert({
        task,
        sqlFile: repoAnalysis?.relativePath || classification.sqlFile || "",
      }),
    });
    state.notified[String(task.id)] = now;
    dirty = true;
  }

  if (dirty) saveNotifyState(statePath, state);
  return {
    seeded: false,
    alerts,
    scanned: rows.length,
    candidates: candidates.length,
    pending: Math.max(
      0,
      fresh.length - alerts.length - skippedHealed - skippedDesigned - held,
    ),
    skippedHealed,
    skippedDesigned,
    held,
  };
}

/**
 * Build one alert card for a pushed task (DS webhook). Caller owns notify + dedupe claim.
 */
export async function materializeTaskAlert(ds, event = {}, options = {}) {
  const taskId = Number(event.taskId);
  const processInstanceId = event.processInstanceId
    ? Number(event.processInstanceId)
    : null;
  if (!Number.isFinite(taskId)) return null;

  let inst = null;
  let task = null;
  let siblings = [];
  try {
    if (processInstanceId) {
      inst = await ds.getProcessInstance(processInstanceId);
      const page = await ds.listTaskInstances({
        processInstanceId,
        pageSize: 200,
      });
      siblings = page?.totalList || [];
      task = siblings.find((t) => Number(t.id) === taskId) || null;
    }
  } catch {
    // continue with sparse task
  }
  if (!task) {
    task = {
      id: taskId,
      processInstanceId,
      name: event.name || "?",
      state: "FAILURE",
      endTime: event.endTime || null,
    };
  }

  // Webhook may claim with empty name → only task key. Resolve node name from DS,
  // then claim logical wf+node key so retries with a new taskId do not re-alert.
  const dedupePath = options.dedupePath || null;
  const resolvedPid = processInstanceId || task.processInstanceId || null;
  const resolvedName = String(task.name || event.name || "").trim();
  if (dedupePath && resolvedPid && resolvedName && resolvedName !== "?") {
    const logicalKey = alertLogicalDedupeKey({
      processInstanceId: resolvedPid,
      taskName: resolvedName,
      state: "FAILURE",
    });
    const priorKeys = new Set(
      Array.isArray(event.dedupeKeys) ? event.dedupeKeys.filter(Boolean) : [],
    );
    if (logicalKey && !priorKeys.has(logicalKey)) {
      const logic = claimAlert(dedupePath, logicalKey, {
        ttlMs: 24 * 3600_000,
      });
      if (!logic.claimed) {
        return {
          taskId,
          processInstanceId: resolvedPid,
          category: "逻辑去重",
          silenced: true,
          reason: "logical_dedupe",
          text: null,
          card: null,
        };
      }
    }
  }

  let logText = "";
  let highlight = { purged: false, lines: [], summary: "" };
  if (options.fetchLog !== false) {
    try {
      logText = await ds.getTaskLogChunks(taskId);
      highlight = extractLogHighlights(logText, { maxLines: 12 });
    } catch (error) {
      highlight = {
        purged: true,
        lines: [],
        summary: `拉日志失败：${error.message}`,
      };
    }
  }

  let classification = classifyFailure({
    task,
    logText,
    purged: highlight.purged,
  });
  if (isMutedAlertCategory(classification.category)) {
    return {
      taskId,
      processInstanceId: processInstanceId || task.processInstanceId,
      category: classification.category,
      silenced: true,
      text: null,
      card: null,
    };
  }

  if (options.dedupePath) {
    const wave = claimHttpFailureWave(options.dedupePath, {
      taskName: task.name,
      http: classification.http,
      dataDate: waveDataDate(classification),
    });
    if (wave.apply && !wave.claimed) {
      return {
        taskId,
        processInstanceId: processInstanceId || task.processInstanceId,
        silenced: true,
        reason: "wave_dedupe",
        text: null,
        card: null,
      };
    }
  }

  let agentText = null;
  if (needsAutoProbe(classification, logText)) {
    try {
      const probe = await autoProbeAlert(ds, {
        task,
        inst,
        siblings,
        logText,
        purged: highlight.purged,
        dsReadonly: Boolean(options.dsReadonly),
        timeoutMs: options.probeTimeoutMs || 120_000,
      });
      classification = probe.classification;
      highlight = probe.highlight || highlight;
      logText = probe.logText || logText;
      agentText = probe.agentText;
    } catch {
      // keep initial classification
    }
  }
  if (isMutedAlertCategory(classification.category)) {
    return {
      taskId,
      processInstanceId: processInstanceId || task.processInstanceId,
      category: classification.category,
      silenced: true,
      text: null,
      card: null,
    };
  }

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
    nearbyFailureCount: 1,
    workflowState: inst?.state,
    processInstanceId: processInstanceId || task.processInstanceId,
    dsReadonly: Boolean(options.dsReadonly),
  });
  if (!agentText && classification.category !== "上游失败") {
    applyPlaybookToClassification(classification, playbook);
  }

  let repoAnalysis = null;
  const wantEnrich =
    (options.sqlRepoPath && classification.sqlFile) ||
    (classification.category === "数据质量" && classification.quality?.table);
  if (wantEnrich) {
    try {
      repoAnalysis = await enrichFailureContext({
        repoRoot: options.sqlRepoPath || "",
        sqlFile: classification.sqlFile || null,
        logText,
        category: classification.category,
        varsMap: classification.varsMap || {},
        hiveProbe: options.hiveProbe || null,
        enablePrLookup: options.enablePrLookup !== false,
        quality: classification.quality || null,
      });
    } catch {
      repoAnalysis = null;
    }
  }
  if (repoAnalysis?.qualityHive?.lines?.length) {
    classification.probeLines = [
      ...(classification.probeLines || []),
      ...repoAnalysis.qualityHive.lines,
    ].slice(0, 4);
  }
  if (typeof options.cloudCodeAnalyze === "function" && classification.sqlFile) {
    try {
      repoAnalysis = await options.cloudCodeAnalyze({
        classification,
        logText,
        repoAnalysis,
        mode: "alert",
        projectCode: ds.projectCode,
      });
    } catch {
      // keep local-only
    }
  }

  const reportFields = await attachInvestigation(
    {
      task,
      inst,
      classification,
      highlight,
      projectCode: ds.projectCode,
      apiUrl: ds.apiUrl,
      repoAnalysis,
      dsReadonly: Boolean(options.dsReadonly),
    },
    options,
    logText,
  );
  const text = formatAlertReport(reportFields);
  const card = formatAlertCard(reportFields);
  return {
    taskId,
    processInstanceId: processInstanceId || task.processInstanceId,
    text,
    card,
    category: classification.category,
    probed: reportFields.narrativeSource === "ai" || Boolean(agentText),
    auctionLive: isAuctionLiveChainAlert({
      task,
      sqlFile: repoAnalysis?.relativePath || classification.sqlFile || "",
    }),
  };
}

async function deliverAlert(sendText, { chatId, userId, alert }) {
  if (alert?.card && typeof sendText === "function") {
    // Prefer interactive card when sendText supports { card } (main.mjs sendAlert).
    try {
      await sendText({ chatId, userId, text: alert.text, card: alert.card });
      return;
    } catch {
      // fall through to text
    }
  }
  await sendText({ chatId, userId, text: alert.text });
}

/**
 * Auction-live alerts go only to the dedicated chat. Keep the original users as
 * fallback recipients so a group-send failure does not silently drop the alert.
 */
export function routeAlertRecipients(
  alert,
  recipients,
  { auctionLiveChatId = AUCTION_LIVE_ALERT_CHAT_ID } = {},
) {
  const users =
    recipients?.users instanceof Set ? recipients.users : new Set(recipients?.users || []);
  const chats =
    recipients?.chats instanceof Set ? recipients.chats : new Set(recipients?.chats || []);
  if (!alert?.auctionLive) return { users, chats, fallbackUsers: new Set() };
  const chatId = String(auctionLiveChatId || AUCTION_LIVE_ALERT_CHAT_ID).trim();
  return {
    users: new Set(),
    chats: new Set(chatId ? [chatId] : []),
    fallbackUsers: new Set(users),
  };
}

export function startFailureWatcher({
  getDs,
  config,
  sendText,
  log = console.error,
  onAlertSent = null,
  cloudCodeAnalyze = null,
  runProbeAgent = null,
}) {
  const watch = config.alertWatch;
  if (!watch?.enabled) {
    log("[alert-watch] disabled");
    return { stop: () => {}, registerRecipient: () => {} };
  }

  const intervalMs =
    Math.max(30, Number(watch.effectiveIntervalSeconds ?? watch.intervalSeconds ?? 90)) *
    1000;
  let stopped = false;
  let running = false;

  const recipientsPath = path.join(path.dirname(watch.statePath), "alert-watch-recipients.json");

  function loadRecipients() {
    const users = new Set(watch.notifyUserIds || []);
    const chats = new Set(watch.notifyChatIds || []);
    try {
      if (fs.existsSync(recipientsPath)) {
        const raw = JSON.parse(fs.readFileSync(recipientsPath, "utf8"));
        for (const id of raw.userIds || []) if (id) users.add(id);
        for (const id of raw.chatIds || []) if (id) chats.add(id);
      }
    } catch {
      // ignore
    }
    return { users, chats };
  }

  function saveRecipients(users, chats) {
    fs.mkdirSync(path.dirname(recipientsPath), { recursive: true });
    fs.writeFileSync(
      recipientsPath,
      JSON.stringify(
        { userIds: [...users], chatIds: [...chats], updatedAt: new Date().toISOString() },
        null,
        2,
      ),
    );
  }

  function registerRecipient({ userId, chatId, chatType } = {}) {
    if (watch.autoRegister === false) return false;
    if (chatType && chatType !== "p2p") return false;
    const { users, chats } = loadRecipients();
    let changed = false;
    if (userId && !users.has(userId)) {
      users.add(userId);
      changed = true;
    }
    if (chatId && !chats.has(chatId)) {
      chats.add(chatId);
      changed = true;
    }
    if (changed) {
      saveRecipients(users, chats);
      log(`[alert-watch] registered recipient chat=${chatId || "-"} user=${userId || "-"}`);
    }
    return changed;
  }

  async function fanoutAlert(alert) {
    const routed = routeAlertRecipients(alert, loadRecipients(), {
      auctionLiveChatId: watch.auctionLiveChatId,
    });
    let sent = 0;

    const sendToUser = async (userId, fallback = false) => {
      try {
        await deliverAlert(sendText, { userId, alert });
        onAlertSent?.({ chatId: null, userId, alert });
        log(
          `[alert-watch] notified user ${userId}${fallback ? " (auction fallback)" : ""} task#${alert.taskId} wf#${alert.processInstanceId}`,
        );
        sent += 1;
      } catch (error) {
        log(`[alert-watch] send failed to user ${userId}: ${error.message}`);
      }
    };

    for (const chatId of routed.chats) {
      try {
        await deliverAlert(sendText, { chatId, alert });
        onAlertSent?.({ chatId, userId: null, alert });
        log(
          `[alert-watch] notified chat ${chatId} task#${alert.taskId} wf#${alert.processInstanceId}`,
        );
        sent += 1;
      } catch (error) {
        log(`[alert-watch] send failed to chat ${chatId}: ${error.message}`);
      }
    }

    if (alert?.auctionLive) {
      if (sent === 0) {
        for (const userId of routed.fallbackUsers) {
          await sendToUser(userId, true);
        }
      }
      return sent;
    }

    // Preserve existing semantics: user-id fanout only when there are no chat recipients.
    if (!routed.chats.size) {
      for (const userId of routed.users) {
        await sendToUser(userId);
      }
    }
    return sent;
  }

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const { users, chats } = loadRecipients();
      if (!users.size && !chats.size && !watch.auctionLiveChatId) {
        log("[alert-watch] no recipients yet — 私聊 bot 发任意消息以登记接收人");
        return;
      }
      const ds = getDs();
      const result = await collectNewFailureAlerts(ds, {
        pageSize: watch.pageSize || 50,
        maxPages: watch.maxPages || 8,
        lookbackMinutes: watch.lookbackMinutes ?? 180,
        maxPerTick: watch.maxPerTick || 5,
        statePath: watch.statePath,
        fetchLog: watch.fetchLog !== false,
        sqlRepoPath: config.sqlRepoPath || null,
        healHoldMinutes: watch.healHoldMinutes ?? 15,
        dedupePath: watch.dedupePath,
        dsReadonly: config.dsReadonly !== false,
        hiveProbe: config.hiveProbe
          ? { ...config.hiveProbe, onAlert: config.hiveProbe.onAlert === true }
          : null,
        enablePrLookup: config.enablePrLookup !== false,
        cloudCodeAnalyze: cloudCodeAnalyze || null,
        runProbeAgent: runProbeAgent || null,
        probeTimeoutMs: Number(config.alertWatch?.probe_timeout_ms || 120_000),
      });
      if (result.seeded) {
        log(
          `[alert-watch] seeded baseline (scanned=${result.scanned}, candidates=${result.candidates}); only new failures will notify`,
        );
        return;
      }
      if (result.skippedHealed || result.skippedDesigned || result.held) {
        log(
          `[alert-watch] self-heal filter: skipped=${result.skippedHealed || 0} designed=${result.skippedDesigned || 0} held=${result.held || 0}`,
        );
      }
      let delivered = 0;
      for (const alert of result.alerts) {
        delivered += await fanoutAlert(alert);
      }
      if (result.alerts.length) {
        log(
          `[alert-watch] sent ${result.alerts.length} alert(s) fanout=${delivered}; pending=${result.pending}`,
        );
      }
    } catch (error) {
      log(`[alert-watch] tick error: ${error.message}`);
    } finally {
      running = false;
    }
  };

  const { users, chats } = loadRecipients();
  log(
    `[alert-watch] on every ${Math.round(intervalMs / 1000)}s; ` +
      `chats=${chats.size ? [...chats].join(",") : "(none)"} ` +
      `users=${users.size ? [...users].join(",") : "(none)"}`,
  );
  const timer = setInterval(tick, intervalMs);
  setTimeout(tick, 5_000);

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
    registerRecipient,
    async notifyAlert(alert) {
      if (!alert?.text && !alert?.card) return { sent: 0 };
      const sent = await fanoutAlert(alert);
      return { sent };
    },
  };
}
