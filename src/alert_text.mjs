/**
 * User-facing alert text hygiene: sentence-boundary clipping + internal-jargon cleanup.
 * 内部过程词（auto-probe、补证机制等）不暴露给用户；截断必须在句子边界。
 */

/** Cut at the last sentence/clause boundary inside maxLen; always ellipsis when truncated. */
export function clipSentence(s, maxLen = 140) {
  const t = String(s || "").trim();
  if (!t) return "";
  if (t.length <= maxLen) return t;
  const win = t.slice(0, maxLen);
  // prefer ending at a sentence/clause boundary that is at least 40% into the window
  let cut = -1;
  for (const ch of ["。", "\n", "；", ";", "，", ",", "、"]) {
    const i = win.lastIndexOf(ch);
    if (i > cut) cut = i;
  }
  if (cut >= maxLen * 0.4) {
    return `${win.slice(0, cut + 1)}…`;
  }
  // no good boundary — cut at last whitespace-ish position to avoid slicing a token
  const ws = Math.max(win.lastIndexOf(" "), win.lastIndexOf("`"));
  if (ws >= maxLen * 0.6) return `${win.slice(0, ws)}…`;
  return `${win}…`;
}

const JARGON_PATTERNS = [
  // auto-probe 内部机制引用（含括号包裹的）
  /[（(][^）)]*auto[-_]?probe[^）)]*[)）]/gi,
  /应由\s*auto[-_]?probe\s*补证[，。；;]*/gi,
  /auto[-_]?probe\s*补证/gi,
];

/**
 * Remove bot-internal process narration from user-facing text.
 * 「日志未抽出可定责报错（仅有退出码/框架 INFO）」→「日志未定位到具体报错（仅有退出码/框架 INFO）」
 */
export function sanitizeUserFacing(s) {
  let t = String(s || "");
  for (const re of JARGON_PATTERNS) t = t.replace(re, "");
  t = t
    .replace(/未抽出可定责报错/g, "未定位到具体报错")
    .replace(/证据不足[，。；;]?\s*/g, "")
    .replace(/（\s*）/g, "")
    .replace(/\(\s*\)/g, "")
    .replace(/[，。；;]\s*[，。；;]+/g, "，")
    .trim()
    .replace(/^[，。；;]+|[，；;]+$/g, "");
  return t;
}

/** True when the line is pure internal noise not worth any rewrite. */
export function isInternalNoise(line) {
  const t = String(line || "");
  if (!t.trim()) return true;
  return /^（?应由\s*auto[-_]?probe/.test(t) || /^auto[-_]?probe/i.test(t);
}
