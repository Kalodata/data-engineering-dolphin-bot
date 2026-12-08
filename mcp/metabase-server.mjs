#!/usr/bin/env node
/**
 * Read-only Metabase MCP for the Feishu bot.
 * Env: METABASE_URL (default https://bi.kalowave.com), METABASE_API_KEY.
 * No write tools. SQL is limited to a single SELECT/WITH.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  executeCard,
  getCard,
  listDatabases,
  listTables,
  loadMetabaseEnv,
  metabaseHost,
  queryNative,
  redactMetabaseKey,
  searchMetabase,
} from "../src/metabase_client.mjs";

const { url, apiKey } = loadMetabaseEnv();

function ok(text) {
  return { content: [{ type: "text", text: redactMetabaseKey(String(text ?? ""), apiKey) }] };
}

function fail(error) {
  const msg = redactMetabaseKey(error?.message || String(error), apiKey);
  return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
}

function table(headers, rows) {
  const lines = [headers.join("\t")];
  for (const row of rows) lines.push(row.map((v) => (v == null ? "" : String(v))).join("\t"));
  return lines.join("\n");
}

const server = new McpServer(
  { name: "metabase", version: "0.1.0" },
  {
    instructions:
      "Read-only Metabase at METABASE_URL. Use mb_query or mb_execute_card to check rows. " +
      "mb_query accepts a single SELECT or WITH. Do not invent counts.",
  },
);

server.registerTool(
  "mb_status",
  {
    title: "Metabase connection status",
    description: "Show Metabase host and whether the API key is set. Does not print the key.",
    inputSchema: {},
  },
  async () => {
    return ok(
      [
        "metabase MCP",
        `host: ${metabaseHost(url)}`,
        `url: ${url || "(missing)"}`,
        `key: ${apiKey ? "set" : "MISSING"}`,
        "write: disabled",
      ].join("\n"),
    );
  },
);

server.registerTool(
  "mb_list_databases",
  {
    title: "List Metabase databases",
    description: "List database id, name, and engine. Connection details are omitted.",
    inputSchema: {},
  },
  async () => {
    try {
      const rows = await listDatabases();
      if (!rows.length) return ok("（没有可见数据库）");
      return ok(table(["id", "name", "engine"], rows.map((d) => [d.id, d.name, d.engine])));
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "mb_list_tables",
  {
    title: "List tables in a Metabase database",
    description: "List schema and table names for one database id. Capped at 120 tables.",
    inputSchema: {
      database_id: z.number().int().positive(),
    },
  },
  async ({ database_id }) => {
    try {
      const rows = await listTables(database_id);
      if (!rows.length) return ok("（没有表）");
      return ok(table(["id", "schema", "name"], rows.map((t) => [t.id, t.schema, t.name])));
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "mb_search",
  {
    title: "Search Metabase cards and tables",
    description: "Search saved questions, models, and tables by name. Read-only.",
    inputSchema: {
      q: z.string().min(1).max(200),
      models: z.array(z.enum(["card", "dataset", "table", "dashboard"])).optional(),
    },
  },
  async ({ q, models }) => {
    try {
      const rows = await searchMetabase(q, models?.length ? { models } : {});
      if (!rows.length) return ok("（没有匹配）");
      return ok(
        table(
          ["model", "id", "database_id", "name", "description"],
          rows.map((r) => [r.model, r.id, r.database_id, r.name, r.description]),
        ),
      );
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "mb_get_card",
  {
    title: "Read a Metabase question",
    description: "Read one saved question: name, database id, and SQL text if it is native. Does not run it.",
    inputSchema: {
      card_id: z.number().int().positive(),
    },
  },
  async ({ card_id }) => {
    try {
      const card = await getCard(card_id);
      return ok(
        [
          `id: ${card.id}`,
          `name: ${card.name || ""}`,
          `database_id: ${card.database_id ?? ""}`,
          `query_type: ${card.query_type}`,
          card.description ? `description: ${card.description}` : "",
          card.sql ? `sql:\n${card.sql}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "mb_execute_card",
  {
    title: "Run a saved Metabase question",
    description: "Run an existing card and return a short row sample. Read-only. Does not create or edit the card.",
    inputSchema: {
      card_id: z.number().int().positive(),
    },
  },
  async ({ card_id }) => {
    try {
      return ok(await executeCard(card_id));
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "mb_query",
  {
    title: "Run a read-only SQL query",
    description:
      "Run one SELECT or WITH against a Metabase database id. Rejects write keywords and multiple statements. Use this to check partition row counts. Do not invent numbers if the call fails.",
    inputSchema: {
      database_id: z.number().int().positive(),
      sql: z.string().min(1).max(8000),
      max_rows: z.number().int().min(1).max(100).optional(),
    },
  },
  async ({ database_id, sql, max_rows }) => {
    try {
      return ok(await queryNative(database_id, sql, { maxRows: max_rows }));
    } catch (error) {
      return fail(error);
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[metabase-mcp] ready host=${metabaseHost(url)} key=${apiKey ? "set" : "MISSING"} write=off`,
  );
}

main().catch((error) => {
  console.error(`[metabase-mcp] fatal: ${redactMetabaseKey(error.message, apiKey)}`);
  process.exit(1);
});
