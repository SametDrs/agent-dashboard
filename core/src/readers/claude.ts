/*
 * Claude Code reader. Read-only. Step 0 discovery (2026-11-26, real files, structure only):
 *
 * Live sessions  ~/.claude/sessions/<pid>.json: {pid, sessionId, cwd, startedAt(ms), updatedAt(ms), name, kind,
 *   status}. status seen: 'busy' | 'idle' | 'shell' (running a shell command) -> anything but 'idle' is mapped
 *   to 'busy'. Sibling "<pid>.<hash>.key" files exist in that dir: they are never read.
 * Transcript     ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl, encoded-cwd = cwd with every
 *   non-alphanumeric char replaced by '-' (C:\Users\u\x -> C--Users-u-x). One JSON object per line. Relevant
 *   types: 'user', 'assistant'. Everything else (attachment, system, api-request*, api-request-blob, cost-state,
 *   file-history-*, ai-title, queue-operation, ...) is ignored for content (api-request* never carries timestamps
 *   of real activity but other types do; only user/assistant move lastEventAt).
 * Common fields: uuid, timestamp (ISO), sessionId, cwd, isSidechain, isMeta (harness-injected user rows, skipped).
 * assistant: message.{id, model, role, content[], stop_reason, usage}. ONE API message is written as SEVERAL
 *   lines (one per content block: thinking / text / tool_use) that all carry the same message.id and the same
 *   usage -> usage must be de-duplicated by message.id or tokens are multiplied.
 *   usage = {input_tokens, output_tokens (includes thinking), cache_read_input_tokens, cache_creation_input_tokens}.
 *   Mapping used: input = input_tokens + cache_creation_input_tokens (fresh, non-cache-read input),
 *   cache = cache_read_input_tokens, output = output_tokens.
 * content blocks: {type:'text', text} | {type:'thinking'} (omitted) | {type:'tool_use', id, name, input}.
 * user: message.content is a string OR blocks [{type:'text',text} | {type:'tool_result', tool_use_id, content, is_error}];
 *   tool_result.content is a string or [{type:'text', text}].
 * Shell tools are named 'Bash' or 'PowerShell', input.command is the command string. A `codex exec ...` result
 *   contains the line `session id: <uuid>` (confirmed on a real transcript).
 * Edit input {file_path, old_string, new_string}; Write input {file_path, content}; MultiEdit {file_path, edits[]}.
 * Subagents: <projects>/<cwd>/<sessionId>/subagents/agent-<id>.jsonl (same line format, isSidechain:true, agentId)
 *   + agent-<id>.meta.json {agentType, description, model, toolUseId, ...}. `finished` is only present once the
 *   subagent has ended (12 of 13 files had it).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ConvLine, FileDiff, Tokens } from '../../../shared/types';
import type { TranscriptModel } from './model';

export interface ClaudeLive { pid: number; sessionId: string; cwd: string; startedAt: number; status: 'busy' | 'idle'; updatedAt: number }
export interface CliCall { provider: 'codex' | 'agy'; ts: number; command: string; resultSessionId: string | null; toolUseId: string }
export interface SubagentMeta { agentType: string; description: string; model: string | null; finished: boolean; toolUseId: string }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const numOr = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

export function encodeCwd(cwd: string): string { return cwd.replace(/[^A-Za-z0-9]/g, '-'); }
export function transcriptPath(projectsDir: string, cwd: string, sessionId: string): string {
  return path.join(projectsDir, encodeCwd(cwd), `${sessionId}.jsonl`);
}

function readJson(file: string): Obj | null {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return isObj(j) ? j : null; } catch { return null; }
}

export function readClaudeSessionFile(file: string): ClaudeLive | null {
  const j = readJson(file);
  if (!j || typeof j.sessionId !== 'string' || typeof j.cwd !== 'string' || typeof j.pid !== 'number') return null;
  const updatedAt = numOr(j.updatedAt, numOr(j.startedAt));
  return {
    pid: j.pid, sessionId: j.sessionId, cwd: j.cwd, startedAt: numOr(j.startedAt, updatedAt),
    status: j.status === 'idle' ? 'idle' : 'busy', updatedAt,
  };
}

export function readSubagentMeta(file: string): SubagentMeta | null {
  const j = readJson(file);
  if (!j || typeof j.agentType !== 'string') return null;
  return {
    agentType: j.agentType,
    description: typeof j.description === 'string' ? j.description : '',
    model: typeof j.model === 'string' ? j.model : null,
    finished: !!j.finished,
    toolUseId: typeof j.toolUseId === 'string' ? j.toolUseId : '',
  };
}

function oneLine(s: string, n = 120): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}
function resultText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (isObj(b) && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
  return '';
}
function toolSummary(name: string, input: unknown): string {
  if (!isObj(input)) return name;
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.description ?? input.prompt ?? input.url;
  return typeof v === 'string' ? `${name} ${oneLine(v)}` : name;
}

function splitLines(s: string): string[] {
  if (s === '') return [];
  const l = s.split('\n');
  if (s.endsWith('\n')) l.pop();
  return l;
}
/** Minimal line diff: trims common prefix/suffix; the middle is removed then added. */
export function lineDiff(oldS: string, newS: string): { removed: string[]; added: string[]; ctxBefore: string[]; ctxAfter: string[] } {
  const a = splitLines(oldS);
  const b = splitLines(newS);
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  return { ctxBefore: a.slice(0, s), removed: a.slice(s, a.length - e), added: b.slice(s, b.length - e), ctxAfter: a.slice(a.length - e) };
}
const MAX_EDITS = 1500;
/** Myers O(ND) diff ops, or null when the edit distance exceeds maxD. */
function myers(a: string[], b: string[], maxD: number): string[] | null {
  const n = a.length, m = b.length, max = Math.min(n + m, maxD), off = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) {
        const out: string[] = [];
        for (let dd = d; dd > 0; dd--) {
          const pv = trace[dd];
          const kk = x - y;
          const pk = (kk === -dd || (kk !== dd && pv[off + kk - 1] < pv[off + kk + 1])) ? kk + 1 : kk - 1;
          const px = pv[off + pk], py = px - pk;
          while (x > px && y > py) { out.push(' ' + a[x - 1]); x--; y--; }
          if (x === px) out.push('+' + b[--y]); else out.push('-' + a[--x]);
        }
        while (x > 0) out.push(' ' + a[--x]);
        return out.reverse();
      }
    }
  }
  return null;
}
/** Body for the changed middle; remove-all/add-all fallback when the diff is too costly. */
function midOps(a: string[], b: string[]): string[] {
  const fallback = () => [...a.map((l) => '-' + l), ...b.map((l) => '+' + l)];
  if (!a.length || !b.length) return fallback();
  return myers(a, b, a.length * b.length > 4_000_000 ? MAX_EDITS : Math.max(a.length + b.length, 1)) ?? fallback();
}
function hunk(oldS: string, newS: string, baseLine = 1): { text: string; added: number; removed: number } {
  const d = lineDiff(oldS, newS);
  const ctxB = d.ctxBefore.slice(-3), ctxA = d.ctxAfter.slice(0, 3);
  const mid = midOps(d.removed, d.added);
  const body = [...ctxB.map((l) => ' ' + l), ...mid, ...ctxA.map((l) => ' ' + l)];
  const added = mid.filter((l) => l[0] === '+').length, removed = mid.filter((l) => l[0] === '-').length;
  const oldN = body.filter((l) => l[0] !== '+').length, newN = body.filter((l) => l[0] !== '-').length;
  const start = baseLine + d.ctxBefore.length - ctxB.length;
  return { text: `@@ -${start},${oldN} +${start},${newN} @@\n${body.join('\n')}`, added, removed };
}

export class ClaudeTranscript implements TranscriptModel {
  private lines: ConvLine[] = [];
  private seen = new Set<string>();
  private usage = new Map<string, Obj>();
  private _model: string | null = null;
  private _task = '';
  private _now = '';
  private _start = 0;
  private _last = 0;
  private toolIds = new Set<string>();
  private open = new Set<string>();
  private lastStop: string | null = null;
  private lastApiError = false;
  private fileDiffs = new Map<string, FileDiff>();
  private cli: CliCall[] = [];
  private cliById = new Map<string, CliCall>();
  private pendingDiffs = new Map<string, { path: string; edits: [string, string][] }>();

  ingest(records: unknown[]): void {
    for (const r of records) {
      try { this.one(r); } catch { /* unknown record ignored */ }
    }
  }

  private push(kind: ConvLine['kind'], text: string, ts: number): void {
    if (text) this.lines.push({ seq: this.lines.length, kind, text, ts });
  }

  private one(r: unknown): void {
    if (!isObj(r) || (r.type !== 'user' && r.type !== 'assistant') || !isObj(r.message)) return;
    if (typeof r.uuid === 'string') {
      if (this.seen.has(r.uuid)) return;
      this.seen.add(r.uuid);
    }
    const ts = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) || 0 : 0;
    if (ts) {
      if (!this._start || ts < this._start) this._start = ts;
      if (ts > this._last) this._last = ts;
    }
    const msg = r.message;
    if (r.type === 'assistant') return this.assistant(r, msg, ts);
    const meta = r.isMeta === true;
    const c = msg.content;
    if (typeof c === 'string') return meta ? undefined : this.userText(c, ts);
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (!isObj(b)) continue;
      if (b.type === 'text' && typeof b.text === 'string') { if (!meta) this.userText(b.text, ts); }
      else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        this.open.delete(b.tool_use_id);
        const text = resultText(b.content);
        if (!meta) this.push('out', text, ts);
        const pend = this.pendingDiffs.get(b.tool_use_id);
        if (pend) {
          this.pendingDiffs.delete(b.tool_use_id);
          if (b.is_error !== true) this.applyDiff(pend.path, pend.edits);
        }
        const call = this.cliById.get(b.tool_use_id);
        if (call) call.resultSessionId = text.match(/session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1] ?? null;
      }
    }
  }

  private userText(text: string, ts: number): void {
    if (!text.trim()) return;
    if (!this._task && !text.startsWith('[Request interrupted') && !text.startsWith('<')) this._task = oneLine(text, 200);
    this.push('user', text, ts);
  }

  private assistant(r: Obj, msg: Obj, ts: number): void {
    if (typeof msg.model === 'string' && !msg.model.startsWith('<')) this._model = msg.model;
    if (typeof msg.id === 'string' && isObj(msg.usage)) {
      const prev = this.usage.get(msg.id) ?? {};
      const merged: Obj = { ...prev };
      for (const [k, v] of Object.entries(msg.usage)) {
        if (typeof v === 'number' && Number.isFinite(v)) merged[k] = Math.max(numOr(prev[k], -Infinity), v);
      }
      this.usage.set(msg.id, merged);
    }
    this.lastStop = typeof msg.stop_reason === 'string' ? msg.stop_reason : null;
    this.lastApiError = r.isApiErrorMessage === true;
    if (!Array.isArray(msg.content)) return;
    for (const b of msg.content) {
      if (!isObj(b)) continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        this.push('ai', b.text, ts);
        this._now = oneLine(b.text);
      } else if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
        if (this.toolIds.has(b.id)) continue;
        this.toolIds.add(b.id);
        this.open.add(b.id);
        const summary = toolSummary(b.name, b.input);
        this._now = summary;
        this.push('tool', summary, ts);
        this.collectDiff(b.id, b.name, b.input);
        this.collectCli(b.id, b.name, b.input, ts);
      }
    }
  }

  private collectCli(id: string, name: string, input: unknown, ts: number): void {
    if ((name !== 'Bash' && name !== 'PowerShell') || !isObj(input) || typeof input.command !== 'string') return;
    const command = input.command;
    let provider: 'codex' | 'agy' | null = null;
    const re = /(?:^|[;&|\n])[ \t]*(?:&[ \t]*)?["']?(?:[^\s;&|"'\n]*[\\/])?(codex|agy)(?:\.exe|\.cmd)?["']?(?=\s|$)/gi;
    for (const m of command.matchAll(re)) {
      const prog = m[1].toLowerCase();
      if (prog === 'agy') { provider = 'agy'; break; }
      if (/^\s+exec\b/i.test(command.slice(m.index + m[0].length))) { provider = 'codex'; break; }
    }
    if (!provider) return;
    const call: CliCall = { provider, ts, command, resultSessionId: null, toolUseId: id };
    this.cli.push(call);
    this.cliById.set(id, call);
  }

  private collectDiff(id: string, name: string, input: unknown): void {
    if (!isObj(input) || typeof input.file_path !== 'string') return;
    const edits: [string, string][] = [];
    if (name === 'Edit' && typeof input.old_string === 'string' && typeof input.new_string === 'string') edits.push([input.old_string, input.new_string]);
    else if (name === 'Write' && typeof input.content === 'string') edits.push(['', input.content]);
    else if (name === 'MultiEdit' && Array.isArray(input.edits)) {
      for (const e of input.edits) if (isObj(e) && typeof e.old_string === 'string' && typeof e.new_string === 'string') edits.push([e.old_string, e.new_string]);
    }
    if (!edits.length) return;
    this.pendingDiffs.set(id, { path: input.file_path, edits });
  }

  private applyDiff(p: string, edits: [string, string][]): void {
    const fd = this.fileDiffs.get(p) ?? { path: p, added: 0, removed: 0, unified: `--- a/${p}\n+++ b/${p}` };
    for (const [o, n] of edits) {
      const h = hunk(o, n);
      fd.added += h.added; fd.removed += h.removed; fd.unified += '\n' + h.text;
    }
    this.fileDiffs.set(p, fd);
  }

  findCliCalls(): CliCall[] { return this.cli.map((c) => ({ ...c })); }

  tokens(): Tokens | null {
    if (!this.usage.size) return null;
    const t: Tokens = { input: 0, output: 0, cache: 0 };
    for (const u of this.usage.values()) {
      t.input += numOr(u.input_tokens) + numOr(u.cache_creation_input_tokens);
      t.output += numOr(u.output_tokens);
      t.cache += numOr(u.cache_read_input_tokens);
    }
    return t;
  }
  model(): string | null { return this._model; }
  task(): string { return this._task; }
  now(): string { return this._now; }
  steps(): number { return this.toolIds.size; }
  startedAt(): number { return this._start; }
  lastEventAt(): number { return this._last; }
  finished(): 'done' | 'err' | null {
    if (this.open.size) return null;
    if (this.lastApiError) return 'err';
    return this.lastStop === 'end_turn' ? 'done' : null;
  }
  openToolCall(): boolean { return this.open.size > 0; }
  conv(): ConvLine[] { return this.lines; }
  diffs(): FileDiff[] { return [...this.fileDiffs.values()]; }
}

export function findCliCalls(t: ClaudeTranscript): CliCall[] { return t.findCliCalls(); }
