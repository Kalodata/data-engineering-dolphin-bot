import assert from "node:assert/strict";
import test from "node:test";

import { alertCard, buildAlertCardFromReportFields } from "../src/feishu_cards.mjs";
import { isSlowCardAction } from "../src/card_callback.mjs";
import {
  AUCTION_CALIBER_BRIEF,
  __resetCloudFixInFlight,
  buildCloudCodeFixPrompt,
  isAuctionChainTask,
  parseCloudFixResult,
  runCloudCodeFix,
} from "../src/cloud_code_fix.mjs";

test("isAuctionChainTask matches task name or sql path", () => {
  assert.equal(isAuctionChainTask("ads_live_auction", ""), true);
  assert.equal(isAuctionChainTask("jdbc", "sql/dwd_live_auction.sql"), true);
  assert.equal(isAuctionChainTask("QUALITY TASK", "sql/dwd_product.sql"), false);
  assert.equal(isAuctionChainTask("", ""), false);
});

test("buildCloudCodeFixPrompt embeds caliber and PR contract", () => {
  const prompt = buildCloudCodeFixPrompt({
    sqlFile: "sql/ads_live_auction.sql",
    taskName: "ads_live_auction",
    category: "SQL/JDBC",
    logText: "AnalysisException: partition not found\nnoise line",
    varsMap: { country_code: "us", password: "secret" },
    dataDate: "2026-12-07",
    repoUrl: "https://github.com/Kalodata/data-analysis-tiktok",
  });
  assert.match(prompt, /竞拍链路口径铁律/);
  assert.match(prompt, /products_auction/);
  assert.match(prompt, /永远不要「修」/);
  assert.match(prompt, /PR: <完整PR链接>/);
  assert.match(prompt, /NO_PR:/);
  assert.match(prompt, /A 类/);
  assert.match(prompt, /B 类/);
  assert.doesNotMatch(prompt, /password=secret/);
  assert.match(prompt, /country_code=us/);
  assert.match(prompt, /AnalysisException/);
  assert.equal(prompt.includes(AUCTION_CALIBER_BRIEF), true);
});

test("parseCloudFixResult reads PR and NO_PR lines", () => {
  const opened = parseCloudFixResult("根因是分区条件写错\nPR: https://github.com/Kalodata/data-analysis-tiktok/pull/9");
  assert.equal(opened.prUrl, "https://github.com/Kalodata/data-analysis-tiktok/pull/9");
  assert.equal(opened.noPrReason, "");
  assert.match(opened.notes, /分区条件写错/);

  const blocked = parseCloudFixResult("bid 覆盖缺口不是代码问题\nNO_PR: 上游名单未覆盖");
  assert.equal(blocked.prUrl, "");
  assert.equal(blocked.noPrReason, "上游名单未覆盖");

  const empty = parseCloudFixResult("只写了分析，没有契约行");
  assert.equal(empty.prUrl, "");
  assert.equal(empty.noPrReason, "");
});

test("runCloudCodeFix opens only when agent emits PR, and gates concurrency", async () => {
  __resetCloudFixInFlight();
  const repos = [{ url: "https://github.com/Kalodata/data-analysis-tiktok", startingRef: "main" }];

  const missing = await runCloudCodeFix({ runAgent: async () => "PR: https://example.test/pull/1" });
  assert.equal(missing.ok, false);

  let seen = null;
  const opened = await runCloudCodeFix({
    runAgent: async (prompt, opts) => {
      seen = opts;
      return "判断为 SQL 分区条件错误\nPR: https://github.com/Kalodata/data-analysis-tiktok/pull/12";
    },
    cloudRepos: repos,
    sqlFile: "sql/ads_live_auction.sql",
    taskName: "ads_live_auction",
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.prUrl, "https://github.com/Kalodata/data-analysis-tiktok/pull/12");
  assert.equal(seen.autoCreatePR, true);
  assert.equal(seen.runtime, "cloud");
  assert.equal(seen.timeoutMs, 15 * 60 * 1000);

  const blocked = await runCloudCodeFix({
    runAgent: async () => "NO_PR: 集群抖动，不是 SQL",
    cloudRepos: repos,
    sqlFile: "sql/ads_live_auction.sql",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.prUrl, "");
  assert.equal(blocked.noPrReason, "集群抖动，不是 SQL");

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = runCloudCodeFix({
    runAgent: () => gate,
    cloudRepos: repos,
    sqlFile: "sql/ads_live_auction.sql",
  });
  const busy = await runCloudCodeFix({
    runAgent: async () => "PR: https://example.test/pull/2",
    cloudRepos: repos,
    sqlFile: "sql/ads_live_auction.sql",
  });
  assert.equal(busy.error, "busy");
  release("NO_PR: 让出并发闸");
  const finished = await first;
  assert.equal(finished.ok, false);
  assert.equal(finished.noPrReason, "让出并发闸");
  __resetCloudFixInFlight();
});

test("alert card shows auto-fix only for auction tasks", () => {
  const auction = alertCard({
    cause: "partition missing",
    processInstanceId: 11,
    taskId: 22,
    taskName: "ads_live_auction",
    allowAutoFix: true,
    sqlFile: "sql/ads_live_auction.sql",
    dsReadonly: false,
    projectCode: "9892432515424",
  });
  const blob = JSON.stringify(auction);
  assert.match(blob, /一键修复提PR/);
  assert.match(blob, /auto_fix_request/);
  assert.match(blob, /ads_live_auction\.sql/);

  const other = alertCard({
    cause: "partition missing",
    processInstanceId: 11,
    taskName: "dwd_product",
    sqlFile: "sql/dwd_product.sql",
    dsReadonly: false,
  });
  assert.doesNotMatch(JSON.stringify(other), /auto_fix_request/);

  const fromReport = buildAlertCardFromReportFields({
    task: { id: 9, name: "JDBC TASK ads_live_auction", processInstanceId: 3 },
    inst: { id: 3, name: "wf" },
    classification: { cause: "fail", category: "SQL", sqlFile: "sql/ads_live_auction.sql", fixes: [] },
    highlight: { purged: false, lines: [] },
    projectCode: "123",
    dsReadonly: true,
  });
  assert.match(JSON.stringify(fromReport), /auto_fix_request/);

  const plain = buildAlertCardFromReportFields({
    task: { id: 9, name: "QUALITY TASK", processInstanceId: 3 },
    inst: { id: 3 },
    classification: { cause: "fail", category: "数据质量", sqlFile: "sql/dwd_product.sql", fixes: [] },
    highlight: { purged: false, lines: [] },
    dsReadonly: true,
  });
  assert.doesNotMatch(JSON.stringify(plain), /auto_fix_request/);
  assert.equal(isSlowCardAction("auto_fix_request"), true);
});
