import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverPath = path.join(root, "mcp/metabase-server.mjs");

test("metabase MCP lists read-only tools and rejects writes", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    cwd: root,
    env: {
      ...process.env,
      METABASE_URL: "https://bi.kalowave.com",
      METABASE_API_KEY: "mb_test_key_not_real",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "metabase-mcp-test", version: "0.0.1" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "mb_execute_card",
      "mb_get_card",
      "mb_list_databases",
      "mb_list_tables",
      "mb_query",
      "mb_search",
      "mb_status",
    ]);
    const status = await client.callTool({ name: "mb_status", arguments: {} });
    const text = status.content?.map((c) => c.text).join("\n") || "";
    assert.match(text, /bi\.kalowave\.com/);
    assert.match(text, /key: set/);
    assert.match(text, /write: disabled/);
    assert.equal(text.includes("mb_test_key_not_real"), false);

    const rejected = await client.callTool({
      name: "mb_query",
      arguments: { database_id: 1, sql: "drop table ads_live" },
    });
    const err = rejected.content?.map((c) => c.text).join("\n") || "";
    assert.equal(rejected.isError, true);
    assert.match(err, /SELECT|写入关键字/);
  } finally {
    await client.close();
  }
});
