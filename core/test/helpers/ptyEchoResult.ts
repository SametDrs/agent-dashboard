import type { PtyProcess } from '../../src/terminal/pty';

type PtyEchoResult = { out: string; exitCode: number } | { error: string };

export function collectPtyEcho(spawn: () => PtyProcess, marker: string): Promise<PtyEchoResult> {
  let pty: PtyProcess;
  try {
    pty = spawn();
  } catch {
    return Promise.resolve({ error: 'spawn failed' });
  }

  return new Promise(resolve => {
    let out = '';
    let exitCode: number | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => finish({ error: 'timeout' }), 10_000);

    function finish(result: PtyEchoResult) {
      clearTimeout(deadline);
      clearTimeout(drainTimer);
      dataSubscription.dispose();
      exitSubscription.dispose();
      try { pty.kill(); } catch { /* already gone */ }
      resolve(result);
    }

    const dataSubscription = pty.onData(data => {
      out += data;
      if (exitCode !== undefined && out.includes(marker)) finish({ out, exitCode });
    });
    const exitSubscription = pty.onExit(event => {
      exitCode = event.exitCode;
      if (out.includes(marker)) finish({ out, exitCode });
      // ConPTY can deliver its last output after the exit event.
      else drainTimer = setTimeout(() => finish({ out, exitCode: event.exitCode }), 150);
    });
  });
}
