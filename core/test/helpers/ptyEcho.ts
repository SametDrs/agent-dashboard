// Child-process helper for terminalPty.test.ts: ConPTY handles keep the event loop alive, so the real
// pty runs here and this process always exits on its own (hard deadline), never inside the vitest worker.
import { loadPty } from '../../src/terminal/pty';
import { collectPtyEcho } from './ptyEchoResult';

function report(result: object, code: number): void {
  process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(code));
}

const spawn = loadPty();
if (!spawn) {
  report({ error: 'load failed' }, 3);
} else {
  const comspec = process.env['ComSpec'] ?? '';
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
  const marker = 'ad-pty-ok';
  void collectPtyEcho(() => spawn(comspec, ['/d', '/c', `echo ${marker}`], {
    cwd: process.cwd(), env, cols: 80, rows: 24, name: 'xterm-256color',
  }), marker).then(result => {
    const code = 'error' in result ? (result.error === 'timeout' ? 2 : 4) : 0;
    report(result, code);
  });
}
