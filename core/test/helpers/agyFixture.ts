import { DatabaseSync } from '../../src/util/sqlite';

function varint(n: number | bigint): number[] {
  let v = BigInt(n);
  const out: number[] = [];
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v);
  return out;
}
export const pbInt = (no: number, v: number | bigint): number[] => [...varint(no << 3), ...varint(v)];
export const pbBytes = (no: number, b: number[] | Buffer): number[] => [...varint((no << 3) | 2), ...varint(b.length), ...b];
export const pbStr = (no: number, s: string): number[] => pbBytes(no, Buffer.from(s, 'utf8'));

const ts = (sec: number) => pbBytes(1, [...pbInt(1, sec), ...pbInt(2, 0)]);

export function userStep(text: string, sec: number) {
  return { step_type: 14, status: 3, metadata: Buffer.from(ts(sec)),
    payload: Buffer.from([...pbInt(1, 14), ...pbInt(4, 3), ...pbBytes(19, pbStr(2, text))]), err: null as Buffer | null };
}
export function aiStep(text: string, sec: number, tool?: { name: string; args: string }) {
  const body = [...pbStr(3, text), ...(tool ? pbBytes(7, [...pbStr(2, tool.name), ...pbStr(3, tool.args)]) : [])];
  return { step_type: 15, status: 3, metadata: Buffer.from(ts(sec)),
    payload: Buffer.from([...pbInt(1, 15), ...pbInt(4, 3), ...pbBytes(20, body)]), err: null as Buffer | null };
}
export function errStep(msg: string, sec: number) {
  return { step_type: 132, status: 7, metadata: Buffer.from(ts(sec)),
    payload: Buffer.from([...pbInt(1, 132), ...pbInt(4, 7)]), err: Buffer.from(pbStr(2, msg)) };
}

export function genRow(model: string, input: number, output: number, cache: number): Buffer {
  const usage = [...pbInt(1, 1), ...pbInt(2, input), ...pbInt(3, output), ...(cache ? pbInt(5, cache) : [])];
  return Buffer.from([...pbBytes(1, [...pbBytes(4, usage), ...pbStr(19, model), ...pbStr(21, 'Gemini Test')])]);
}

export interface FixtureStep { step_type: number; status: number; metadata: Buffer; payload: Buffer; err: Buffer | null }

export function buildAgyDb(file: string, opts: { steps: FixtureStep[]; gen: Buffer[]; workspaceUri: string }): void {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory numeric,
    metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER);
    CREATE TABLE gen_metadata(idx INTEGER, data BLOB, size INTEGER);
    CREATE TABLE trajectory_metadata_blob(id TEXT, data BLOB);
    CREATE TABLE executor_metadata(idx INTEGER, data BLOB);`);
  const s = db.prepare('INSERT INTO steps(idx, step_type, status, metadata, error_details, step_payload) VALUES (?,?,?,?,?,?)');
  opts.steps.forEach((st, i) => s.run(i, st.step_type, st.status, st.metadata, st.err, st.payload));
  const g = db.prepare('INSERT INTO gen_metadata(idx, data, size) VALUES (?,?,?)');
  opts.gen.forEach((d, i) => g.run(i, d, d.length));
  db.prepare('INSERT INTO trajectory_metadata_blob(id, data) VALUES (?,?)')
    .run('main', Buffer.from([0x0a, opts.workspaceUri.length, ...Buffer.from(opts.workspaceUri)]));
  db.close();
}
