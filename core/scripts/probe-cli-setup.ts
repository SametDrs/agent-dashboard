// Research probe (phase 9 Task 1): version and sign-in status commands of the three CLIs.
// Usage: tsx core/scripts/probe-cli-setup.ts <outDir>
// Runs ONLY read-only commands (--version, status, --help) through execFile without a shell and a 5 s
// timeout. Never runs install or sign-in, never reads credential or config files. Output is redacted
// (user name, home path, e-mail addresses) before it is written.
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAgyBinary, resolveClaudeBinary, resolveCodexBinary } from '../src/providers/resolveBinary';

const outDir = process.argv[2];
if (!outDir) { console.error('usage: probe-cli-setup.ts <outDir>'); process.exit(1); }
mkdirSync(outDir, { recursive: true });

const home = os.homedir();
const user = os.userInfo().username;
function redact(s: string): string {
  let t = s;
  for (const h of [home, home.split(path.sep).join('/'), home.split(path.sep).join('\\\\')]) if (h) t = t.split(h).join('<HOME>');
  t = t.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<EMAIL>');
  if (user && user.length > 1) t = t.replace(new RegExp(user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<USER>');
  // JSON status output (e.g. `claude auth status`): keep only the shape of account-identifying fields.
  try {
    const json = JSON.parse(t) as unknown;
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const keep = /^(loggedIn|authMethod|apiProvider)$/;
      for (const [k, v] of Object.entries(json)) if (!keep.test(k) && typeof v === 'string') (json as Record<string, unknown>)[k] = '<REDACTED>';
      t = JSON.stringify(json, null, 2);
    }
  } catch { /* not JSON */ }
  return t;
}

interface Result { cmd: string; exitCode: number | string | null; ms: number; stdout: string; stderr: string }
function run(file: string, args: string[]): Promise<Result> {
  const start = Date.now();
  return new Promise(resolve => {
    try {
      execFile(file, args, { timeout: 5000, windowsHide: true, maxBuffer: 1 << 20, shell: false }, (error, stdout, stderr) => {
        const e = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        const exitCode = e ? (e.killed ? 'timeout' : (e.code ?? 'error')) : 0;
        resolve({ cmd: `${path.basename(file)} ${args.join(' ')}`, exitCode, ms: Date.now() - start, stdout: redact(String(stdout)), stderr: redact(String(stderr)) });
      });
    } catch (error) {
      resolve({ cmd: `${path.basename(file)} ${args.join(' ')}`, exitCode: 'spawn-error', ms: Date.now() - start, stdout: '', stderr: redact(String(error)) });
    }
  });
}

const providers: { id: string; bin: string | null; commands: string[][] }[] = [
  { id: 'claude', bin: resolveClaudeBinary('', process.env), commands: [['--version'], ['auth', 'status'], ['--help']] },
  { id: 'codex', bin: resolveCodexBinary('', process.env), commands: [['--version'], ['login', 'status'], ['--help']] },
  { id: 'agy', bin: resolveAgyBinary('', process.env), commands: [['--version'], ['--help']] },
];

const summary: Record<string, unknown> = { date: new Date().toISOString().slice(0, 10), platform: `${process.platform}-${process.arch}` };
for (const p of providers) {
  if (!p.bin) { summary[p.id] = { resolved: false }; continue; }
  const results: Result[] = [];
  for (const args of p.commands) results.push(await run(p.bin, args));
  summary[p.id] = { resolved: true, binary: redact(p.bin), ext: path.extname(p.bin), results };
  writeFileSync(path.join(outDir, `${p.id}.json`), JSON.stringify(summary[p.id], null, 2));
}
writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
for (const p of providers) {
  const s = summary[p.id] as { resolved: boolean; results?: Result[] };
  console.log(`${p.id}: ${s.resolved ? s.results!.map(r => `[${r.cmd}] exit=${r.exitCode} ${r.ms}ms ${r.stdout.split('\n')[0]!.slice(0, 80)}`).join(' | ') : 'not found'}`);
}
