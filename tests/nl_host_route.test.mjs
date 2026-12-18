import assert from "node:assert/strict";
import test from "node:test";

import {
  parseAgentCardCommand,
  parseNlHostCommand,
  parseSlowSqlMinutes,
} from "../src/nl_host_route.mjs";

test("accepts supported Agent card commands with validated arguments", () => {
  const projects = ["tiktok", "shopee"];
  assert.deepEqual(parseAgentCardCommand('{"feishu_command":"board","args":[]}', projects), ["/board"]);
  assert.deepEqual(parseAgentCardCommand('{"feishu_command":"progress","args":[]}', projects), ["/progress"]);
  assert.deepEqual(parseAgentCardCommand('{"feishu_command":"progress","args":["US"]}', projects), ["/progress", "us"]);
  assert.deepEqual(
    parseAgentCardCommand('```json\n{"feishu_command":"board","args":["shopee"]}\n```', projects),
    ["/board", "shopee"],
  );
});

test("keeps prose and invalid Agent command payloads out of command dispatch", () => {
  const projects = ["tiktok", "shopee"];
  for (const answer of [
    "美国仍在等待上游采集完成。",
    '/board',
    '建议使用 {"feishu_command":"board","args":[]}',
    '{"feishu_command":"board","args":["2026-12-17"]}',
    '{"feishu_command":"board","args":["us"]}',
    '{"feishu_command":"progress","args":["tiktok","vn"]}',
    '{"feishu_command":"progress","args":[42]}',
    '{"feishu_command":"progress","args":[],"extra":true}',
    '{"feishu_command":"progress"}',
    '{"feishu_command":"rerun","args":["123"]}',
    '{"feishu_command":"progress","args":["us"]',
  ]) {
    assert.equal(parseAgentCardCommand(answer, projects), null, answer);
  }
});

test("parseNlHostCommand maps write intents to slash", () => {
  assert.deepEqual(parseNlHostCommand("重跑 123"), ["/rerun", "123"]);
  assert.deepEqual(parseNlHostCommand("重跑 #123"), ["/rerun", "123"]);
  assert.deepEqual(parseNlHostCommand("重跑"), ["/rerun"]);
  assert.deepEqual(parseNlHostCommand("整实例重跑 456"), ["/rerun-all", "456"]);
  assert.deepEqual(parseNlHostCommand("整实例重跑 #456"), ["/rerun-all", "456"]);
  assert.deepEqual(parseNlHostCommand("从失败处恢复 789"), ["/rerun", "789"]);
  assert.deepEqual(parseNlHostCommand("从失败处恢复 #789"), ["/rerun", "789"]);
  assert.deepEqual(parseNlHostCommand("强制成功 任务 #42"), ["/force-success", "42"]);
  assert.deepEqual(parseNlHostCommand("强制成功"), ["/force-success"]);
  assert.deepEqual(parseNlHostCommand("rerun 11"), ["/rerun", "11"]);
});

test("parseNlHostCommand maps high-confidence reads", () => {
  assert.deepEqual(parseNlHostCommand("各国天级看板"), ["/board"]);
  assert.deepEqual(parseNlHostCommand("各国天级进度"), ["/progress"]);
  assert.deepEqual(parseNlHostCommand("各国进度"), ["/progress"]);
  assert.deepEqual(parseNlHostCommand("最近失败"), ["/failed"]);
  assert.deepEqual(parseNlHostCommand("诊断 1939974"), ["/diagnose", "1939974"]);
  assert.deepEqual(parseNlHostCommand("id分区进度"), ["/progress", "id"]);
  assert.deepEqual(parseNlHostCommand("印尼进度"), ["/progress", "id"]);
  assert.deepEqual(parseNlHostCommand("在跑"), ["/progress"]);
});

test("parseNlHostCommand ignores prose and slash", () => {
  assert.equal(parseNlHostCommand("/rerun 1"), null);
  assert.equal(parseNlHostCommand("对比下两天耗时为什么不能重跑"), null);
  assert.equal(parseNlHostCommand("怎么分析 dws_creator_info 耗时"), null);
  assert.equal(parseNlHostCommand("重跑策略有哪些"), null);
});

test("parseSlowSqlMinutes and slow follow-ups → /slow sql N", () => {
  assert.equal(parseSlowSqlMinutes("超过十分钟的都列出来"), 10);
  assert.equal(parseSlowSqlMinutes("≥15分钟"), 15);
  assert.equal(parseSlowSqlMinutes("大于10分钟"), 10);
  assert.deepEqual(parseNlHostCommand("超过十分钟的都列出来"), [
    "/slow",
    "sql",
    "10",
  ]);
  assert.deepEqual(parseNlHostCommand("大于20分钟"), ["/slow", "sql", "20"]);
  assert.deepEqual(
    parseNlHostCommand("都列出来", { hasSlowCache: true }),
    ["/slow", "sql", "10"],
  );
  assert.equal(parseNlHostCommand("都列出来"), null);
});
