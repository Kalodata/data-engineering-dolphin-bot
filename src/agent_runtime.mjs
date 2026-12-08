/**
 * Cursor Agent runtime helpers: local cwd vs cloud.repos.
 * Chat uses local + ds-offline MCP (DS access). Cloud repos stay for code analysis.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDsEnv } from "./ds32_client.mjs";
import { loadMetabaseEnv } from "./metabase_client.mjs";

/**
 * Local SDK rejects bare `auto` / missing model on resume+send.
 * Prefer an explicit id for local; cloud may still use auto.
 */
export const DEFAULT_LOCAL_MODEL_ID = "composer-2.5";

/**
 * @param {string|{id?:string}|null|undefined} model
 * @param {{ runtime?: "local"|"cloud" }} [opts]
 * @returns {string}
 */
export function normalizeModelId(model, { runtime = "local" } = {}) {
  let id = "";
  if (model && typeof model === "object" && model.id != null) {
    id = String(model.id).trim();
  } else if (model != null) {
    id = String(model).trim();
  }
  if (!id || id === "auto") {
    return runtime === "local" ? DEFAULT_LOCAL_MODEL_ID : "auto";
  }
  return id;
}

/** @returns {{ id: string }} */
export function modelOption(model, opts = {}) {
  return { id: normalizeModelId(model, opts) };
}

/** DS project codes → cloud_repos key (alert watcher has no /use session). */
export const DS_PROJECT_CODE_TO_CLOUD_KEY = {
  "9892432515424": "tiktok", // TikTok 天级 / daily
  "9892430281952": "tiktok", // hourly
  "9903013351008": "tiktok", // tiered
  "9895112718944": "tiktok", // test
  "15468494076768": "amazon",
  "16419399873888": "shopee",
};

export const DEFAULT_CLOUD_REPOS = {
  tiktok: {
    url: "https://github.com/Kalodata/data-analysis-tiktok",
    startingRef: "main",
  },
  daily: {
    url: "https://github.com/Kalodata/data-analysis-tiktok",
    startingRef: "main",
  },
  hourly: {
    url: "https://github.com/Kalodata/data-analysis-tiktok",
    startingRef: "main",
  },
  tiered: {
    url: "https://github.com/Kalodata/data-analysis-tiktok",
    startingRef: "main",
  },
  test: {
    url: "https://github.com/Kalodata/data-analysis-tiktok",
    startingRef: "main",
  },
  amazon: {
    url: "https://github.com/Kalodata/data-analysis-amazon",
    startingRef: "main",
  },
  amz: {
    url: "https://github.com/Kalodata/data-analysis-amazon",
    startingRef: "main",
  },
  shopee: {
    url: "https://github.com/Kalodata/data-analysis-shopee",
    startingRef: "main",
  },
};

/** Normalize /use key → cloud_repos map key. */
export function normalizeCloudRepoKey(key) {
  const k = String(key || "").toLowerCase().trim();
  if (!k) return "tiktok";
  if (k === "daily" || k === "hourly" || k === "tiered" || k === "test") return "tiktok";
  if (k === "amz") return "amazon";
  return k;
}

/** Map DS REST projectCode (or /use key) → cloud repo key. */
export function cloudRepoKeyFromProjectCode(projectCodeOrKey, fallback = "tiktok") {
  const raw = String(projectCodeOrKey || "").trim();
  if (!raw) return normalizeCloudRepoKey(fallback);
  if (/^\d+$/.test(raw)) {
    return DS_PROJECT_CODE_TO_CLOUD_KEY[raw] || normalizeCloudRepoKey(fallback);
  }
  return normalizeCloudRepoKey(raw);
}

/**
 * Merge config cloud_repos over defaults.
 * Pass `cloud_repos: false` or `null` to disable built-in defaults (empty map).
 * @returns {Record<string, { url: string, startingRef: string }>}
 */
export function loadCloudReposMap(rawCloudRepos) {
  if (rawCloudRepos === false || rawCloudRepos === null) return {};
  const out = { ...DEFAULT_CLOUD_REPOS };
  for (const [key, value] of Object.entries(rawCloudRepos || {})) {
    const k = String(key).toLowerCase();
    if (!value) continue;
    if (typeof value === "string") {
      out[k] = { url: value, startingRef: "main" };
      continue;
    }
    if (value.url) {
      out[k] = {
        url: String(value.url),
        startingRef: String(value.starting_ref || value.startingRef || "main"),
      };
    }
  }
  return out;
}

/**
 * Resolve which GitHub repo Cloud Agent should clone for this chat session.
 */
export function resolveCloudReposForSession({
  cloudRepos,
  sessionProjectKey = "",
  defaultKey = "tiktok",
  projectCode = "",
} = {}) {
  const key = projectCode
    ? cloudRepoKeyFromProjectCode(projectCode, sessionProjectKey || defaultKey)
    : normalizeCloudRepoKey(sessionProjectKey || defaultKey);
  const map = cloudRepos || DEFAULT_CLOUD_REPOS;
  const entry = map[key] || map.tiktok || map[normalizeCloudRepoKey(defaultKey)];
  if (!entry?.url) return [];
  return [{ url: entry.url, startingRef: entry.startingRef || "main" }];
}

function defaultRepoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Inline ds-offline MCP for SDK Agent (stdio on the machine running the bot).
 * Cloud Chat VMs cannot see this path — Feishu NL Chat must use local + this MCP.
 *
 * Feishu Chat MUST pass allowWrite=false (default). Write ops go through host
 * confirm cards + audit — never via Agent MCP. DS_MCP_ALLOW_WRITE is for IDE only.
 * @returns {Record<string, object>|null}
 */
export function buildDsOfflineMcpServers({
  projectCode = "",
  repoRoot = null,
  allowWrite = false,
} = {}) {
  const env = loadDsEnv();
  if (!env.apiUrl || !env.apiToken) return null;

  const root = repoRoot || defaultRepoRoot();
  const serverJs = path.join(root, "mcp", "ds-server.mjs");
  if (!fs.existsSync(serverJs)) return null;

  const mcpEnv = {
    DS_API_URL: env.apiUrl,
    DS_API_TOKEN: env.apiToken,
    DS_PROJECT_CODE: String(projectCode || env.projectCode || "").trim(),
  };
  // Explicit opt-in only; never infer from ds_readonly.
  if (allowWrite === true) mcpEnv.DS_MCP_ALLOW_WRITE = "1";
  if (process.env.DS_ENV_FILE) mcpEnv.DS_ENV_FILE = process.env.DS_ENV_FILE;

  return {
    "ds-offline": {
      type: "stdio",
      command: process.execPath,
      args: [serverJs],
      cwd: root,
      env: mcpEnv,
    },
  };
}

/**
 * Read-only Metabase MCP. Mounts only when METABASE_API_KEY is set and the URL is https.
 * The key is passed to the child process env and is not written into the repo.
 * @returns {Record<string, object>|null}
 */
export function buildMetabaseMcpServers({ repoRoot = null, env = process.env } = {}) {
  const { url, apiKey } = loadMetabaseEnv(env);
  if (!apiKey) return null;
  if (!/^https:\/\//i.test(url)) return null;

  const root = repoRoot || defaultRepoRoot();
  const serverJs = path.join(root, "mcp", "metabase-server.mjs");
  if (!fs.existsSync(serverJs)) return null;

  return {
    metabase: {
      type: "stdio",
      command: process.execPath,
      args: [serverJs],
      cwd: root,
      env: {
        METABASE_URL: url,
        METABASE_API_KEY: apiKey,
      },
    },
  };
}

/** @returns {Record<string, object>|null} */
export function mergeMcpServers(...parts) {
  const out = {};
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    Object.assign(out, part);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * MCP servers attached to Feishu Chat and alert investigation.
 * DS and Metabase are independent: a missing key drops only that server.
 */
export function buildChatMcpServers({
  projectCode = "",
  repoRoot = null,
  agentMcpDs = true,
  agentMcpMetabase = true,
  env = process.env,
} = {}) {
  const ds =
    agentMcpDs === false
      ? null
      : buildDsOfflineMcpServers({
          projectCode,
          repoRoot,
          allowWrite: false,
        });
  const metabase =
    agentMcpMetabase === false ? null : buildMetabaseMcpServers({ repoRoot, env });
  return mergeMcpServers(ds, metabase);
}

/**
 * Build Agent.prompt options: either cloud.repos or local.cwd (never both).
 * mcpServers attach on either runtime (stdio only reliable for local Feishu bot).
 */
export function buildAgentPromptOptions({
  apiKey,
  model,
  runtime = "local",
  localCwd = null,
  cloudRepos = [],
  autoCreatePR = false,
  mcpServers = null,
} = {}) {
  const base = {
    apiKey,
    model: modelOption(model, { runtime }),
  };
  if (mcpServers && typeof mcpServers === "object" && Object.keys(mcpServers).length) {
    base.mcpServers = mcpServers;
  }
  if (runtime === "cloud") {
    return {
      ...base,
      cloud: {
        repos: Array.isArray(cloudRepos) ? cloudRepos : [],
        autoCreatePR: Boolean(autoCreatePR),
      },
    };
  }
  if (!localCwd) {
    throw new Error("local Agent runtime requires localCwd");
  }
  return {
    ...base,
    local: { cwd: localCwd },
  };
}
