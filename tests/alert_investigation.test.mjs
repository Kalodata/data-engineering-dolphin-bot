import assert from "node:assert/strict";
import test from "node:test";

import { alertCard } from "../src/feishu_cards.mjs";
import {
  buildAlertInvestigationPrompt,
  formatAlertNarrative,
  investigateAlert,
  normalizeInvestigationText,
} from "../src/alert_investigation.mjs";

test("investigation prompt asks for a write-up, not a category label", () => {
  const prompt = buildAlertInvestigationPrompt({
    task: { id: 13085221, name: "QUALITY ads_live_auction" },
    inst: { id: 9, name: "daily", state: "FAILURE" },
    sqlFile: "ads/ads_live_auction.sql",
    varsMap: { country_code: "vn", data_date: "2026-12-07", password: "secret" },
    logText: "exempted: true\nNullPointerException\n\tat TestCaseSuiteRunner.java:241",
  });
  assert.match(prompt, /结论：/);
  assert.match(prompt, /原因：/);
  assert.match(prompt, /处理建议：/);
  assert.match(prompt, /重跑 <实例id>/);
  assert.doesNotMatch(prompt, /只写三行/);
  assert.doesNotMatch(prompt, /\*\*结论\*\*/);
  assert.match(prompt, /mb_query/);
  assert.match(prompt, /NullPointerException/);
  assert.match(prompt, /country_code=vn/);
  assert.doesNotMatch(prompt, /password=secret/);
  assert.doesNotMatch(prompt, /必须分成类别/);
});

test("AI timeout still returns a body", async () => {
  const missed = await investigateAlert({
    runAgent: async () => {
      throw new Error("timeout");
    },
    logText: "java.lang.NullPointerException\n\tat TestCaseSuiteRunner.java:241",
    task: { id: 1, name: "ads_live_auction" },
  });
  assert.equal(missed.source, "fallback");
  assert.match(missed.text, /告警已发出/);
  assert.match(missed.text, /NullPointerException/);

  const none = await investigateAlert({ logText: "" });
  assert.match(none.text, /没有拉到任务日志/);
});

test("heading essay collapses to three short lines", () => {
  const text = formatAlertNarrative(`## 结论

调度里节点已 FAILURE，不是误报：HTTP 在约 768ms 内返回 500。
严重度：对数仓影响有限。

## 根因与证据

1. 实例参数和任务实际跑了什么

- 流程实例：#2652212
- 任务请求
http://internal.example/workPlanAccept/updateFeishuTableStatus?token=abc

HttpTask 要求 200，对端返回 500。

## 处理建议

1. 不要强制成功。
2. 接口修好后再说。
`);
  assert.match(text, /^结论：/);
  assert.match(text, /\n\n原因：/);
  assert.match(text, /\n\n处理建议：/);
  assert.match(text, /返回 500/);
  assert.match(text, /不要强制成功/);
  assert.doesNotMatch(text, /##|http:|token|严重度|实例参数/);
});

test("long write-up is cut on a line, not left as an essay", () => {
  const long = `开头。\n\n${"执行器被排光。".repeat(200)}`;
  const text = normalizeInvestigationText(long);
  assert.ok(text.length <= 901);
  assert.match(text, /…$/);
});

test("model prose is the card body; rerun button stays on the rule", () => {
  const text = normalizeInvestigationText(
    "```markdown\n结论：DQC 误报，不是 VN 漏数。\n处理建议：\n1. 不要重跑，强制成功即可。\n```",
  );
  const card = alertCard({
    narrative: text,
    processInstanceId: 9,
    taskId: 13085221,
    taskName: "ads_live_auction",
    scriptLabel: "ads/ads_live_auction.sql",
    allowRerun: true,
    dsReadonly: false,
    category: "数据质量",
    verdict: "数据质量阈值未过",
    cause: "质量校验未过",
    mechanism: "门禁",
  });
  const blob = JSON.stringify(card);
  assert.match(blob, /DQC 误报/);
  assert.match(blob, /不要重跑/);
  assert.match(blob, /rerun_request/);
  assert.doesNotMatch(blob, /类别/);
  assert.doesNotMatch(blob, /判定/);
  assert.doesNotMatch(blob, /成因/);
});
