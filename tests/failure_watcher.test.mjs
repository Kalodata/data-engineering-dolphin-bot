import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AUCTION_LIVE_ALERT_CHAT_ID,
  collectNewFailureAlerts,
  evaluateSelfHeal,
  formatAlertReport,
  alertFacingRepoLines,
  isAuctionLiveChainAlert,
  isMeaningfulFailure,
  routeAlertRecipients,
  startFailureWatcher,
  withinLookback,
} from "../src/failure_watcher.mjs";

test("skip router / check-valid / SUB_PROCESS noise", () => {
  assert.equal(
    isMeaningfulFailure({ id: 1, state: "FAILURE", name: "ROUTER", taskType: "CONDITIONS" }),
    false,
  );
  assert.equal(
    isMeaningfulFailure({ id: 2, state: "FAILURE", name: "CHECK VALID", taskType: "SHELL" }),
    false,
  );
  assert.equal(
    isMeaningfulFailure({ id: 3, state: "FAILURE", name: "JDBC TASK", taskType: "SHELL" }),
    true,
  );
  assert.equal(
    isMeaningfulFailure({ id: 4, state: "FAILURE", name: "DWS-STAGE", taskType: "SUB_PROCESS" }),
    false,
  );
  assert.equal(
    isMeaningfulFailure({ id: 5, state: "FAILURE", name: "QUALITY TASK", taskType: "SHELL" }),
    true,
  );
});

test("lookback filters old failures", () => {
  const now = Date.parse("2026-07-21T12:00:00");
  assert.equal(
    withinLookback({ endTime: "2026-07-21 11:30:00" }, 180, now),
    true,
  );
  assert.equal(
    withinLookback({ endTime: "2026-07-20 08:00:00" }, 180, now),
    false,
  );
});

test("evaluateSelfHeal skips workflow SUCCESS and retry SUCCESS", () => {
  const fail = {
    id: 1,
    name: "JDBC TASK",
    state: "FAILURE",
    retryTimes: 0,
    maxRetryTimes: 1,
    endTime: "2026-07-22 07:51:00",
  };
  assert.equal(
    evaluateSelfHeal({
      task: fail,
      inst: { state: "SUCCESS" },
      siblings: [],
    }).action,
    "skip",
  );
  assert.equal(
    evaluateSelfHeal({
      task: fail,
      inst: { state: "RUNNING_EXECUTION" },
      siblings: [
        fail,
        {
          id: 2,
          name: "JDBC TASK",
          state: "SUCCESS",
          retryTimes: 1,
          endTime: "2026-07-22 08:07:00",
        },
      ],
    }).action,
    "skip",
  );
});

test("evaluateSelfHeal holds while auto-retry pending", () => {
  const now = Date.parse("2026-07-22T07:53:00");
  const d = evaluateSelfHeal({
    task: {
      id: 1,
      name: "JDBC TASK",
      state: "FAILURE",
      retryTimes: 0,
      maxRetryTimes: 1,
      endTime: "2026-07-22 07:51:00",
    },
    inst: { state: "RUNNING_EXECUTION" },
    siblings: [],
    now,
    holdMinutes: 15,
  });
  assert.equal(d.action, "hold");
});

test("evaluateSelfHeal does not hold QUALITY on awaiting_retry window", () => {
  const now = Date.parse("2026-07-22T07:53:00");
  const d = evaluateSelfHeal({
    task: {
      id: 1,
      name: "QUALITY TASK",
      state: "FAILURE",
      retryTimes: 0,
      maxRetryTimes: 1,
      endTime: "2026-07-22 07:51:00",
    },
    inst: { state: "RUNNING_EXECUTION" },
    siblings: [],
    now,
    holdMinutes: 15,
  });
  assert.equal(d.action, "notify");
});

test("seed then notify only new task ids", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alert-watch-"));
  const statePath = path.join(dir, "state.json");
  const tasks = [
    {
      id: 100,
      state: "FAILURE",
      name: "JDBC TASK",
      taskType: "SHELL",
      processInstanceId: 1,
      endTime: "2026-07-21 11:50:00",
    },
  ];
  const ds = {
    async listTaskInstances(opts = {}) {
      if (opts.processInstanceId) {
        return {
          totalList: tasks.filter((t) => t.processInstanceId === opts.processInstanceId),
        };
      }
      return { totalList: tasks };
    },
    async getProcessInstance(id) {
      return { id, name: "wf", state: "FAILURE" };
    },
    async getTaskLogChunks() {
      return "Exception: partition not found\n";
    },
  };
  const now = Date.parse("2026-07-21T12:00:00");
  const first = await collectNewFailureAlerts(ds, {
    statePath,
    lookbackMinutes: 180,
    fetchLog: false,
    now,
  });
  assert.equal(first.seeded, true);
  assert.equal(first.alerts.length, 0);

  tasks.push({
    id: 101,
    state: "FAILURE",
    name: "JDBC TASK",
    taskType: "SHELL",
    processInstanceId: 2,
    endTime: "2026-07-21 11:55:00",
  });
  const second = await collectNewFailureAlerts(ds, {
    statePath,
    lookbackMinutes: 180,
    fetchLog: false,
    maxPerTick: 5,
    now,
  });
  assert.equal(second.seeded, false);
  assert.equal(second.alerts.length, 1);
  assert.equal(second.alerts[0].taskId, 101);
  assert.match(second.alerts[0].text, /任务：#101/);
  assert.match(second.alerts[0].text, /没有拉到任务日志|告警已发出/);
  assert.doesNotMatch(second.alerts[0].text, /类别：/);
  assert.doesNotMatch(second.alerts[0].text, /【不要】/);
});

test("self-healed failure is not pushed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alert-watch-"));
  const statePath = path.join(dir, "state.json");
  const all = [
    {
      id: 100,
      state: "FAILURE",
      name: "JDBC TASK",
      taskType: "SHELL",
      processInstanceId: 1,
      endTime: "2026-07-21 11:50:00",
      retryTimes: 0,
      maxRetryTimes: 1,
    },
  ];
  const byInst = {
    1: [all[0]],
    9: [
      {
        id: 2001,
        state: "FAILURE",
        name: "JDBC TASK",
        taskType: "SHELL",
        processInstanceId: 9,
        endTime: "2026-07-21 11:55:00",
        retryTimes: 0,
        maxRetryTimes: 1,
      },
      {
        id: 2002,
        state: "SUCCESS",
        name: "JDBC TASK",
        taskType: "SHELL",
        processInstanceId: 9,
        endTime: "2026-07-21 12:00:00",
        retryTimes: 1,
        maxRetryTimes: 1,
      },
    ],
  };
  const ds = {
    async listTaskInstances(opts = {}) {
      if (opts.processInstanceId) {
        return { totalList: byInst[opts.processInstanceId] || [] };
      }
      return { totalList: all };
    },
    async getProcessInstance(id) {
      if (id === 9) return { id, name: "wf", state: "SUCCESS" };
      return { id, name: "wf", state: "FAILURE" };
    },
  };
  const now = Date.parse("2026-07-21T12:05:00");
  await collectNewFailureAlerts(ds, {
    statePath,
    lookbackMinutes: 180,
    fetchLog: false,
    now,
  });

  all.push(byInst[9][0]);
  const second = await collectNewFailureAlerts(ds, {
    statePath,
    lookbackMinutes: 180,
    fetchLog: false,
    now,
  });
  assert.equal(second.alerts.length, 0);
  assert.equal(second.skippedHealed, 1);
});

test("paginate past ROUTER noise to find JDBC", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alert-watch-"));
  const statePath = path.join(dir, "state.json");
  const page1 = Array.from({ length: 50 }, (_, i) => ({
    id: 1000 + i,
    state: "FAILURE",
    name: i % 2 ? "ROUTER" : "CHECK VALID",
    taskType: i % 2 ? "CONDITIONS" : "SHELL",
    processInstanceId: 1,
    endTime: "2026-07-21 11:50:00",
  }));
  const page2 = [
    {
      id: 2001,
      state: "FAILURE",
      name: "JDBC TASK",
      taskType: "SHELL",
      processInstanceId: 9,
      endTime: "2026-07-21 11:55:00",
    },
  ];
  let calls = 0;
  const ds = {
    async listTaskInstances({ pageNo, processInstanceId } = {}) {
      if (processInstanceId) {
        return {
          totalList: [...page1, ...page2].filter(
            (t) => t.processInstanceId === processInstanceId,
          ),
        };
      }
      calls += 1;
      return { totalList: pageNo === 1 ? page1 : pageNo === 2 ? page2 : [] };
    },
    async getProcessInstance(id) {
      return { id, name: "daily", state: "FAILURE" };
    },
  };
  const now = Date.parse("2026-07-21T12:00:00");
  await collectNewFailureAlerts(ds, {
    statePath,
    lookbackMinutes: 180,
    fetchLog: false,
    maxPages: 3,
    now,
  });
  assert.ok(calls >= 2, "should page past noise");

  page2.push({
    id: 2002,
    state: "FAILURE",
    name: "JDBC TASK",
    taskType: "SHELL",
    processInstanceId: 10,
    endTime: "2026-07-21 11:58:00",
  });
  const second = await collectNewFailureAlerts(ds, {
    statePath,
    lookbackMinutes: 180,
    fetchLog: false,
    maxPages: 3,
    now,
  });
  assert.equal(second.alerts.length, 1);
  assert.equal(second.alerts[0].taskId, 2002);
});

test("format alert report is short and actionable", () => {
  const text = formatAlertReport({
    task: {
      id: 9,
      name: "JDBC TASK",
      taskType: "SHELL",
      processInstanceId: 42,
      endTime: "2026-07-21 10:00:00",
      duration: "00:01:00",
    },
    inst: {
      id: 42,
      name: "daily",
      state: "RUNNING_EXECUTION",
      processDefinitionCode: 17954605828064,
    },
    projectCode: "9892432515424",
    apiUrl: "https://ds-offline.kalowave.com/dolphinscheduler",
    classification: {
      category: "引擎/集群",
      where: "Tez 失败",
      cause: "Hive Tez 引擎执行失败",
      mechanism:
        "Hive Tez/YARN TaskAttempt 异常（节点或 attempt 丢失）。偏执行引擎侧，不是业务 SQL 写错。",
      verdict: "集群/引擎抖动（瞬时）",
      severity: "P2",
      allowRerun: true,
      dont: ["不要改 a.sql"],
      verify: ["任务 SUCCESS"],
      escalate: "短时反复 → 升平台",
      sqlFile: "a.sql",
      evidence: ["Error while processing statement: return code 2 from TezTask"],
      fixes: ["飞书回「重跑 42」→ 再回 YES（从失败处恢复）", "单次失败优先重跑"],
    },
    highlight: { purged: false, lines: [], evidence: [] },
  });
  assert.match(text, /任务：#9/);
  assert.match(text, /脚本：a\.sql/);
  assert.doesNotMatch(text, /类别：/);
  assert.doesNotMatch(text, /判定：/);
  assert.doesNotMatch(text, /成因：/);
  assert.doesNotMatch(text, /【不要】/);
  assert.doesNotMatch(text, /处理完后/);
  assert.match(text, /a\.sql/);
  assert.doesNotMatch(text, /Map 1:/);
  assert.doesNotMatch(text, /代码\/Git/);
  assert.ok(text.split("\n").length <= 36);
});

test("alertFacingRepoLines drops Cloud dumps", () => {
  const facing = alertFacingRepoLines({
    lines: [
      "Cloud：脚本存在：output/es/x.sql（Hive→ES）",
      "Cloud：写入目标：临时外表 ads_x",
      "验分区：kalo_data_online.ads_x country=us day=2026-08-12 → 存在",
    ],
  });
  assert.equal(facing.length, 1);
  assert.match(facing[0], /验分区/);
});

test("evaluateSelfHeal holds while retry attempt is RUNNING", () => {
  const d = evaluateSelfHeal({
    task: {
      id: 1,
      name: "JDBC TASK",
      state: "FAILURE",
      retryTimes: 0,
      maxRetryTimes: 1,
      endTime: "2026-07-22 07:51:00",
    },
    inst: { state: "RUNNING_EXECUTION" },
    siblings: [
      {
        id: 1,
        name: "JDBC TASK",
        state: "FAILURE",
        endTime: "2026-07-22 07:51:00",
      },
      {
        id: 2,
        name: "JDBC TASK",
        state: "RUNNING_EXECUTION",
        retryTimes: 1,
      },
    ],
    now: Date.parse("2026-07-22T08:20:00"),
    holdMinutes: 15,
  });
  assert.equal(d.action, "hold");
  assert.equal(d.reason, "retry_running");
});

test("auction live chain detection uses exact task_script whitelist", () => {
  const withTaskScript = (script) => ({
    varPool: JSON.stringify([
      { prop: "task_script", direct: "IN", type: "VARCHAR", value: script },
    ]),
  });
  for (const script of [
    // Actual DS task_script values are usually node names without layer dir.
    "dwd_scraper_live_auction",
    "dwm_live_auction",
    "dws_live_auction",
    "ads_live_auction",
    "output/clickhouse/app_live_auction.sql",
  ]) {
    assert.equal(isAuctionLiveChainAlert({ task: withTaskScript(script) }), true, script);
  }

  for (const sqlFile of [
    "dwd/dwd_scraper_live_auction.sql",
    "dwm_live_auction.sql",
    "sql/dwm/dwm_live_auction.sql",
    "dws/dws_live_auction.sql",
    "ads/ads_live_auction.sql",
    "output/clickhouse/app_live_auction.sql",
  ]) {
    assert.equal(isAuctionLiveChainAlert({ sqlFile }), true, sqlFile);
  }
  assert.equal(
    isAuctionLiveChainAlert({ taskName: "JDBC TASK ads_live_auction" }),
    false,
    "task/workflow names must not be used",
  );
  assert.equal(isAuctionLiveChainAlert({ workflowName: "tiktok_竞拍_daily" }), false);
  assert.equal(
    isAuctionLiveChainAlert({ sqlFile: "ads/ads_live_auction_snapshot.sql" }),
    false,
  );
  assert.equal(
    isAuctionLiveChainAlert({ taskName: "products_auction", sqlFile: "ads/products_auction.sql" }),
    false,
  );
});

test("auction live alerts route to dedicated chat with users as fallback only", () => {
  const recipients = {
    users: new Set(["ou_me", "ou_other"]),
    chats: new Set(["oc_board"]),
  };
  const routed = routeAlertRecipients({ auctionLive: true }, recipients);
  assert.equal(routed.users.size, 0);
  assert.deepEqual([...routed.chats], [AUCTION_LIVE_ALERT_CHAT_ID]);
  assert.deepEqual([...routed.fallbackUsers].sort(), ["ou_me", "ou_other"]);

  const normal = routeAlertRecipients({ auctionLive: false }, recipients);
  assert.equal(normal.users.has("ou_me"), true);
  assert.equal(normal.chats.has("oc_board"), true);
  assert.equal(normal.chats.has(AUCTION_LIVE_ALERT_CHAT_ID), false);
  assert.equal(normal.fallbackUsers.size, 0);
});

test("auction notify falls back to notify users when dedicated chat send fails", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alert-route-"));
  const sent = [];
  const watcher = startFailureWatcher({
    getDs: () => null,
    config: {
      alertWatch: {
        enabled: true,
        intervalSeconds: 9999,
        statePath: path.join(dir, "state.json"),
        notifyUserIds: ["ou_me"],
        notifyChatIds: [],
        auctionLiveChatId: "oc_auction",
      },
    },
    sendText: async ({ chatId, userId, text }) => {
      if (chatId) throw new Error("group unavailable");
      sent.push({ userId, text });
    },
    log: () => {},
  });
  watcher.stop();
  const result = await watcher.notifyAlert({
    auctionLive: true,
    taskId: 1,
    processInstanceId: 2,
    text: "auction failed",
  });
  assert.equal(result.sent, 1);
  assert.deepEqual(sent, [{ userId: "ou_me", text: "auction failed" }]);
});
