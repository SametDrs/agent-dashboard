/*
 * Codex rollout reader. Step 0 checked real JSONL structure in ~/.codex/sessions.
 * Confirmed session_meta, turn_context, and event_msg token_count, task_started,
 * task_complete, and turn_aborted. Messages appear in response_item.message and
 * event_msg.item_completed (UserMessage / AgentMessage). response_item.agent_message
 * also carries text. Tool calls/results appear in response_item function_call /
 * function_call_output and custom_tool_call / custom_tool_call_output.
 * item_completed also reports shell CommandExecution (command[], aggregated_output)
 * and applied FileChange (changes keyed by path, with content or unified_diff).
 * Assumed compatibility shapes: event_msg error, user_message, agent_message and
 * patch_apply_end, and an apply_patch call with a raw or JSON-wrapped patch.
 * On real usage rows with reasoning, total_tokens = input_tokens + output_tokens.
 * output_tokens already includes reasoning_output_tokens, so use it directly.
 */
import { createHash } from 'node:crypto';
import type { ConvLine, FileDiff, LimitWindow, Tokens } from '../../../shared/types';
import { lineDiff } from './claude';
import type { TranscriptModel } from './model';

interface RolloutMeta { sessionId: string; cwd: string; ts: number; originator: string; source: string }
interface RolloutLimits { fiveHour: LimitWindow | null; weekly: LimitWindow | null; at: number }
type Obj = Record<string, unknown>;
type MessageSource = 'response' | 'item' | 'event';

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const parseTime = (v: unknown): number => typeof v === 'string' ? Date.parse(v) || 0 : 0;
const isPatchTool = (name: string): boolean => /(?:^|[.:/])apply_patch$/.test(name);

function oneLine(text: string, length = 120): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > length ? line.slice(0, length - 1) + '…' : line;
}

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => isObj(block) && typeof block.text === 'string' ? [block.text] : []);
}

function toolInput(input: unknown): Obj | null {
  if (isObj(input)) return input;
  if (typeof input !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(input);
    return isObj(parsed) ? parsed : null;
  } catch { return null; }
}

function readWindow(value: unknown, minutes: number): LimitWindow | null {
  if (!isObj(value) || value.window_minutes !== minutes || !isNumber(value.used_percent)) return null;
  return { usedPct: value.used_percent, resetsAt: isNumber(value.resets_at) ? value.resets_at * 1000 : null };
}

function wholeFileHunk(content: string, add: boolean): string {
  const diff = add ? lineDiff('', content) : lineDiff(content, '');
  const lines = add ? diff.added : diff.removed;
  if (!lines.length) return '';
  const range = `1,${lines.length}`;
  return [add ? `@@ -0,0 +${range} @@` : `@@ -${range} +0,0 @@`,
    ...lines.map((line) => (add ? '+' : '-') + line)].join('\n');
}

function fileDiff(path: string, from: string, to: string, diff: string): FileDiff {
  const header = `--- ${from}\n+++ ${to}`;
  const body = diff.replace(/\r\n/g, '\n').replace(/^--- [^\n]*\n\+\+\+ [^\n]*\n/, '').replace(/\n$/, '');
  const lines = body.split('\n');
  return {
    path,
    added: lines.filter((line) => line.startsWith('+')).length,
    removed: lines.filter((line) => line.startsWith('-')).length,
    unified: body ? header + '\n' + body : header,
  };
}

export class CodexRollout implements TranscriptModel {
  private lines: ConvLine[] = [];
  private seen = new Set<string>();
  private messageSources = new Set<MessageSource>();
  private toolIds = new Set<string>();
  private open = new Set<string>();
  private execWrappers = new Set<string>();
  private patches = new Map<string, { resolved: boolean; diffs: FileDiff[] }>();
  private session: RolloutMeta | null = null;
  private usage: Tokens | null = null;
  private rateLimits: RolloutLimits | null = null;
  private modelName: string | null = null;
  private firstTask = '';
  private currentActivity = '';
  private firstEventAt = 0;
  private lastActivityAt = 0;
  private terminal: 'done' | 'err' | null = null;

  ingest(records: unknown[]): void {
    for (const record of records) {
      try { this.ingestRecord(record); } catch { /* malformed record ignored */ }
    }
  }

  private ingestRecord(record: unknown): void {
    if (!isObj(record) || !isObj(record.payload)) return;
    const { type, payload } = record;
    if (type !== 'session_meta' && type !== 'turn_context' && type !== 'event_msg' && type !== 'response_item') return;
    // Rollout rows lack a common ID. Retain fingerprints so replay does not append lines or change state.
    const key = createHash('sha256').update(JSON.stringify(record)).digest('base64');
    if (this.seen.has(key)) return;
    this.seen.add(key);

    const ts = parseTime(record.timestamp);
    if (type === 'session_meta') this.readMeta(payload, ts);
    else if (type === 'event_msg') this.event(payload, ts);
    else if (type === 'response_item') this.response(payload, ts);
    else if (typeof payload.model === 'string' && payload.model) {
      this.modelName = payload.model;
      this.activity(ts);
    }
  }

  private readMeta(p: Obj, ts: number): void {
    const sessionId = typeof p.id === 'string' && p.id ? p.id : p.session_id;
    const source = typeof p.source === 'string' ? p.source : isObj(p.source) && 'subagent' in p.source ? 'subagent' : null;
    const start = parseTime(p.timestamp) || ts;
    if (typeof sessionId !== 'string' || !sessionId || typeof p.cwd !== 'string' ||
        typeof p.originator !== 'string' || source === null || !start) return;
    this.session = { sessionId, cwd: p.cwd, ts: start, originator: p.originator, source };
    this.activity(ts || start);
    if (typeof p.model === 'string' && p.model) this.modelName = p.model;
  }

  private activity(ts: number): void {
    if (ts && (!this.firstEventAt || ts < this.firstEventAt)) this.firstEventAt = ts;
    this.lastActivityAt = Math.max(this.lastActivityAt, ts);
  }

  private push(kind: ConvLine['kind'], text: string, ts: number): void {
    if (!text.trim()) return;
    this.messageSources.clear();
    this.lines.push({ seq: this.lines.length, kind, text, ts });
    this.activity(ts);
  }

  private message(kind: 'user' | 'ai', content: unknown, source: MessageSource, ts: number): void {
    const text = textBlocks(content).filter((block) => {
      const trimmed = block.trimStart();
      return kind === 'ai' || (!trimmed.startsWith('<environment_context>') &&
        !trimmed.startsWith('# AGENTS.md instructions'));
    }).join('\n');
    if (!text.trim()) return;
    const prev = this.lines[this.lines.length - 1];
    if (prev?.kind === kind && prev.text === text && this.messageSources.size && !this.messageSources.has(source)) {
      this.messageSources.add(source);
      return;
    }
    this.push(kind, text, ts);
    this.messageSources.add(source);
    if (kind === 'user') {
      if (!this.firstTask) this.firstTask = oneLine(text, 200);
      this.terminal = null;
    } else {
      this.currentActivity = oneLine(text);
    }
  }

  private tool(id: string, text: string, ts: number): void {
    if (this.toolIds.has(id)) return;
    this.toolIds.add(id);
    this.open.add(id);
    this.currentActivity = text;
    this.push('tool', text, ts);
  }

  private toolOutput(id: string, output: unknown, ts: number): void {
    if (!this.open.delete(id) && this.toolIds.has(id)) return;
    this.push('out', textBlocks(output).join('\n'), ts);
    this.activity(ts);
  }

  private response(p: Obj, ts: number): void {
    if (p.type === 'message') {
      if (p.role === 'user') this.message('user', p.content, 'response', ts);
      if (p.role === 'assistant') this.message('ai', p.content, 'response', ts);
    } else if (p.type === 'agent_message') {
      this.message('ai', p.content, 'response', ts);
    } else if (typeof p.call_id === 'string' && p.call_id) {
      if ((p.type === 'function_call' || p.type === 'custom_tool_call') && typeof p.name === 'string' && p.name) {
        // CommandExecution items carry the actual commands and their output.
        if (p.type === 'custom_tool_call' && p.name === 'exec') {
          this.execWrappers.add(p.call_id);
          this.open.add(p.call_id);
          this.activity(ts);
          return;
        }
        const input = p.type === 'function_call' ? p.arguments : p.input;
        const args = toolInput(input);
        const command = args?.command ?? args?.cmd;
        this.tool(p.call_id, typeof command === 'string' ? `${p.name} ${oneLine(command)}` : p.name, ts);
        if (isPatchTool(p.name) && !this.patches.has(p.call_id)) {
          const patch = args?.patch ?? args?.input ?? input;
          if (typeof patch === 'string') {
            const diffs = this.rawPatch(patch);
            if (diffs.length) this.patches.set(p.call_id, { resolved: false, diffs });
          }
        }
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        if (this.execWrappers.has(p.call_id)) {
          this.open.delete(p.call_id);
          this.activity(ts);
        } else {
          this.toolOutput(p.call_id, p.output, ts);
        }
      }
    }
  }

  private event(p: Obj, ts: number): void {
    switch (p.type) {
      case 'token_count': this.tokenCount(p, ts); break;
      case 'item_completed': if (isObj(p.item)) this.completedItem(p.item, ts); break;
      case 'user_message': this.message('user', p.message, 'event', ts); break;
      case 'agent_message': this.message('ai', p.message, 'event', ts); break;
      case 'patch_apply_end':
        if (typeof p.call_id === 'string') {
          if (p.success === false) this.patches.set(p.call_id, { resolved: true, diffs: [] });
          else this.patchChanges(p.call_id, p.changes);
        }
        this.activity(ts);
        break;
      case 'task_started':
        this.terminal = null;
        this.messageSources.clear();
        this.open.clear();
        this.activity(ts);
        break;
      case 'task_complete':
      case 'turn_aborted':
      case 'error':
        this.terminal = p.type === 'task_complete' ? 'done' : 'err';
        this.messageSources.clear();
        this.open.clear();
        this.activity(ts);
        break;
    }
  }

  private completedItem(item: Obj, ts: number): void {
    if (item.type === 'UserMessage') this.message('user', item.content, 'item', ts);
    else if (item.type === 'AgentMessage') this.message('ai', item.content, 'item', ts);
    else if (typeof item.id === 'string' && item.id) {
      if (item.type === 'CommandExecution' && Array.isArray(item.command) &&
          item.command.length && item.command.every((part) => typeof part === 'string')) {
        this.tool(item.id, oneLine(item.command.join(' ')), ts);
        this.toolOutput(item.id, item.aggregated_output, ts);
      } else if (item.type === 'FileChange' && isObj(item.changes)) {
        this.tool(item.id, 'apply_patch', ts);
        this.toolOutput(item.id, textBlocks(item.stdout).concat(textBlocks(item.stderr)).join('\n'), ts);
        if (item.status === 'completed') this.patchChanges(item.id, item.changes);
      }
    }
  }

  private tokenCount(p: Obj, ts: number): void {
    const u = isObj(p.info) ? p.info.total_token_usage : null;
    if (isObj(u) && isNumber(u.input_tokens) && isNumber(u.cached_input_tokens) &&
        isNumber(u.output_tokens) && u.cached_input_tokens >= 0 &&
        u.input_tokens >= u.cached_input_tokens && u.output_tokens >= 0) {
      this.usage = { input: u.input_tokens - u.cached_input_tokens, cache: u.cached_input_tokens, output: u.output_tokens };
      this.activity(ts);
    }
    if (isObj(p.rate_limits) && ts) {
      this.rateLimits = {
        fiveHour: readWindow(p.rate_limits.primary, 300) ?? this.rateLimits?.fiveHour ?? null,
        weekly: readWindow(p.rate_limits.secondary, 10080) ?? this.rateLimits?.weekly ?? null,
        at: ts,
      };
      this.activity(ts);
    }
  }

  private patchChanges(id: string, changes: unknown): void {
    if (this.patches.get(id)?.resolved || !isObj(changes)) return;
    const diffs: FileDiff[] = [];
    for (const [path, change] of Object.entries(changes)) {
      if (!path || !isObj(change)) continue;
      if (change.type === 'update' && typeof change.unified_diff === 'string') {
        const dest = typeof change.move_path === 'string' && change.move_path ? change.move_path : path;
        diffs.push(fileDiff(dest, `a/${path}`, `b/${dest}`, change.unified_diff));
      } else if ((change.type === 'add' || change.type === 'delete') && typeof change.content === 'string') {
        const add = change.type === 'add';
        diffs.push(fileDiff(path, add ? '/dev/null' : `a/${path}`, add ? `b/${path}` : '/dev/null',
          wholeFileHunk(change.content, add)));
      }
    }
    this.patches.set(id, { resolved: true, diffs });
  }

  private rawPatch(patch: string): FileDiff[] {
    const lines = patch.replace(/\r\n/g, '\n').trimEnd().split('\n');
    if (lines[0] !== '*** Begin Patch' || lines[lines.length - 1] !== '*** End Patch') return [];
    const diffs: FileDiff[] = [];
    for (const change of lines.slice(1, -1).join('\n').split(/(?=^\*\*\* (?:Add|Update|Delete) File: )/m)) {
      const [header, ...body] = change.split('\n');
      const file = header.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
      if (!file) continue;
      const [, kind, path] = file;
      if (body[body.length - 1] === '') body.pop();
      if (kind === 'Add' && body.every((line) => line.startsWith('+'))) {
        const content = body.map((line) => line.slice(1)).join('\n') + (body.length ? '\n' : '');
        diffs.push(fileDiff(path, '/dev/null', `b/${path}`, wholeFileHunk(content, true)));
      } else if (kind === 'Update') {
        const move = body[0]?.match(/^\*\*\* Move to: (.+)$/);
        if (move) body.shift();
        const dest = move?.[1] ?? path;
        diffs.push(fileDiff(dest, `a/${path}`, `b/${dest}`, body.filter((line) => line !== '*** End of File').join('\n')));
      } else if (kind === 'Delete') {
        diffs.push(fileDiff(path, `a/${path}`, '/dev/null', ''));
      }
    }
    return diffs;
  }

  meta(): RolloutMeta | null { return this.session; }
  limits(): RolloutLimits | null { return this.rateLimits; }
  tokens(): Tokens | null { return this.usage; }
  model(): string | null { return this.modelName; }
  task(): string { return this.firstTask; }
  now(): string { return this.currentActivity; }
  steps(): number { return this.toolIds.size; }
  startedAt(): number { return this.session?.ts ?? this.firstEventAt; }
  lastEventAt(): number { return this.lastActivityAt; }
  finished(): 'done' | 'err' | null { return this.terminal; }
  openToolCall(): boolean { return this.open.size > 0; }
  conv(): ConvLine[] { return this.lines; }
  diffs(): FileDiff[] {
    const byPath = new Map<string, FileDiff>();
    for (const { diffs } of this.patches.values()) {
      for (const diff of diffs) {
        const prev = byPath.get(diff.path);
        byPath.set(diff.path, prev ? {
          path: diff.path,
          added: prev.added + diff.added,
          removed: prev.removed + diff.removed,
          unified: prev.unified + '\n' + diff.unified,
        } : { ...diff });
      }
    }
    return [...byPath.values()];
  }
}
