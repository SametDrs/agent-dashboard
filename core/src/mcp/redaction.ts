import { sessionMcpRedactor } from './orchestration';
import type { McpLease } from './server';

const REDACTED = '[redacted]';
const PRIVATE_KEY = /-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g;
const KEY = /[a-f0-9]{64}|\b(?:eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?|sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|xox[baprs]-[\w-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35})(?![\w-])/gi;
const AUTH = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_LABEL = /token|password|secret|api[_-]?key|authorization/i;
const PATH_TAIL = /(?:[^\\"'`\r\n]|\\+(?![\\"'`]))*/;
// Drive paths can start with the same characters as a URL. Consume them before URLs,
// then match URLs before POSIX paths so ordinary public links stay intact.
const LOCATOR = new RegExp([
  /\bfile:\\*\/\\*\//.source + PATH_TAIL.source,
  /(?<![\w./\\])[a-z]:[\\/]/.source + PATH_TAIL.source,
  /(?<![\w.+-])[a-z][a-z0-9+.-]*:\\*\/\\*\/[^\s"'`<>]+/.source,
  /(?<![\w./\\@-])(?:localhost\.?|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]):\d+[^\s"'`<>]*/.source,
  /(?<![\w./\\])(?:\\{2,}(?=[^\\/\s"'`])|(?:\\*\/)+(?=[^/\s]))/.source + PATH_TAIL.source,
].join('|'), 'gi');

function redactAssignments(text: string): string {
  const labels = /(?<![\w\\-])(?:\\*["'])?((?:[\w-]|\\+u[\da-f]{4})+)(?:\\*["'])?[^\S\r\n]*[:=][^\S\r\n]*/gi;
  // An inner quote with more backslashes than the opening delimiter cannot end an embedded string.
  const values = /(?:(?<escapedQuote>\\+["'])(?:(?!(?<!\\)\k<escapedQuote>)[^\r\n])*(?:(?<!\\)\k<escapedQuote>|$)|"(?:\\[^\r\n]|[^"\\\r\n])*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\s,;"'`<>]+)/my;
  let output = '';
  let offset = 0;
  for (let match = labels.exec(text); match; match = labels.exec(text)) {
    const label = match[1].replace(/\\+u([\da-f]{4})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (!SECRET_LABEL.test(label)) continue;
    values.lastIndex = labels.lastIndex;
    if (!values.test(text)) continue;
    output += text.slice(offset, labels.lastIndex) + REDACTED;
    offset = labels.lastIndex = values.lastIndex;
  }
  return output + text.slice(offset);
}

function redactLocator(value: string): string {
  const normalized = value.replace(/\\+\//g, '/');
  if (!/^https?:\/\//i.test(normalized)) return REDACTED;
  const url = URL.parse(normalized);
  if (!url || url.username || url.password || url.search || url.hash) return REDACTED;
  if (/^(?:localhost\.?|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::(?:1|ffff:7f[\da-f]{2}:[\da-f]+)?\])$/i.test(url.hostname)) return REDACTED;
  return value;
}

/** Redact free-form MCP results before applying the UTF-16 output limit. */
export function redactAgentText(text: string, length: number, lease?: McpLease): string {
  const redacted = sessionMcpRedactor(lease).text(text)
    .replace(PRIVATE_KEY, REDACTED)
    .replace(AUTH, `$1 ${REDACTED}`);
  return redactAssignments(redacted)
    .replace(KEY, REDACTED)
    .replace(LOCATOR, redactLocator)
    .slice(0, length).replace(/[\uD800-\uDBFF]$/u, '');
}
