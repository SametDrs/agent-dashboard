import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AGY_INCOMPLETE } from '../../shared/types';
import type { Limits } from '../../shared/types';

type AgyLimits = Limits['agy'];
type AgyWindows = Pick<AgyLimits, 'geminiFiveHour' | 'geminiWeekly' | 'argonWeekly'>;

const emptyWindows: AgyWindows = {
  geminiFiveHour: null,
  geminiWeekly: null,
  argonWeekly: null,
};
const minuteMs = 60_000;
const maxTimerMs = 2_147_483_647;
const execFileAsync = promisify(execFile);

export function parseAgyUsage(text: string): AgyWindows {
  const windows = { ...emptyWindows };
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const [pool, label, percent = '', reset = ''] = line.split('\t');
    if (!/^\d+(?:\.\d+)?%$/.test(percent)) continue;
    const remaining = Number(percent.slice(0, -1));
    if (remaining > 100) continue;

    const timestamp = Date.parse(reset);
    const window = {
      usedPct: 100 - remaining,
      resetsAt: Number.isFinite(timestamp) && timestamp !== 0 ? timestamp : null,
    };
    if (label === 'Weekly Limit Remaining') {
      if (pool === 'Gemini Models') windows.geminiWeekly = window;
      else if (pool.includes('Argon')) windows.argonWeekly = window;
    } else if (label === 'Five Hour Limit Remaining' && pool === 'Gemini Models') {
      windows.geminiFiveHour = window;
    }
  }
  return windows;
}

export async function runAgyUsage(signal?: AbortSignal, command = 'agy'): Promise<string> {
  const { stdout } = await execFileAsync(command, ['-p', '/usage'], {
    timeout: 30_000, windowsHide: true, shell: false, signal,
  });
  return stdout;
}

interface PollerOptions {
  run: () => Promise<string>;
  onResult: (limits: AgyLimits) => void;
  now?: () => number;
}

export class AgyUsagePoller {
  private limits: AgyLimits = { ...emptyWindows, updatedAt: null, error: null };
  private intervalMs: number | undefined;
  private onlyWhenRunning = true;
  private agyRunning = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private pending: Promise<void> | undefined;
  private hasPolled = false;
  private stopped = false;

  constructor(private readonly options: PollerOptions) {}

  configure(intervalMin: number, onlyWhenRunning: boolean): void {
    if (this.stopped) return;
    this.intervalMs = Math.min(maxTimerMs, Math.max(minuteMs, intervalMin * minuteMs || minuteMs));
    this.onlyWhenRunning = onlyWhenRunning;
    this.restartTimer();
    this.startIfEligible();
  }

  setAgyRunning(running: boolean): void {
    this.agyRunning = running;
    this.startIfEligible();
  }

  refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pending) return this.pending;

    this.hasPolled = true;
    this.restartTimer();
    this.pending = Promise.resolve().then(() => this.poll()).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private canPoll(): boolean {
    return !this.onlyWhenRunning || this.agyRunning;
  }

  private startIfEligible(): void {
    if (this.intervalMs !== undefined && !this.hasPolled && this.canPoll()) void this.refresh();
  }

  private restartTimer(): void {
    if (this.intervalMs === undefined) return;
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (this.canPoll()) void this.refresh();
    }, this.intervalMs);
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;

    let windows: AgyWindows;
    try {
      windows = parseAgyUsage(await this.options.run());
    } catch (error) {
      this.publish({ ...this.limits, error: error instanceof Error ? error.message : String(error) });
      return;
    }

    const complete = windows.geminiFiveHour !== null && windows.geminiWeekly !== null;
    this.publish({
      ...windows,
      updatedAt: complete ? (this.options.now ?? Date.now)() : this.limits.updatedAt,
      error: complete ? null : AGY_INCOMPLETE,
    });
  }

  private publish(limits: AgyLimits): void {
    if (this.stopped) return;
    this.limits = limits;
    this.options.onResult(limits);
  }
}
