/**
 * Read-only Metabase HTTP client for the Feishu bot.
 * Credentials stay in METABASE_URL / METABASE_API_KEY. Never log the key.
 */

const DEFAULT_URL = "https://bi.kalowave.com";

export function loadMetabaseEnv(env = process.env) {
  const url = String(env.METABASE_URL || DEFAULT_URL)
    .trim()
    .replace(/\/+$/, "");
  const apiKey = String(env.METABASE_API_KEY || "").trim();
  return { url, apiKey };
}

export function metabaseHost(url = loadMetabaseEnv().url) {
  try {
    return new URL(url).host;
  } catch {
    return "(bad url)";
  }
}

/** Single SELECT/WITH. Rejects extra statements and write keywords. */
export function assertReadOnlySql(sql) {
  let s = String(sql || "").trim();
  if (!s) throw new Error("SQL 为空");
  s = s.replace(/\/\*[\s\S]*?\*\//g, " ");
  s = s.replace(/--[^\n]*/g, " ");
  s = s.trim();
  if (!/^(select|with)\b/i.test(s)) {
    throw new Error("只允许单条 SELECT 或 WITH");
  }
  const noStr = s.replace(/'(?:''|[^'])*'/g, "''").replace(/"(?:\\"|[^"])*"/g, '""');
  const parts = noStr
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length > 1) throw new Error("不允许多条语句");
  if (
    /\b(insert|update|delete|drop|alter|create|truncate|merge|grant|revoke|call|msck|load|copy|replace)\b/i.test(
      noStr,
    )
  ) {
    throw new Error("只读查询，拒绝写入关键字");
  }
  return s.replace(/;\s*$/, "").trim();
}

export function redactMetabaseKey(text, apiKey = loadMetabaseEnv().apiKey) {
  const raw = String(text ?? "");
  if (!apiKey || !raw.includes(apiKey)) return raw;
  return raw.split(apiKey).join("***");
}

export async function metabaseRequest(
  pathAndQuery,
  { method = "GET", body, env = process.env, fetchImpl = fetch, timeoutMs = 45_000 } = {},
) {
  const { url, apiKey } = loadMetabaseEnv(env);
  if (!apiKey) throw new Error("缺 METABASE_API_KEY");
  if (!/^https:\/\//i.test(url)) throw new Error("METABASE_URL 必须是 https");
  const path = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  const res = await fetchImpl(`${url}${path}`, {
    method,
    headers: {
      "x-api-key": apiKey,
      accept: "application/json",
      ...(body != null ? { "content-type": "application/json" } : {}),
    },
    body: body != null ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const msg =
      typeof parsed === "string" ? parsed : parsed?.message || parsed?.error || text;
    throw new Error(
      `Metabase ${res.status} ${metabaseHost(url)} ${path.split("?")[0]}：${redactMetabaseKey(String(msg), apiKey).slice(0, 300)}`,
    );
  }
  return parsed;
}

export function formatQueryResult(payload, { maxRows = 30 } = {}) {
  if (!payload || typeof payload !== "object") return "（空响应）";
  if (payload.error) {
    return `查询失败：${String(payload.error).slice(0, 500)}`;
  }
  if (payload.status && payload.status !== "completed" && payload.status !== "success") {
    return `查询未完成：${payload.status}`;
  }
  const data = payload.data || {};
  const cols = (data.cols || []).map((c) => c.display_name || c.name || "?");
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const shown = rows.slice(0, maxRows);
  const lines = [];
  if (cols.length) lines.push(cols.join("\t"));
  for (const row of shown) {
    lines.push(
      (Array.isArray(row) ? row : [])
        .map((v) => (v == null ? "" : String(v).replace(/\s+/g, " ").slice(0, 200)))
        .join("\t"),
    );
  }
  const total = payload.row_count ?? rows.length;
  lines.push(rows.length > shown.length ? `… 只显示 ${shown.length}/${total} 行` : `行数 ${total}`);
  return lines.join("\n").slice(0, 8000);
}

export async function listDatabases(opts = {}) {
  const raw = await metabaseRequest("/api/database", opts);
  const rows = Array.isArray(raw) ? raw : raw?.data || [];
  return rows.map((d) => ({
    id: d.id,
    name: d.name,
    engine: d.engine,
  }));
}

export async function listTables(databaseId, opts = {}) {
  const id = Number(databaseId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("database_id 无效");
  const raw = await metabaseRequest(`/api/database/${id}/metadata`, opts);
  const tables = Array.isArray(raw?.tables) ? raw.tables : [];
  return tables.slice(0, 120).map((t) => ({
    id: t.id,
    schema: t.schema || "",
    name: t.name,
  }));
}

export async function searchMetabase(q, { models = ["card", "dataset", "table"] } = {}, opts = {}) {
  const query = String(q || "").trim();
  if (!query) throw new Error("q 为空");
  const params = new URLSearchParams();
  params.set("q", query.slice(0, 200));
  for (const model of models) params.append("models", model);
  const raw = await metabaseRequest(`/api/search?${params}`, opts);
  const rows = Array.isArray(raw) ? raw : raw?.data || [];
  return rows.slice(0, 20).map((r) => ({
    id: r.id,
    model: r.model,
    name: r.name,
    description: String(r.description || "").slice(0, 180),
    database_id: r.database_id ?? "",
  }));
}

export async function getCard(cardId, opts = {}) {
  const id = Number(cardId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("card_id 无效");
  const raw = await metabaseRequest(`/api/card/${id}`, opts);
  const native = raw?.dataset_query?.native?.query || "";
  return {
    id: raw?.id,
    name: raw?.name,
    description: String(raw?.description || "").slice(0, 400),
    database_id: raw?.database_id,
    query_type: raw?.dataset_query?.type || "",
    sql: String(native).slice(0, 1500),
  };
}

export async function executeCard(cardId, { parameters } = {}, opts = {}) {
  const id = Number(cardId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("card_id 无效");
  const body = { ignore_cache: true };
  if (Array.isArray(parameters) && parameters.length) body.parameters = parameters.slice(0, 20);
  const raw = await metabaseRequest(`/api/card/${id}/query`, {
    ...opts,
    method: "POST",
    body,
  });
  return formatQueryResult(raw);
}

export async function queryNative(databaseId, sql, { maxRows = 30 } = {}, opts = {}) {
  const checked = assertReadOnlySql(sql);
  const id = Number(databaseId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("database_id 无效");
  const limit = Math.min(100, Math.max(1, Number(maxRows) || 30));
  const raw = await metabaseRequest("/api/dataset", {
    ...opts,
    method: "POST",
    body: {
      database: id,
      type: "native",
      native: { query: checked },
      constraints: { "max-results": limit, "max-results-bare-rows": limit },
    },
  });
  return formatQueryResult(raw, { maxRows: limit });
}
