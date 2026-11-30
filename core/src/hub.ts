import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { ConvLine, ServerMsg, ServerSettings } from '../../shared/types';
import { AgyUsagePoller, runAgyUsage } from './agyUsage';
import { installBridge, uninstallBridge } from './bridge/statusline';
import { DailyTokens } from './daily';
import { openAppDb, type AppDb } from './db';
import { paths, type Paths } from './paths';
import { bridgeBackupPath } from './process/recoverBridge';
import { loadSettings, parseSettings, saveSettings } from './settings';
import { Store } from './store';
import { DashboardWatcher, localDay } from './watcher';

export interface CoreClient {
  send(msg: ServerMsg): void;
  onMessage(cb: (msg: unknown) => void): void;
  onClose(cb: () => void): void;
  /** Releases the transport; must not throw for an already closed client. */
  close(): void;
}
export interface HubOptions { home: string; dataDir: string }

const pageSize = 500;
const maxSubscriptions = 64;

function lowerBound(lines: ConvLine[], seq: number) {
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (lines[mid].seq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Transport-agnostic core: any number of CoreClients, no sockets, no Electron. */
export class CoreHub {
  readonly store: Store;
  private readonly home: string;
  private readonly dataDir: string;
  private readonly roots: Paths;
  private readonly backup: string;
  private readonly abort = new AbortController();
  private readonly subscriptions = new Map<CoreClient, Map<string, number>>();
  private ready = false;
  private owner = false;
  /** The bridge state the user asked for; settings.statuslineBridge turns true only once installed. */
  private bridgeWanted = false;
  private db: AppDb | undefined;
  private daily: DailyTokens | undefined;
  private watcher: DashboardWatcher | undefined;
  private poller: AgyUsagePoller | undefined;
  private tick: NodeJS.Timeout | undefined;
  private settings: ServerSettings | undefined;
  private bridgeOps: Promise<void> = Promise.resolve();
  private starting: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private readonly broadcast = (message: ServerMsg) => {
    if (!this.ready) return;
    for (const client of [...this.subscriptions.keys()]) this.send(client, message);
  };

  constructor(opts: HubOptions) {
    this.home = path.resolve(opts.home);
    this.dataDir = opts.dataDir;
    this.roots = paths(this.home);
    this.backup = bridgeBackupPath(this.dataDir);
    this.store = new Store(() => this.daily?.last7(localDay(Date.now())) ?? []);
  }

  /** Loads settings, starts the watcher, the agy poller and the 5 s tick. */
  start(signal?: AbortSignal): Promise<void> {
    return this.starting ??= this.initialize(signal);
  }

  attach(client: CoreClient): void {
    if (this.stopping) { this.close(client); return; }
    const cursors = new Map<string, number>();
    this.subscriptions.set(client, cursors);
    client.onClose(() => { this.subscriptions.delete(client); });
    client.onMessage(msg => {
      if (!this.ready || !this.subscriptions.has(client)) return;
      try { this.receive(client, cursors, msg); }
      catch (error) {
        if (!(error instanceof RangeError)) console.error('CoreHub:', error);
      }
    });
    if (this.ready) this.send(client, this.store.snapshot());
  }

  clientCount(): number { return this.subscriptions.size; }

  /** Stops watcher, poller and tick, restores the bridge if owned. Idempotent. */
  stop(): Promise<void> {
    return this.stopping ??= this.dispose();
  }

  private send(client: CoreClient, message: ServerMsg) {
    try { client.send(message); }
    catch {
      this.subscriptions.delete(client);
      this.close(client);
    }
  }

  private close(client: CoreClient) {
    try { client.close(); } catch { /* already closed */ }
  }

  /** Persists and broadcasts settings. */
  private applySettings(next: ServerSettings) {
    saveSettings(this.db!, next);
    this.settings = next;
    this.store.applySettings(next);
    this.store.tick(Date.now());
    this.configure();
  }

  private page(client: CoreClient, targetId: string, lines: ConvLine[], beforeSeq?: number, requestId?: number) {
    const older = beforeSeq !== undefined;
    const end = older ? lowerBound(lines, beforeSeq) : lines.length;
    const start = Math.max(0, end - pageSize);
    // Without beforeSeq this is the latest page and replaces the client's view (reset).
    this.send(client, { type: 'conv', targetId, lines: lines.slice(start, end), older, reset: !older, hasMore: start > 0, requestId });
  }

  private stream = (targetId: string, reset: boolean) => {
    if (!this.ready) return;
    const target = this.watcher?.targets.get(targetId);
    if (!target) return;
    let lines: ConvLine[] | undefined;
    let files: ReturnType<typeof target.model.diffs> | undefined;
    for (const [client, cursors] of [...this.subscriptions]) {
      const seq = cursors.get(targetId);
      if (seq === undefined) continue;
      lines ??= target.model.conv();
      // reset: the transcript was replaced or lines at or below the cursor changed in place.
      if (reset) this.page(client, targetId, lines);
      else {
        const first = lowerBound(lines, seq + 1);
        for (let i = first; i < lines.length; i += pageSize) {
          this.send(client, { type: 'conv', targetId, lines: lines.slice(i, i + pageSize), older: false, reset: false, hasMore: i > 0 });
        }
      }
      cursors.set(targetId, lines.at(-1)?.seq ?? -1);
      files ??= target.model.diffs();
      this.send(client, { type: 'diff', targetId, files });
    }
  };

  private configure() {
    const settings = this.settings!;
    this.poller?.configure(settings.agyIntervalMin, settings.agyOnlyWhenRunning);
    this.poller?.setAgyRunning(this.watcher?.agyRunning(settings.stuckMinutes) ?? false);
  }

  /**
   * Bridge changes run one at a time so enable/disable/stop never interleave. The desired
   * state is read inside the queued op, so a queued op always acts on the latest request.
   */
  private syncBridge() {
    this.bridgeOps = this.bridgeOps.then(async () => {
      if (this.stopping) return; // dispose() restores the bridge itself.
      if (this.bridgeWanted) {
        if (!this.owner) {
          let error: unknown;
          try {
            this.owner = (await installBridge(this.roots.statuslinePs1, this.roots.claudeStatuslineDir, this.backup)).owner;
            // A live foreign lock (another instance, `npm run unbridge`): nothing was installed.
            if (!this.owner) error = new Error('the statusline bridge is owned by another process');
          } catch (caught) { error = caught; }
          if (error !== undefined) {
            console.error('statusline bridge:', error);
            this.bridgeWanted = false;
            // Re-broadcast so a UI that optimistically showed the switch on shows it off.
            if (!this.stopping) this.applySettings({ ...this.settings!, statuslineBridge: false });
            return;
          }
        }
        if (this.owner && this.bridgeWanted && !this.stopping && !this.settings!.statuslineBridge) {
          this.applySettings({ ...this.settings!, statuslineBridge: true });
        }
      } else if (!this.bridgeWanted && this.owner) {
        await uninstallBridge(this.roots.statuslinePs1, this.backup);
        // Only now: if the restore failed, ownership stays so dispose() retries it.
        this.owner = false;
      }
    }).catch(error => { console.error('statusline bridge:', error); });
  }

  private receive(client: CoreClient, cursors: Map<string, number>, msg: unknown) {
    if (!msg || typeof msg !== 'object' || !('type' in msg)) return;
    if (msg.type === 'refreshAgy') {
      void this.poller?.refresh().catch(error => console.error('agy:', error));
    } else if (msg.type === 'settings' && 'settings' in msg) {
      const next = parseSettings(msg.settings, 'reject');
      this.bridgeWanted = next.statuslineBridge;
      // Enabling is persisted only after installBridge succeeds (see syncBridge); disabling at once.
      this.applySettings({ ...next, statuslineBridge: next.statuslineBridge && this.settings!.statuslineBridge });
      this.syncBridge();
    } else if ('targetId' in msg && typeof msg.targetId === 'string') {
      const id = msg.targetId;
      if (msg.type === 'unsubscribe') { cursors.delete(id); return; }
      const target = this.watcher?.targets.get(id);
      if (msg.type === 'subscribe') {
        if (!cursors.has(id) && cursors.size >= maxSubscriptions) return;
        const lines = target?.model.conv() ?? [];
        cursors.set(id, lines.at(-1)?.seq ?? -1);
        this.page(client, id, lines);
        this.send(client, { type: 'diff', targetId: id, files: target?.model.diffs() ?? [] });
      } else if (msg.type === 'older' && 'beforeSeq' in msg &&
          typeof msg.beforeSeq === 'number' && Number.isSafeInteger(msg.beforeSeq)) {
        this.page(client, id, target?.model.conv() ?? [], msg.beforeSeq,
          'requestId' in msg && Number.isSafeInteger(msg.requestId) ? msg.requestId as number : undefined);
      }
    }
  }

  private async initialize(external?: AbortSignal) {
    const signal = external ? AbortSignal.any([external, this.abort.signal]) : this.abort.signal;
    mkdirSync(this.dataDir, { recursive: true });
    this.db = openAppDb(this.dataDir);
    this.settings = loadSettings(this.db);
    this.bridgeWanted = this.settings.statuslineBridge;
    this.store.applySettings(this.settings);
    this.daily = new DailyTokens(path.join(this.dataDir, 'daily-tokens.json'));
    this.watcher = new DashboardWatcher(this.roots, this.home, this.store, this.daily, this.stream);
    await this.watcher.start(signal);
    signal.throwIfAborted();
    const sources = this.watcher;
    this.poller = new AgyUsagePoller({ run: () => runAgyUsage(signal), onResult: agy => this.store.setLimits({ agy }) });
    this.configure();
    this.tick = setInterval(() => {
      this.store.tick(Date.now());
      sources.publishDaily();
      this.poller?.setAgyRunning(sources.agyRunning(this.settings!.stuckMinutes));
    }, 5000);
    this.store.on('msg', this.broadcast);
    this.ready = true;
    const snapshot = this.store.snapshot();
    for (const client of [...this.subscriptions.keys()]) this.send(client, snapshot);
    this.syncBridge();
  }

  private async dispose() {
    this.ready = false;
    this.abort.abort();
    await this.starting?.catch(() => {});
    const errors: unknown[] = [];
    const attempt = async (fn: () => unknown) => {
      try { await fn(); } catch (error) { errors.push(error); }
    };
    clearInterval(this.tick);
    this.store.off('msg', this.broadcast);
    // Restore the user's statusline first, once any pending install has finished.
    await this.bridgeOps;
    if (this.owner) {
      this.owner = false;
      await attempt(() => uninstallBridge(this.roots.statuslinePs1, this.backup));
    }
    await attempt(() => this.poller?.stop());
    await attempt(() => this.watcher?.close());
    await attempt(() => this.daily?.save());
    await attempt(() => this.db?.close());
    for (const client of [...this.subscriptions.keys()]) this.close(client);
    this.subscriptions.clear();
    if (errors.length) throw new AggregateError(errors, 'CoreHub shutdown failed');
  }
}
