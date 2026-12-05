// Research probe (phase 9 Task 1): does node-pty spawn a shell in plain Node (no utilityProcess)?
// Spawns the auto shell (pwsh/powershell on PATH, else ComSpec; SHELL on POSIX), writes an echo,
// prints the output and kills the shell. Exits on its own: ConPTY handles keep the loop alive.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadPty } from '../src/terminal/pty';

function onPath(names: string[]): string | null {
  const dirs = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) for (const name of names) {
    const full = path.join(dir, name);
    if (path.isAbsolute(full) && existsSync(full)) return full;
  }
  return null;
}

function autoShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    const ps = onPath(['pwsh.exe', 'powershell.exe']);
    if (ps) return { file: ps, args: ['-NoLogo'] };
    const root = process.env['SystemRoot'] ?? process.env['windir'];
    return { file: process.env['ComSpec'] ?? (root ? path.join(root, 'System32', 'cmd.exe') : 'cmd.exe'), args: [] };
  }
  return { file: process.env['SHELL'] || '/bin/sh', args: [] };
}

const deadline = setTimeout(() => { console.log('probe-pty: timeout'); process.exit(2); }, 15_000);
const spawn = loadPty();
if (!spawn) { console.log('probe-pty: node-pty failed to load'); process.exit(3); }
const shell = autoShell();
console.log(`probe-pty: shell=${path.basename(shell.file)} args=${JSON.stringify(shell.args)}`);
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
const pty = spawn(shell.file, shell.args, { cwd: process.cwd(), env, cols: 100, rows: 30, name: 'xterm-256color' });
let out = '';
pty.onData(d => {
  out += d;
  if (out.includes('ad-pty-probe-ok') && /ad-pty-probe-ok[\s\S]*ad-pty-probe-ok/.test(out)) finish('echoed');
});
pty.onExit(e => finish(`exit ${e.exitCode}`));
setTimeout(() => pty.write('echo ad-pty-probe-ok\r'), 1500);
setTimeout(() => finish('no echo within 10 s'), 10_000);

let done = false;
function finish(reason: string): void {
  if (done) return;
  done = true;
  // Strip escape sequences and redact the user's home folder before printing.
  const home = process.env['USERPROFILE'] ?? process.env['HOME'] ?? '';
  let text = out.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g, '');
  if (home) text = text.split(home).join('<HOME>');
  console.log(`probe-pty: pid=${pty.pid} result=${reason}\n--- output ---\n${text.trim()}\n--------------`);
  try { pty.kill(); } catch { /* already gone */ }
  clearTimeout(deadline);
  setTimeout(() => process.exit(0), 200);
}
