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

/** Look back this many indices when loading a standalone partial view. */
const REREAD = 5;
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

type StepSignature = Omit<AgyStepRow, 'step_payload'> & { payload_length: number | null };

function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return a === b || (a !== null && b !== null && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b));
}

function sameSignature(old: StepSignature, next: StepSignature): boolean {
  return old.step_type === next.step_type && old.status === next.status
    && old.payload_length === next.payload_length && sameBytes(old.metadata, next.metadata)
    && sameBytes(old.error_details, next.error_details);
}

interface StepState extends StepSignature {
  ts: number; hasToolCall: boolean;
  lines: { kind: ConvLine['kind']; text: string }[]; task: string; now: string;
}

const refreshSnapshot = Symbol('refreshSnapshot');
const STEP_COLUMNS = 'idx, step_type, status, metadata, error_details';
const STEP_BATCH_SIZE = 500;

/** Lines per step in seq space (a step emits at most 2). */
const SEQ_STRIDE = 4;

function lastSeq(sorted: StepState[]): number {
  for (let i = sorted.length - 1; i >= 0; i--) {
    const s = sorted[i];
    if (s.lines.length) return s.idx * SEQ_STRIDE + s.lines.length - 1;
  }
  return -1;
}

/** Whether replacing `old` with `next` changes any conv() line with seq <= top. */
function rewrites(old: StepState | undefined, next: StepState, top: number): boolean {
  const n = Math.max(old?.lines.length ?? 0, next.lines.length);
  for (let i = 0; i < n && next.idx * SEQ_STRIDE + i <= top; i++) {
    const a = old?.lines[i], b = next.lines[i];
    if (!a || !b || a.kind !== b.kind || a.text !== b.text || old!.ts !== next.ts) return true;
  }
  return false;
}

export class AgyModel implements TranscriptModel {
  private byIdx = new Map<number, StepState>();
  private cache: StepState[] | null = null;
  private _model: string | null = null;
  private _tokens: Tokens | null = null;
  private rewritten = false;

  private sorted(): StepState[] {
    return this.cache ??= [...this.byIdx.values()].sort((x, y) => x.idx - y.idx);
  }
  private last(): StepState | undefined { const s = this.sorted(); return s[s.length - 1]; }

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

  /**
   * Steps are keyed by idx: re-ingesting an updated step replaces the old one. An update can
   * change, add or remove lines whose seq is not above the last conv() seq before this call
   * (status change of an earlier step, growing AI text). Those are not appends, so they are
   * recorded for takeRewritten(). A full snapshot also invalidates steps missing from the source.
   */
  ingest(records: unknown[], full = false): void {
    this.ingestSteps(records, full ? new Map() : this.byIdx);
  }

  [refreshSnapshot](db: DatabaseSync, gen: Uint8Array[]): number {
    // SQLite can read the length of a BLOB without loading its contents.
    const signatures = db.prepare(
      `SELECT ${STEP_COLUMNS}, length(step_payload) AS payload_length FROM steps WHERE idx > -1 ORDER BY idx`,
    ).all() as unknown as StepSignature[];
    const next = new Map<number, StepState>();
    const changed: number[] = [];
    for (const signature of signatures) {
      const old = this.byIdx.get(signature.idx);
      if (old && sameSignature(old, signature)) next.set(signature.idx, old);
      else changed.push(signature.idx);
    }

    const records: AgyStepRow[] = [];
    for (let i = 0; i < changed.length; i += STEP_BATCH_SIZE) {
      const batch = changed.slice(i, i + STEP_BATCH_SIZE);
      const rows = db.prepare(
        `SELECT ${STEP_COLUMNS}, step_payload FROM steps WHERE idx IN (${batch.map(() => '?').join(', ')}) ORDER BY idx`,
      ).all(...batch) as unknown as AgyStepRow[];
      for (const row of rows) records.push(row);
    }

    this.setGen(gen);
    if (changed.length || next.size !== this.byIdx.size) this.ingestSteps(records, next);
    return signatures.at(-1)?.idx ?? -1;
  }

  private ingestSteps(records: unknown[], next: Map<number, StepState>): void {
    const top = lastSeq(this.sorted());
    for (const rec of records) {
      try {
        const st = this.step(rec as AgyStepRow);
        if (!st) continue;
        if (!this.rewritten && rewrites(this.byIdx.get(st.idx), st, top)) this.rewritten = true;
        next.set(st.idx, st);
        this.cache = null;
      } catch { /* unknown record ignored */ }
    }
    if (next !== this.byIdx) {
      if (!this.rewritten) {
        for (const [idx, old] of this.byIdx) {
          if (!next.has(idx) && old.lines.length > 0 && idx * SEQ_STRIDE <= top) {
            this.rewritten = true;
            break;
          }
        }
      }
      this.byIdx = next;
      this.cache = null;
    }
  }

  /** Clears and returns the flag for changed or removed lines at or below the old cursor. */
  takeRewritten(): boolean {
    const rewritten = this.rewritten;
    this.rewritten = false;
    return rewritten;
  }

  private step(r: AgyStepRow): StepState | null {
    if (!r || typeof r.idx !== 'number') return null;
    const meta = decode(Buffer.from(r.metadata ?? []));
    const payload = decode(Buffer.from(r.step_payload ?? []));
    const st: StepState = {
      idx: r.idx, step_type: r.step_type, status: r.status, metadata: r.metadata ?? null,
      error_details: r.error_details ?? null, payload_length: r.step_payload?.byteLength ?? null,
      ts: tsOf(meta) ?? 0, hasToolCall: false, lines: [], task: '', now: '',
    };
    const push = (kind: ConvLine['kind'], text: string) => { if (text) st.lines.push({ kind, text }); };
    switch (r.step_type) {
      case 14: {
        const text = str(get(payload, '19.2')) ?? str(get(payload, '19.3.1')) ?? '';
        if (text) st.task = oneLine(text, 200);
        push('user', text);
        break;
      }
      case 15: {
        const text = str(get(payload, '20.3')) ?? str(get(payload, '20.1')) ?? '';
        push('ai', text);
        const name = str(get(payload, '20.7.2'));
        if (name) {
          st.hasToolCall = true;
          st.now = name;
          push('tool', `${name} ${oneLine(str(get(payload, '20.7.3')) ?? '', 200)}`.trim());
        } else {
          const s = str(get(payload, '20.1'));
          if (s) st.now = oneLine(s);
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
    return st;
  }

  tokens(): Tokens | null { return this._tokens; }
  model(): string | null { return this._model; }
  task(): string { return this.sorted().find((s) => s.task)?.task ?? ''; }
  now(): string { return [...this.sorted()].reverse().find((s) => s.now)?.now ?? ''; }
  steps(): number { return this.byIdx.size; }
  startedAt(): number {
    let m = 0;
    for (const s of this.byIdx.values()) if (s.ts && (!m || s.ts < m)) m = s.ts;
    return m;
  }
  lastEventAt(): number {
    let m = 0;
    for (const s of this.byIdx.values()) if (s.ts > m) m = s.ts;
    return m;
  }
  finished(): 'done' | 'err' | null {
    const l = this.last();
    if (!l) return null;
    if (l.status === ERROR) return 'err';
    if (l.status === DONE && l.step_type === 15 && !l.hasToolCall) return 'done';
    return null;
  }
  openToolCall(): boolean {
    const l = this.last();
    if (!l) return false;
    if (l.status !== DONE && l.status !== CANCELLED && l.status !== ERROR) return true;
    return l.step_type === 15 && l.hasToolCall;
  }
  /** seq = idx * 4 + position inside the step: unique and monotonic. */
  conv(): ConvLine[] {
    return this.sorted().flatMap((s) => s.lines.map((l, i) => ({ seq: s.idx * SEQ_STRIDE + i, kind: l.kind, text: l.text, ts: s.ts })));
  }
  diffs(): FileDiff[] { return []; }
}

/** Never throws: busy/locked/missing/corrupt db -> null. */
export function readAgyConversation(dbFile: string, sinceIdx?: number, model?: AgyModel): AgyConversation | null {
  let db: DatabaseSync | null = null;
  try {
    const mtime = fs.statSync(dbFile).mtimeMs;
    db = new DatabaseSync(dbFile, { readOnly: true });
    // Keep the signature scan and payload batches on the same snapshot until close().
    if (model) db.exec('BEGIN');
    const gen = (db.prepare('SELECT data FROM gen_metadata ORDER BY idx').all() as unknown as { data: Uint8Array }[])
      .map((r) => r.data);
    const traj = db.prepare('SELECT data FROM trajectory_metadata_blob').all() as unknown as { data: Uint8Array }[];

    let cwd: string | null = null;
    for (const t of traj) {
      const m = Buffer.from(t.data).toString('utf8').match(URI_RE);
      if (m) { cwd = uriToPath(m[0]); break; }
    }
    let maxIdx: number;
    if (model) {
      maxIdx = model[refreshSnapshot](db, gen);
    } else {
      const startIdx = sinceIdx === undefined ? -1 : Math.max(0, sinceIdx - REREAD) - 1;
      const steps = db.prepare(
        `SELECT ${STEP_COLUMNS}, step_payload FROM steps WHERE idx > ? ORDER BY idx`,
      ).all(startIdx) as unknown as AgyStepRow[];
      maxIdx = Math.max(steps.at(-1)?.idx ?? -1, sinceIdx ?? -1);
      model = new AgyModel();
      model.setGen(gen);
      model.ingest(steps, sinceIdx === undefined);
    }
    return {
      cascadeId: path.basename(dbFile, '.db'),
      cwd, model, maxIdx, mtime,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** file:/// URI up to the first char that cannot be part of a URI (non-ASCII letters are kept). */
const URI_RE = /file:\/\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%¡-￼]+/;

function uriToPath(uri: string): string {
  let p = uri.replace(/^file:\/\/\//, '');
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  return p.replace(/\//g, '\\').replace(/\\+$/, '');
}
