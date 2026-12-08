import assert from "node:assert/strict";
import test from "node:test";

import {
  assertReadOnlySql,
  formatQueryResult,
  metabaseRequest,
  queryNative,
  redactMetabaseKey,
} from "../src/metabase_client.mjs";

test("assertReadOnlySql allows one select and rejects writes", () => {
  assert.equal(assertReadOnlySql("select 1;"), "select 1");
  assert.match(assertReadOnlySql("-- note\nWITH t AS (SELECT 1 AS n) SELECT * FROM t"), /^WITH/i);
  assert.equal(assertReadOnlySql("select 'drop table x' as name"), "select 'drop table x' as name");
  assert.throws(() => assertReadOnlySql("delete from t"), /SELECT/);
  assert.throws(() => assertReadOnlySql("select 1; drop table t"), /多条语句/);
  assert.throws(() => assertReadOnlySql("insert into t select 1"), /SELECT/);
  assert.throws(
    () => assertReadOnlySql("with t as (select 1) insert into x select * from t"),
    /写入关键字/,
  );
  assert.throws(() => assertReadOnlySql(""), /为空/);
});

test("formatQueryResult clips rows and surfaces errors", () => {
  const text = formatQueryResult(
    {
      status: "completed",
      row_count: 3,
      data: {
        cols: [{ name: "n" }],
        rows: [[1], [2], [3]],
      },
    },
    { maxRows: 2 },
  );
  assert.match(text, /n/);
  assert.match(text, /只显示 2\/3/);
  assert.match(formatQueryResult({ error: "boom" }), /查询失败：boom/);
});

test("metabaseRequest sends the key in a header and redacts it from errors", async () => {
  const env = { METABASE_URL: "https://bi.kalowave.com", METABASE_API_KEY: "mb_test_key_not_real" };
  let seen = null;
  const body = await metabaseRequest("/api/database", {
    env,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return {
        ok: true,
        async text() {
          return JSON.stringify({ data: [] });
        },
      };
    },
  });
  assert.deepEqual(body, { data: [] });
  assert.equal(seen.url, "https://bi.kalowave.com/api/database");
  assert.equal(seen.init.headers["x-api-key"], "mb_test_key_not_real");
  assert.equal(seen.url.includes("mb_test_key_not_real"), false);

  await assert.rejects(
    () =>
      metabaseRequest("/api/database", {
        env,
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          async text() {
            return "bad mb_test_key_not_real";
          },
        }),
      }),
    (error) => {
      assert.match(error.message, /401/);
      assert.equal(error.message.includes("mb_test_key_not_real"), false);
      assert.match(error.message, /\*\*\*/);
      return true;
    },
  );
  assert.equal(redactMetabaseKey("mb_test_key_not_real", "mb_test_key_not_real"), "***");
});

test("queryNative rejects writes before calling Metabase", async () => {
  let called = false;
  await assert.rejects(
    () =>
      queryNative(1, "drop table t", {}, {
        env: { METABASE_URL: "https://bi.kalowave.com", METABASE_API_KEY: "mb_test_key_not_real" },
        fetchImpl: async () => {
          called = true;
          return { ok: true, async text() { return "{}"; } };
        },
      }),
    /SELECT|写入关键字/,
  );
  assert.equal(called, false);
});
