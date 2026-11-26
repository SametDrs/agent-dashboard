/*
 * agy (Antigravity CLI) conversation reader. Read-only. Findings from Step 0 discovery
 * (2026-11-26, 40 real dbs inspected read-only, only structure inspected):
 *
 * Tables: steps(idx, step_type, status, has_subtrajectory, metadata, error_details, permissions,
 *   task_details, render_info, step_payload, step_format), gen_metadata(idx, data, size),
 *   trajectory_metadata_blob(id, data), executor_metadata(idx, data).
 * steps.status: 3 = completed (by far the most common). 7 = error (error_details non-empty, field 2/3 =
 *   message text). 6 = seen only on a tool step next to errors, probably cancelled/rejected (unconfirmed).
 *   Other in-progress values were not observed in the sample, so "not 3/6/7" is treated as running.
 * steps.step_type: 14 = user input; 15 = model turn (20.1 short summary, 20.3 thinking text,
 *   20.7 = tool call {2: name, 3: JSON args}); 132 = tool execution (140.*); 101 = inter-agent message
 *   (114.1 text); 17 = unknown. Others ignored.
 * step_payload = protobuf: 1 = step_type, 4 = status, 5 = copy of metadata, then one type-specific
 *   field (19 user, 20 model, 140 tool, 114 message, ...). steps.metadata.1 = {1: epoch seconds, 2: nanos}.
 * User prompt text: step_type 14 -> payload field 19.2 (same text mirrored at 19.3.1).
 * Workspace: first file:/// URI in trajectory_metadata_blob.data.
 * gen_metadata (one row per model call): data 1.19 = model id, 1.21 = display name,
 *   1.4 = usage {2, 3, 5, 9, 10} (mirrored at 1.17.2).
 * Token mapping 2 = input (non-cached), 3 = output (incl. reasoning), 5 = cache read. Confidence:
 *   good, by internal consistency, but NOT compared against agy's own display (not available):
 *   - 3 == 9 + 10 in every call checked (so output already includes the reasoning part);
 *   - 2 + 5 of call N+1 ~ 2 of call N + 3 of call N (+ new input), i.e. 5 is the growing cached prefix,
 *     and the first call has no field 5;
 *   - cache >> input for long conversations.
 *   tokens() sums over all gen_metadata rows. If no row has 1.4 -> null.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from '../util/sqlite';
import type { ConvLine, FileDiff, Tokens } from '../../../shared/types';
import type { TranscriptModel } from './model';
import { decode, get, getAll, str, type PbField } from '../util/protobuf';

export interface AgyStepRow {
  idx: number; step_type: number; status: number;
  metadata: Uint8Array | null; error_details: Uint8Array | null; step_payload: Uint8Array | null;
}

export interface AgyConversation {
  cascadeId: string; cwd: string | null; model: TranscriptModel; maxIdx: number; mtime: number;
}

const DONE = 3, CANCELLED = 6, ERROR = 7;

function num(f: PbField | undefined): number | null {
  return f && (f.wire === 0 || f.wire === 1 || f.wire === 5) && f.int !== undefined ? Number(f.int) : null;
}
function tsOf(meta: PbField[]): number | null {
  const s = num(get(meta, '1.1'));
  if (s === null) return null;
  return s * 1000 + Math.floor((num(get(meta, '1.2')) ?? 0) / 1e6);
}
function oneLine(s: string, n = 120): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

export class AgyModel implements TranscriptModel {
  private lines: ConvLine[] = [];
  private _task = '';
  private _now = '';
  private _steps = 0;
  private _start = 0;
  private _last = 0;
  private _model: string | null = null;
  private _tokens: Tokens | null = null;
  private lastStatus: number | null = null;
  private lastType: number | null = null;
  private lastHasToolCall = false;

  setGen(rows: Uint8Array[]): void {
    let tok: Tokens | null = null;
    let model: string | null = null;
    for (const r of rows) {
      const d = decode(Buffer.from(r));
      model = str(get(d, '1.19')) ?? str(get(d, '1.21')) ?? model;
      const u = get(d, '1.4') ?? get(d, '1.17.2');
      if (!u?.children) continue;
      tok ??= { input: 0, output: 0, cache: 0 };
      tok.input += num(get(u.children, '2')) ?? 0;
      tok.output += num(get(u.children, '3')) ?? 0;
      tok.cache += num(get(u.children, '5')) ?? 0;
    }
    this._tokens = tok;
    this._model = model;
  }

  ingest(records: unknown[]): void {
    for (const rec of records) {
      try { this.step(rec as AgyStepRow); } catch { /* unknown record ignored */ }
    }
  }

  private step(r: AgyStepRow): void {
    if (!r || typeof r.idx !== 'number') return;
    const meta = decode(Buffer.from(r.metadata ?? []));
    const payload = decode(Buffer.from(r.step_payload ?? []));
    const ts = tsOf(meta) ?? 0;
    if (ts) {
      if (!this._start || ts < this._start) this._start = ts;
      if (ts > this._last) this._last = ts;
    }
    this._steps++;
    this.lastStatus = r.status;
    this.lastType = r.step_type;
    this.lastHasToolCall = false;
    const push = (kind: ConvLine['kind'], text: string) => {
      if (text) this.lines.push({ seq: r.idx, kind, text, ts });
    };
    switch (r.step_type) {
      case 14: {
        const text = str(get(payload, '19.2')) ?? str(get(payload, '19.3.1')) ?? '';
        if (!this._task && text) this._task = oneLine(text, 200);
        push('user', text);
        break;
      }
      case 15: {
        const text = str(get(payload, '20.3')) ?? str(get(payload, '20.1')) ?? '';
        push('ai', text);
        const name = str(get(payload, '20.7.2'));
        if (name) {
          this.lastHasToolCall = true;
          this._now = name;
          push('tool', `${name} ${oneLine(str(get(payload, '20.7.3')) ?? '', 200)}`.trim());
        } else {
          const s = str(get(payload, '20.1'));
          if (s) this._now = oneLine(s);
        }
        break;
      }
      case 132: {
        if (r.status === ERROR) {
          const err = decode(Buffer.from(r.error_details ?? []));
          push('out', oneLine(str(get(err, '2')) ?? 'error', 300));
        }
        break;
      }
      case 101: {
        push('sys', oneLine(str(get(payload, '114.1')) ?? '', 300));
        break;
      }
      default: break;
    }
  }

  tokens(): Tokens | null { return this._tokens; }
  model(): string | null { return this._model; }
  task(): string { return this._task; }
  now(): string { return this._now; }
  steps(): number { return this._steps; }
  startedAt(): number { return this._start; }
  lastEventAt(): number { return this._last; }
  finished(): 'done' | 'err' | null {
    if (this.lastStatus === ERROR) return 'err';
    if (this.lastStatus === DONE && this.lastType === 15 && !this.lastHasToolCall) return 'done';
    return null;
  }
  openToolCall(): boolean {
    if (this.lastStatus === null) return false;
    if (this.lastStatus !== DONE && this.lastStatus !== CANCELLED && this.lastStatus !== ERROR) return true;
    return this.lastType === 15 && this.lastHasToolCall;
  }
  conv(): ConvLine[] { return this.lines; }
  diffs(): FileDiff[] { return []; }
}

/** Never throws: busy/locked/missing/corrupt db -> null. */
export function readAgyConversation(dbFile: string, sinceIdx?: number): AgyConversation | null {
  let db: DatabaseSync | null = null;
  try {
    const mtime = fs.statSync(dbFile).mtimeMs;
    db = new DatabaseSync(dbFile, { readOnly: true });
    const steps = db.prepare(
      'SELECT idx, step_type, status, metadata, error_details, step_payload FROM steps WHERE idx > ? ORDER BY idx',
    ).all(sinceIdx ?? -1) as unknown as AgyStepRow[];
    const gen = (db.prepare('SELECT data FROM gen_metadata ORDER BY idx').all() as unknown as { data: Uint8Array }[])
      .map((r) => r.data);
    const traj = db.prepare('SELECT data FROM trajectory_metadata_blob').all() as unknown as { data: Uint8Array }[];
    const maxRow = db.prepare('SELECT MAX(idx) AS m FROM steps').get() as unknown as { m: number | null };

    let cwd: string | null = null;
    for (const t of traj) {
      const m = Buffer.from(t.data).toString('latin1').match(/file:\/\/\/([ -~]+)/);
      if (m) { cwd = uriToPath(m[0]); break; }
    }
    const model = new AgyModel();
    model.setGen(gen);
    model.ingest(steps);
    return {
      cascadeId: path.basename(dbFile, '.db'),
      cwd, model, maxIdx: maxRow?.m ?? -1, mtime,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function uriToPath(uri: string): string {
  let p = uri.replace(/^file:\/\/\//, '');
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  return p.replace(/\//g, '\\').replace(/\\+$/, '');
}
