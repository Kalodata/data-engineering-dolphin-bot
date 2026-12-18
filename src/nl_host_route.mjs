/**
 * Deterministic NL → slash command for the Feishu host.
 * Write intents MUST hit this path (confirm card + audit), never Chat MCP.
 * Delegates to intent_slots (session-aware follow-ups).
 */
import { resolveHostIntent, parseSlowSqlMinutes } from "./intent_slots.mjs";

export { parseSlowSqlMinutes };

/**
 * @param {string} text raw Feishu message
 * @param {{
 *   hasSlowCache?: boolean,
 *   lastIntent?: string|null,
 *   processInstanceId?: number|null,
 *   taskInstanceId?: number|null,
 *   failedIds?: number[],
 *   country?: string|null,
 *   fresh?: boolean,
 * }} [ctx]
 * @returns {string[]|null} slash argv e.g. ["/rerun","123"] or null → Chat
 */
export function parseNlHostCommand(text, ctx = {}) {
  const resolved = resolveHostIntent(text, {
    hasSlowCache: Boolean(ctx.hasSlowCache),
    lastIntent: ctx.lastIntent ?? null,
    processInstanceId: ctx.processInstanceId ?? null,
    taskInstanceId: ctx.taskInstanceId ?? null,
    failedIds: ctx.failedIds || [],
    slowSqlRows: ctx.slowSqlRows || [],
    country: ctx.country ?? null,
    fresh: ctx.fresh !== false,
  });
  return resolved?.command || null;
}

/** Accept a complete Agent response containing a supported read-only card command. */
export function parseAgentCardCommand(answer, projectKeys = []) {
  const text = String(answer ?? "").trim();
  const payload = text.match(/^```json\s+([\s\S]+?)\s*```$/i)?.[1] ?? text;
  if (!payload.startsWith("{")) return null;

  let result;
  try {
    result = JSON.parse(payload);
  } catch {
    return null;
  }
  const { feishu_command: command, args } = result;
  if (command !== "progress" && command !== "board") return null;
  if (Object.keys(result).length !== 2 || !Array.isArray(args) || args.length > 1) return null;
  if (args.length === 0) return [`/${command}`];

  const [arg] = args;
  if (typeof arg !== "string") return null;
  const key = arg.toLowerCase();
  if (projectKeys.includes(key) || (command === "progress" && /^[a-z]{2}$/.test(key))) {
    return [`/${command}`, key];
  }
  return null;
}
