// Child-process helper for terminalPty.test.ts: ConPTY handles keep the event loop alive, so the real
// pty runs here and this process always exits on its own (hard deadline), never inside the vitest worker.
import { loadPty } from '../../src/terminal/pty';

const deadline = setTimeout(() => {
  process.stdout.write(JSON.stringify({ error: 'timeout' }) + '\n');
  process.exit(2);
}, 10_000);

const spawn = loadPty();
if (!spawn) {
  process.stdout.write(JSON.stringify({ error: 'load failed' }) + '\n');
  process.exit(3);
}
const comspec = process.env['ComSpec'] ?? '';
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
const pty = spawn(comspec, ['/d', '/c', 'echo ad-pty-ok'], { cwd: process.cwd(), env, cols: 80, rows: 24, name: 'xterm-256color' });
let out = '';
pty.onData(d => { out += d; });
pty.onExit(e => {
  clearTimeout(deadline);
  try { pty.kill(); } catch { /* already gone */ }
  process.stdout.write(JSON.stringify({ out, exitCode: e.exitCode }) + '\n');
  process.exit(0);
});
