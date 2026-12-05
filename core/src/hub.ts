import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { AgentRunView, ChatItem, ConvLine, CtlError, LayoutReplyMsg, LayoutStorageError, OfficeReplyMsg, Provider, ProviderInfo, RoleView, ServerMsg, ServerSettings, TerminalReplyMsg, Workspace } from '../../shared/types';
import { AgyUsagePoller, runAgyUsage } from './agyUsage';
import { installBridge, uninstallBridge } from './bridge/statusline';
import { DailyTokens } from './daily';
import { openAppDb, type AppDb } from './db';
import { createLayoutRepo, LayoutError, type LayoutRepo } from './layouts/repo';
import { createOfficeLayoutRepo, OfficeLayoutError, type OfficeLayoutRepo } from './office/repo';
import { createWorktreeSessionLinker } from './linking';
import { startSessionMcpServer, type SessionMcpServer } from './mcp/server';
import { registerAgentTools } from './mcp/tools';
import { createModelCatalog, type ModelCatalog } from './models/catalog';
import { probeModels } from './models/probe';
import { paths, type Paths } from './paths';
import { bridgeBackupPath } from './process/recoverBridge';
import { createAgyAdapter } from './providers/agy/adapter';
import { copyCapabilities, KNOWN_EFFORTS, PROVIDER_CAPABILITIES } from './providers/capabilities';
import { cleanClaudeMcpConfigs, createClaudeAdapter } from './providers/claude/adapter';
import { createCodexAdapter } from './providers/codex/adapter';
import { binarySearchPath, resolveAgyBinary, resolveClaudeBinary, resolveCodexBinary } from './providers/resolveBinary';
import type { ProviderAdapter } from './providers/types';
import { rolePolicy } from './roles/policy';
import { createRoleRepo, RoleError, type RoleRepo } from './roles/repo';
import { createAgentRepo } from './sessions/agentRepo';
import { isCtlType, isRequestId, parseCtlMsg, parseTermMsg, type CtlClientMsg, type TermClientMsg } from './sessions/clientMsg';
import { SessionManager, type CtlFailure } from './sessions/manager';
import { createSessionRepo } from './sessions/repo';
import { loadSettings, parseSettings, saveSettings } from './settings';
import { Store } from './store';
import { createTerminalManager, type TerminalManager } from './terminal/manager';
import { loadPty } from './terminal/pty';
import { resolveShell, scrubTerminalEnv } from './terminal/shell';
import { installLaunch, loginLaunch } from './onboarding/cliSetup';
import { detectAll, runProbe, type Run as ProbeRun } from './onboarding/detect';
import { readRegistryPath, refreshSearchEnv, type RegistryPathReader } from './onboarding/searchPath';
import type { CliStatus } from '../../shared/types';
import type { TermLaunch, TermMeta } from './terminal/manager';
import { DashboardWatcher, localDay } from './watcher';
import { existingWorkspacePath, normalizeWorkspacePath } from './workspaces/path';
import { createWorkspaceRepo, type WorkspaceRepo } from './workspaces/repo';

export interface CoreClient {
  send(msg: ServerMsg): void;
  onMessage(cb: (msg: unknown) => void): void;
  onClose(cb: () => void): void;
  /** Releases the transport; must not throw for an already closed client. */
  close(): void;
}
export interface HubOptions {
  skipOnboarding?: boolean;
  home: string;
  dataDir: string;
  /** Fixed Claude command (`[command, ...prefixArgs]`), e2e only; otherwise resolved from settings.claudePath. */
  claudeCommand?: string[];
  /** Fixed Codex / agy commands, e2e only. Kept for their adapters (phase 3 Tasks 5 and 6); unused until then. */
  codexCommand?: string[];
  agyCommand?: string[];
  /** Test seams for CLI detection: the probe runner and the registry PATH reader. `registryPath: false` (E2E) skips the registry PATH refresh. */
  setup?: { run?: ProbeRun; readRegistryPath?: RegistryPathReader; registryPath?: boolean };
}

const PROVIDERS: readonly Provider[] = ['claude', 'codex', 'agy'];
const resolveProviderBinary = {
  claude: (configured: string, env: NodeJS.ProcessEnv) => resolveClaudeBinary(configured, env),
  codex: (configured: string, env: NodeJS.ProcessEnv) => resolveCodexBinary(configured, env),
  agy: (configured: string, env: NodeJS.ProcessEnv) => resolveAgyBinary(configured, env),
};

const pageSize = 500;
const maxSubscriptions = 64;
const recentFolderLimit = 10;
const worktreePublicationMs = 100;
/** Terminals one client receives output for at a time. */
const maxTermAttachments = 8;
type WorkspaceCommand = Extract<CtlClientMsg, { type: `ctlWorkspace${string}` | 'ctlHistoryResume' }>;
type ModelListCommand = Extract<CtlClientMsg, { type: 'ctlModelList' }>;
type RoleCommand = Extract<CtlClientMsg, { type: 'ctlRoleList' | 'ctlRoleSave' | 'ctlRoleDelete' }>;
type LayoutCommand = Extract<CtlClientMsg, { type: `ctlLayout${string}` }>;
type OfficeCommand = Extract<CtlClientMsg, { type: `ctlOffice${string}` }>;
type TermOpenCommand = Extract<CtlClientMsg, { type: 'ctlTermOpen' }>;
type Snapshot = Extract<ServerMsg, { type: 'snapshot' }>;

function lowerBound(lines: ConvLine[], seq: number) {
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (lines[mid].seq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Core client messages are transport-agnostic. Provider tools use the local MCP listener. */
export class CoreHub {
  readonly store: Store;
  private readonly home: string;
  private readonly skipOnboarding: boolean;
  private detecting?: Promise<CliStatus[]>;
  private readonly probeRun: ProbeRun;
  private readonly readRegistryPath: RegistryPathReader;
  /** process.env, or a copy whose PATH also has the registry entries read at the last detection. */
  private searchEnv: NodeJS.ProcessEnv = process.env;
  private readonly dataDir: string;
  private readonly claudeMcpTempDir: string;
  private readonly roots: Paths;
  private readonly backup: string;
  private readonly abort = new AbortController();
  private signal = this.abort.signal;
  private readonly subscriptions = new Map<CoreClient, Map<string, number>>();
  /** Per client: subscribed controlled session id -> last chat seq sent. */
  private readonly chatCursors = new WeakMap<CoreClient, Map<string, number>>();
  /** Per client: attached terminal ids (output goes only to these clients). */
  private readonly termAttachments = new Map<CoreClient, Set<string>>();
  /** Created on the first terminal open, so node-pty loads only when a terminal is used. */
  private terminals: TerminalManager | undefined;
  private terminalsAvailable = false;
  private readonly claudeCommand: string[] | undefined;
  /** Fixed e2e commands of the Codex and agy adapters (`--codex-command`, `--agy-command`). */
  readonly fixedCommands: Readonly<Partial<Record<'codex' | 'agy', readonly string[]>>>;
  private readonly binaries = new Map<Provider, { configured: string; searchPath: string; binary: string | null }>();
  private fixedClaude: ProviderAdapter | undefined;
  private codex: { command: string; adapter: ProviderAdapter } | undefined;
  private fixedAgy: ProviderAdapter | undefined;
  private manager: SessionManager | undefined;
  private catalog: ModelCatalog | undefined;
  private mcp: SessionMcpServer | undefined;
  private ready = false;
  private owner = false;
  /** The bridge state the user asked for; settings.statuslineBridge turns true only once installed. */
  private bridgeWanted = false;
  private db: AppDb | undefined;
  private workspaces: WorkspaceRepo | undefined;
  private readonly worktreeRunPaths = new Map<string, string>();
  private linkWorktreeSession = createWorktreeSessionLinker([]);
  private readonly pendingWorktreeAvailability = new Set<string>();
  private worktreePublicationTimer: NodeJS.Timeout | undefined;
  private roles: RoleRepo | undefined;
  private layouts: LayoutRepo | undefined;
  private officeLayouts: OfficeLayoutRepo | undefined;
  private daily: DailyTokens | undefined;
  private watcher: DashboardWatcher | undefined;
  private agyPolling: { poller: AgyUsagePoller; abort: AbortController } | undefined;
  private tick: NodeJS.Timeout | undefined;
  private settings: ServerSettings | undefined;
  private bridgeOps: Promise<void> = Promise.resolve();
  private starting: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private readonly broadcast = (message: ServerMsg) => {
    if (!this.ready) return;
    for (const client of [...this.subscriptions.keys()]) {
      if (!this.ready) return;
      this.send(client, message);
    }
  };

  private readonly publishStoreMessage = (message: ServerMsg) => {
    if (message.type === 'session') {
      this.broadcast({ type: 'session', session: this.linkWorktreeSession(message.session) });
    } else if (message.type === 'snapshot') {
      this.broadcast(this.linkSnapshotSessions(message));
    } else this.broadcast(message);
  };

  constructor(opts: HubOptions) {
    this.skipOnboarding = opts.skipOnboarding === true;
    this.probeRun = opts.setup?.run ?? runProbe;
    this.readRegistryPath = opts.setup?.registryPath === false ? async () => []
      : opts.setup?.readRegistryPath ?? (signal => readRegistryPath(process.env, signal));
    this.home = path.resolve(opts.home);
    this.dataDir = opts.dataDir;
    this.claudeMcpTempDir = path.resolve(this.dataDir, 'tmp', 'claude-mcp');
    this.roots = paths(this.home);
    this.backup = bridgeBackupPath(this.dataDir);
    // An empty command means "not fixed": the binary is resolved from settings.
    this.claudeCommand = opts.claudeCommand && opts.claudeCommand.length > 0 ? opts.claudeCommand.slice() : undefined;
    this.fixedCommands = {
      ...(opts.codexCommand && opts.codexCommand.length > 0 ? { codex: opts.codexCommand.slice() } : {}),
      ...(opts.agyCommand && opts.agyCommand.length > 0 ? { agy: opts.agyCommand.slice() } : {}),
    };
    this.store = new Store(
      () => this.daily?.last7(localDay(Date.now())) ?? [], () => this.manager?.list() ?? [], () => this.providerInfos(),
      () => this.listWorkspaces(true), providers => this.roleViews(providers),
      () => this.manager?.listAgentRuns() ?? [],
      () => this.layouts?.list() ?? [], () => this.layouts?.getCurrentState() ?? { currentLayout: null, currentLayoutCorrupt: false },
    );
  }

  /** Loads settings, starts the watcher, the agy poller and the 5 s tick. */
  start(signal?: AbortSignal): Promise<void> {
    if (this.stopping && !this.starting) return Promise.reject(this.abort.signal.reason);
    return this.starting ??= this.initialize(signal);
  }

  attach(client: CoreClient): void {
    if (this.stopping) { this.close(client); return; }
    const cursors = new Map<string, number>();
    this.subscriptions.set(client, cursors);
    this.chatCursors.set(client, new Map());
    // Detaching or disconnecting never stops a terminal.
    client.onClose(() => { this.subscriptions.delete(client); this.termAttachments.delete(client); });
    client.onMessage(msg => {
      if (!this.ready || !this.subscriptions.has(client)) return;
      try { this.receive(client, cursors, msg); }
      catch (error) {
        if (!(error instanceof RangeError)) console.error('CoreHub:', error);
      }
    });
    if (this.ready) this.send(client, this.snapshot());
  }

  private snapshot(): Snapshot {
    return this.linkSnapshotSessions(this.store.snapshot());
  }

  private linkSnapshotSessions(snapshot: Snapshot): Snapshot {
    return { ...snapshot, sessions: snapshot.sessions.map(this.linkWorktreeSession), terminals: this.terminals?.list() ?? [] };
  }

  private rebuildWorktreeSessionLinker(): void {
    this.linkWorktreeSession = createWorktreeSessionLinker(
      Array.from(this.worktreeRunPaths, ([id, path]) => ({ id, path })),
    );
  }

  private publishAgentRun(agent: AgentRunView, worktreePath: string | null): void {
    const previousLinker = this.linkWorktreeSession;
    const pathChanged = (this.worktreeRunPaths.get(agent.id) ?? null) !== worktreePath;
    if (pathChanged) {
      if (worktreePath) this.worktreeRunPaths.set(agent.id, worktreePath);
      else this.worktreeRunPaths.delete(agent.id);
      this.rebuildWorktreeSessionLinker();
    }
    this.broadcast({ type: 'agentRun', agent });
    if (!pathChanged || !this.ready) return;
    for (const session of this.store.snapshot().sessions) {
      const linked = this.linkWorktreeSession(session);
      if (linked.agentRunId !== previousLinker(session).agentRunId) {
        this.broadcast({ type: 'session', session: linked });
      }
    }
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
      this.termAttachments.delete(client);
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
    this.manager?.setEnabledProviders(next.enabledProviders);
    this.configureAgyPolling();
    this.store.applySettings(next);
    this.store.tick(Date.now());
    this.publishProviders();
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

  private configureAgyPolling() {
    const settings = this.settings!;
    if (!settings.enabledProviders.agy || this.signal.aborted) {
      this.stopAgyPolling();
      return;
    }
    if (!this.agyPolling) {
      const abort = new AbortController();
      const signal = AbortSignal.any([this.signal, abort.signal]);
      const poller = new AgyUsagePoller({
        run: () => {
          const command = this.providerBinary('agy');
          if (!command) throw new Error('agy CLI not found');
          return runAgyUsage(signal, command);
        },
        onResult: agy => this.store.setLimits({ agy }),
      });
      this.agyPolling = { poller, abort };
    }
    const { poller } = this.agyPolling;
    poller.setAgyRunning(this.watcher?.agyRunning(settings.stuckMinutes) ?? false);
    poller.configure(settings.agyIntervalMin, settings.agyOnlyWhenRunning);
  }

  private stopAgyPolling(): void {
    const polling = this.agyPolling;
    this.agyPolling = undefined;
    polling?.poller.stop();
    polling?.abort.abort();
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

  private refreshProviderBinaries(): void {
    this.binaries.clear();
    this.publishProviders();
  }

  private publishProviders(): void {
    const providers = this.providerInfos();
    this.broadcast({ type: 'providers', providers });
    this.broadcast({ type: 'roles', roles: this.roleViews(providers) });
  }

  private providerBinary(provider: Provider): string | null {
    if (!this.settings) return null;
    const configured = this.settings[`${provider}Path`];
    const searchPath = JSON.stringify(binarySearchPath(this.searchEnv));
    const cached = this.binaries.get(provider);
    if (cached?.configured === configured && cached.searchPath === searchPath) return cached.binary;
    const binary = resolveProviderBinary[provider](configured, this.searchEnv);
    this.binaries.set(provider, { configured, searchPath, binary });
    return binary;
  }

  private providerCommand(provider: Provider) {
    const fixed = provider === 'claude' ? this.claudeCommand : this.fixedCommands[provider];
    const command = fixed?.[0] ?? this.providerBinary(provider);
    return command ? { command, prefixArgs: fixed?.slice(1) ?? [] } : null;
  }

  private setupCommand(provider: Provider): string[] | null {
    const resolved = this.providerCommand(provider);
    return resolved ? [resolved.command, ...resolved.prefixArgs] : null;
  }

  private detectSetup(): Promise<CliStatus[]> {
    if (!this.detecting) {
      this.detecting = (async () => {
        const signal = this.abort.signal;
        const commands = () => PROVIDERS.map(provider => this.providerCommand(provider)?.command ?? null);
        const before = commands();
        // Installers update the registry PATH (Windows) and the filesystem, not this process's PATH.
        this.searchEnv = await refreshSearchEnv(process.env, this.readRegistryPath, signal);
        signal.throwIfAborted();
        this.binaries.clear();
        const setup = await detectAll(PROVIDERS.map(provider => ({ provider, command: this.setupCommand(provider) })),
          { run: this.probeRun, signal });
        signal.throwIfAborted();
        if (commands().some((command, index) => command !== before[index])) this.publishProviders();
        return setup;
      })().finally(() => { this.detecting = undefined; });
    }
    return this.detecting;
  }

  /** The Claude adapter for a create/resume: the fixed e2e command, else the binary from settings (null = not found). */
  private claudeAdapter(): ProviderAdapter | null {
    const command = this.providerCommand('claude');
    if (!command) return null;
    const options = { mcpTempDir: this.claudeMcpTempDir };
    if (this.claudeCommand) {
      return this.fixedClaude ??= createClaudeAdapter(command, options);
    }
    return createClaudeAdapter(command, options);
  }

  private codexAdapter(): ProviderAdapter | null {
    const resolved = this.providerCommand('codex');
    if (!resolved) return null;
    const { command } = resolved;
    if (this.codex?.command !== command) {
      const adapter = createCodexAdapter(resolved, () => {
        if (this.codex?.adapter === adapter) this.publishProviders();
      });
      this.codex = { command, adapter };
    }
    return this.codex.adapter;
  }

  /** The agy adapter for a create/resume: the fixed e2e command, else the binary from settings (null = not found). */
  private agyAdapter(): ProviderAdapter | null {
    const command = this.providerCommand('agy');
    if (!command) return null;
    if (this.fixedCommands.agy) {
      return this.fixedAgy ??= createAgyAdapter(command);
    }
    return createAgyAdapter(command);
  }

  /** The adapter for a launch, when the provider is enabled and its binary resolves. */
  private adapterFor(provider: Provider): ProviderAdapter | null {
    if (!this.settings?.enabledProviders[provider]) return null;
    if (provider === 'claude') return this.claudeAdapter();
    if (provider === 'codex') return this.codexAdapter();
    if (provider === 'agy') return this.agyAdapter();
    return null;
  }

  /** Every provider in a fixed order, with current availability. */
  private providerInfos(): ProviderInfo[] {
    return PROVIDERS.map(provider => {
      let command: string | null = null;
      try {
        command = this.providerCommand(provider)?.command ?? null;
      } catch (error) {
        console.error(`CoreHub: ${provider} lookup failed:`, error);
      }
      const adapter = provider === 'codex' && this.codex?.command === command ? this.codex.adapter : undefined;
      return {
        provider, enabled: this.settings?.enabledProviders[provider] ?? true, available: command !== null,
        efforts: [...(adapter?.efforts ?? KNOWN_EFFORTS[provider])],
        capabilities: copyCapabilities(adapter?.capabilities ?? PROVIDER_CAPABILITIES[provider]),
      };
    });
  }

  private roleViews(providers = this.providerInfos()): RoleView[] {
    return this.roles?.list().map((role): RoleView => {
      const provider = providers.find(info => info.provider === role.provider);
      let inactiveReason: RoleView['inactiveReason'] = null;
      if (provider?.enabled === false) inactiveReason = 'provider-disabled';
      else if (!provider?.available) inactiveReason = 'cli-not-found';
      else {
        const policy = rolePolicy(role, provider);
        if (!policy.ok || (role.effort !== null && !provider.efforts.includes(role.effort))) inactiveReason = 'unsupported-role-policy';
      }
      return { ...role, inactiveReason };
    }) ?? [];
  }

  /** Appended chat items go to the clients subscribed to the session, past each client's cursor. */
  private pushChat = (sessionId: string, items: ChatItem[]) => {
    if (!this.ready) return;
    for (const client of [...this.subscriptions.keys()]) {
      const chats = this.chatCursors.get(client);
      const cursor = chats?.get(sessionId);
      if (chats === undefined || cursor === undefined) continue;
      const fresh = items.filter(item => item.seq > cursor);
      if (fresh.length === 0) continue;
      chats.set(sessionId, fresh[fresh.length - 1].seq);
      this.send(client, { type: 'chat', sessionId, items: fresh, reset: false, older: false, hasMore: false });
    }
  };

  private pushDelta = (sessionId: string, text: string) => {
    if (!this.ready) return;
    for (const client of [...this.subscriptions.keys()]) {
      if (this.chatCursors.get(client)?.has(sessionId)) this.send(client, { type: 'chatDelta', sessionId, text });
    }
  };

  private listWorkspaces(checkUnknown = false): Workspace[] {
    return this.workspaces?.list().map(workspace => {
      const available = this.manager?.cachedWorktreeAvailability(workspace.path);
      if (available !== undefined) return { ...workspace, worktreeAvailable: available };
      if (checkUnknown && !workspace.archived) void this.manager?.checkWorktreeAvailability(workspace.path);
      return workspace;
    }) ?? [];
  }

  private publishWorkspaces = () => {
    if (this.ready) this.broadcast({ type: 'workspaces', workspaces: this.listWorkspaces(true) });
  };

  private publishWorktreeAvailability = (workspaceKey: string) => {
    if (!this.ready) return;
    this.pendingWorktreeAvailability.add(workspaceKey);
    this.worktreePublicationTimer ??= setTimeout(() => {
      this.worktreePublicationTimer = undefined;
      const changed = new Set(this.pendingWorktreeAvailability);
      this.pendingWorktreeAvailability.clear();
      if (!this.ready) return;
      try {
        const workspaces = this.listWorkspaces();
        if (workspaces.some(workspace => !workspace.archived && changed.has(normalizeWorkspacePath(workspace.path)?.key ?? ''))) {
          this.broadcast({ type: 'workspaces', workspaces });
        }
      } catch (error) {
        console.error('CoreHub: worktree availability publication failed:', error);
      }
    }, worktreePublicationMs);
  };

  private async modelListReply(msg: ModelListCommand): Promise<Extract<ServerMsg, { type: 'ctlReply' }>> {
    const { provider, requestId } = msg;
    const reply = { type: 'ctlReply', requestId } as const;
    if (!this.settings?.enabledProviders[provider]) return { ...reply, ok: false, error: 'unsupported' };
    try {
      const { models, source, at, binaryMissing } = await this.catalog!.list(provider, msg.refresh ?? false);
      if (!this.settings.enabledProviders[provider]) return { ...reply, ok: false, error: 'unsupported' };
      if (binaryMissing) this.binaries.delete(provider);
      if ((source === 'none' || source === 'static') && (binaryMissing || !this.providerCommand(provider))) {
        return { ...reply, ok: false, error: 'cli-not-found', detail: provider };
      }
      return { ...reply, ok: true, models, modelSource: source, modelsAt: at };
    } catch {
      return { ...reply, ok: false, error: 'busy' };
    }
  }

  private workspaceReply(msg: WorkspaceCommand): Extract<ServerMsg, { type: 'ctlReply' }> {
    const repo = this.workspaces!;
    const reply = { type: 'ctlReply', requestId: msg.requestId } as const;
    let workspaceId: string;
    try {
      switch (msg.type) {
        case 'ctlWorkspaceList':
          return { ...reply, ok: true, workspaces: this.listWorkspaces() };
        case 'ctlWorkspaceRecent':
          // The repository orders by lastUsedAt descending, then id ascending.
          return { ...reply, ok: true, recentFolders: this.listWorkspaces().slice(0, recentFolderLimit) };
        case 'ctlWorkspaceHistory': {
          const workspace = repo.get(msg.workspaceId);
          if (!workspace || workspace.archived) return { ...reply, ok: false, error: 'unknown-workspace' };
          return { ...reply, ok: true, workspaceId: msg.workspaceId, history: this.manager!.history(msg.workspaceId, msg.query) };
        }
        case 'ctlHistoryResume':
          return { ...reply, ...this.manager!.reopen(msg.workspaceId, msg.sessionId) };
        case 'ctlWorkspaceAdd': {
          const folder = existingWorkspacePath(msg.path);
          if (!folder) return { ...reply, ok: false, error: 'invalid-cwd' };
          const workspace = repo.upsert(folder, Date.now());
          workspaceId = workspace.id;
          break;
        }
        case 'ctlWorkspaceRename': {
          const workspace = repo.rename(msg.workspaceId, msg.name);
          if (!workspace) return { ...reply, ok: false, error: 'unknown-workspace' };
          workspaceId = workspace.id;
          break;
        }
        case 'ctlWorkspaceArchive': {
          const result = repo.archive(msg.workspaceId);
          if (result === 'missing') return { ...reply, ok: false, error: 'unknown-workspace' };
          if (result === 'busy') return { ...reply, ok: false, error: 'busy' };
          workspaceId = msg.workspaceId;
          break;
        }
      }
    } catch (error) {
      console.error(`CoreHub: ${msg.type} failed:`, error);
      return { ...reply, ok: false, error: 'busy' };
    }
    try {
      this.publishWorkspaces();
    } catch (error) {
      console.error('CoreHub: workspace publication failed:', error);
    }
    return { ...reply, ok: true, workspaceId };
  }

  private roleReply(msg: RoleCommand): Extract<ServerMsg, { type: 'ctlReply' }> {
    const reply = { type: 'ctlReply', requestId: msg.requestId } as const;
    const repo = this.roles!;
    let roleId: string;
    try {
      if (msg.type === 'ctlRoleList') return { ...reply, ok: true, roles: this.roleViews() };
      if (msg.type === 'ctlRoleSave') roleId = repo.save(msg.id, msg.role).id;
      else {
        if (!repo.remove(msg.id)) return { ...reply, ok: false, error: 'unknown-role' };
        roleId = msg.id;
      }
    } catch (error) {
      if (error instanceof RoleError) return { ...reply, ok: false, error: error.code };
      throw error;
    }
    try {
      this.broadcast({ type: 'roles', roles: this.roleViews() });
    } catch (error) {
      console.error('CoreHub: role publication failed:', error);
    }
    return { ...reply, ok: true, roleId };
  }

  private layoutReply(msg: LayoutCommand): LayoutReplyMsg<LayoutStorageError> {
    const reply = { type: 'ctlReply', requestId: msg.requestId } as const;
    const repo = this.layouts!;
    let layoutId: string | undefined;
    try {
      switch (msg.type) {
        case 'ctlLayoutGet': {
          const layout = repo.get(msg.id);
          return layout ? { ...reply, ok: true, layout } : { ...reply, ok: false, error: 'layout-not-found' };
        }
        case 'ctlLayoutSetCurrent':
          repo.setCurrent(msg.current);
          return { ...reply, ok: true };
        case 'ctlLayoutSave':
          layoutId = repo.save(msg.id, msg.name, msg.doc).id;
          break;
        case 'ctlLayoutRename':
          repo.rename(msg.id, msg.name);
          break;
        case 'ctlLayoutDelete':
          repo.delete(msg.id);
          break;
      }
    } catch (error) {
      if (error instanceof LayoutError) return { ...reply, ok: false, error: error.code };
      console.error(`CoreHub: ${msg.type} failed:`, error);
      return { ...reply, ok: false, error: 'layout-storage-failed' };
    }
    try {
      this.broadcast({ type: 'layouts', layouts: repo.list() });
    } catch (error) {
      console.error('CoreHub: layout publication failed:', error);
    }
    return { ...reply, ok: true, ...(layoutId !== undefined && { layoutId }) };
  }

  private officeReply(msg: OfficeCommand): OfficeReplyMsg {
    const reply = { type: 'ctlReply', requestId: msg.requestId } as const;
    const repo = this.officeLayouts!;
    let layout: Extract<ServerMsg, { type: 'officeLayout' }>['layout'];
    try {
      const workspace = this.workspaces!.get(msg.workspaceId);
      // Get answers for archived floors too, so the history keeps them. Save and Reset need a live workspace.
      if (!workspace || (msg.type !== 'ctlOfficeGet' && workspace.archived)) return { ...reply, ok: false, error: 'unknown-workspace' };
      switch (msg.type) {
        case 'ctlOfficeGet':
          return { ...reply, ok: true, officeLayout: repo.get(msg.workspaceId) };
        case 'ctlOfficeSave':
          repo.save(msg.workspaceId, msg.layout);
          layout = msg.layout;
          break;
        case 'ctlOfficeReset':
          repo.reset(msg.workspaceId);
          layout = null;
          break;
      }
    } catch (error) {
      if (error instanceof OfficeLayoutError) return { ...reply, ok: false, error: error.code };
      console.error(`CoreHub: ${msg.type} failed:`, error);
      return { ...reply, ok: false, error: 'office-storage-failed' };
    }
    try {
      this.broadcast({ type: 'officeLayout', workspaceId: msg.workspaceId, layout });
    } catch (error) {
      console.error('CoreHub: office layout publication failed:', error);
    }
    return { ...reply, ok: true };
  }

  private terminalManager(): TerminalManager {
    if (this.terminals) return this.terminals;
    const spawn = loadPty();
    this.terminalsAvailable = spawn !== null;
    const toAttached = (id: string, message: ServerMsg) => {
      if (!this.ready) return;
      for (const [client, ids] of [...this.termAttachments]) if (ids.has(id)) this.send(client, message);
    };
    return this.terminals = createTerminalManager({
      spawn,
      env: () => scrubTerminalEnv(process.env),
      onData: (terminalId, data) => toAttached(terminalId, { type: 'termData', terminalId, data }),
      onExit: (terminalId, exitCode) => toAttached(terminalId, { type: 'termExit', terminalId, exitCode }),
      onChange: terminals => this.broadcast({ type: 'terminals', terminals }),
    });
  }

  /** Sends the replay (it replaces what the client shows), then live output to this client only. */
  private attachTerminal(client: CoreClient, terminalId: string): void {
    const terminals = this.terminals;
    const replay = terminals?.replay(terminalId);
    if (!terminals || !replay || !this.subscriptions.has(client)) return;
    let ids = this.termAttachments.get(client);
    if (!ids) this.termAttachments.set(client, ids = new Set());
    if (!ids.has(terminalId) && ids.size >= maxTermAttachments) return;
    ids.add(terminalId);
    this.send(client, { type: 'termReplay', terminalId, data: replay.data, truncated: replay.truncated });
    const view = terminals.list().find(t => t.id === terminalId);
    if (view?.exited) this.send(client, { type: 'termExit', terminalId, exitCode: view.exitCode });
  }

  /** Spawn specs come only from the workspace (shell) or, from Task 4, the static CLI setup table. */
  private openTerminal(client: CoreClient, msg: TermOpenCommand): void {
    const reply = { type: 'ctlReply', requestId: msg.requestId } as const;
    const fail = (error: NonNullable<TerminalReplyMsg['error']>) => { this.send(client, { ...reply, ok: false, error }); };
    const { open } = msg;
    let launch: TermLaunch | null;
    let meta: TermMeta;
    if (open.kind === 'shell') {
      const workspace = this.workspaces!.get(open.workspaceId);
      if (!workspace || workspace.archived) return fail('unknown-workspace');
      const folder = existingWorkspacePath(workspace.path);
      if (!folder) return fail('invalid-cwd');
      const shell = resolveShell(this.settings!.terminalShell, process.env);
      if (!shell) return fail('shell-not-found');
      launch = { ...shell, cwd: folder.path, title: workspace.name };
      meta = { kind: 'shell', provider: null, workspaceId: workspace.id };
    } else {
      const { kind, provider } = open;
      meta = { kind, provider, workspaceId: null };
      if (kind === 'install') {
        // Only system PowerShell may interpret the fixed Windows installer, independent of terminalShell and PATH.
        const shell = process.platform === 'win32'
          ? resolveShell('', { SystemRoot: process.env['SystemRoot'], windir: process.env['windir'] }) : null;
        launch = installLaunch(provider, process.platform, shell, this.home);
      } else {
        this.binaries.delete(provider);
        const binary = this.setupCommand(provider);
        if (!binary) return fail('cli-not-found');
        launch = loginLaunch(provider, binary, this.home);
      }
      if (!launch) return fail('setup-unavailable');
    }
    const terminals = this.terminalManager();
    if (!this.terminalsAvailable) return fail('terminal-unavailable');
    const result = terminals.open(meta, launch, { cols: msg.cols, rows: msg.rows });
    if (!result.ok) return fail(result.error);
    this.send(client, { ...reply, ok: true, terminalId: result.view.id });
    this.attachTerminal(client, result.view.id);
  }

  private receiveTerm(client: CoreClient, msg: TermClientMsg): void {
    const terminals = this.terminals;
    if (!terminals) return;
    // Unknown ids, over-cap input and out-of-range sizes are ignored (the schema and the manager both check).
    switch (msg.type) {
      case 'termInput': terminals.write(msg.terminalId, msg.data); return;
      case 'termResize': terminals.resize(msg.terminalId, msg.cols, msg.rows); return;
      case 'termAttach': this.attachTerminal(client, msg.terminalId); return;
      case 'termDetach': this.termAttachments.get(client)?.delete(msg.terminalId); return;
    }
  }

  private receiveCtl(client: CoreClient, msg: CtlClientMsg) {
    const manager = this.manager!;
    // Only ctl requests get a ctlReply; chat messages answer with chat pages.
    const requestId = msg.type.startsWith('ctl') && 'requestId' in msg ? msg.requestId : undefined;
    const reply = (requestId: number | undefined, error: CtlError | null, sessionId: string) => {
      if (requestId === undefined) return;
      // cli-not-found names the provider whose binary is missing.
      const provider = error === 'cli-not-found' ? manager.providerOf(sessionId) : null;
      this.send(client, error === null
        ? { type: 'ctlReply', requestId, ok: true, sessionId }
        : { type: 'ctlReply', requestId, ok: false, error, ...(provider !== null ? { detail: provider } : {}) });
    };
    // Async replies: the client may be gone (or the hub stopped) by the time the CLI answered.
    const answer = (m: Extract<ServerMsg, { type: 'ctlReply' }>) => {
      if (this.ready && this.subscriptions.has(client)) this.send(client, m);
    };
    const confirmed = (requestId: number | undefined, sessionId: string, wait: Promise<CtlFailure | null>) => {
      wait.then(
        f => {
          if (requestId === undefined) return;
          const detail = f?.detail ?? (f?.error === 'cli-not-found' ? manager.providerOf(sessionId) ?? undefined : undefined);
          answer(f === null
            ? { type: 'ctlReply', requestId, ok: true, sessionId }
            : { type: 'ctlReply', requestId, ok: false, ...(f.error !== undefined ? { error: f.error } : {}),
              ...(detail !== undefined ? { detail } : {}) });
        },
        (error: unknown) => {
          console.error(`CoreHub: ${msg.type} failed:`, error);
          if (requestId !== undefined) answer({ type: 'ctlReply', requestId, ok: false, detail: error instanceof Error ? error.message : String(error) });
        });
    };
    try {
      switch (msg.type) {
        case 'ctlLayoutGet':
        case 'ctlLayoutSave':
        case 'ctlLayoutRename':
        case 'ctlLayoutDelete':
        case 'ctlLayoutSetCurrent':
          answer(this.layoutReply(msg));
          return;
        case 'ctlOfficeGet':
        case 'ctlOfficeSave':
        case 'ctlOfficeReset':
          answer(this.officeReply(msg));
          return;
        case 'ctlRoleList':
        case 'ctlRoleSave':
        case 'ctlRoleDelete':
          answer(this.roleReply(msg));
          return;
        case 'ctlRoleSpawn': {
          const { sessionId, requestId, role, task } = msg;
          void manager.requestRoleSpawnChecked({ parentId: sessionId, source: 'renderer' }, role, task).then(result => {
            if (result.ok) {
              answer({ type: 'ctlReply', requestId, ok: true, sessionId, agentId: result.id });
              return;
            }
            const spawnError = result.error;
            const error = spawnError === 'provider-disabled' ? 'cli-not-found'
              : spawnError === 'depth-limit' || spawnError === 'unsupported-role-policy' || spawnError === 'worktree-unavailable'
                ? 'unsupported' : spawnError;
            answer({ type: 'ctlReply', requestId, ok: false, error, ...(error !== spawnError && { spawnError }) });
          });
          return;
        }
        case 'ctlAgentWorktreePreview':
        case 'ctlAgentWorktreeResolve': {
          const requestId = msg.requestId;
          const result = msg.type === 'ctlAgentWorktreePreview' ? manager.previewAgentWorktree(msg.agentId)
            : manager.resolveAgentWorktree(msg.agentId, msg.revision, msg.action);
          void result.then(value => answer({ type: 'ctlReply', requestId, ...value }),
            () => answer({ type: 'ctlReply', requestId, ok: false, error: 'worktree-unavailable' }));
          return;
        }
        case 'ctlModelList':
          void this.modelListReply(msg).then(answer);
          return;
        case 'ctlWorkspaceList':
        case 'ctlWorkspaceRecent':
        case 'ctlWorkspaceAdd':
        case 'ctlWorkspaceRename':
        case 'ctlWorkspaceArchive':
        case 'ctlWorkspaceHistory':
        case 'ctlHistoryResume':
          answer(this.workspaceReply(msg));
          return;
        case 'ctlCreate':
        case 'ctlExternalResume': {
          const { requestId } = msg;
          const result = msg.type === 'ctlCreate' ? manager.create(msg) : manager.resumeExternal(msg.targetId, msg.confirm);
          result.then(
            r => answer(r.ok
              ? { type: 'ctlReply', requestId, ok: true, sessionId: r.sessionId }
              : { type: 'ctlReply', requestId, ok: false, error: r.error, ...(r.detail !== undefined ? { detail: r.detail } : {}) }),
            error => {
              console.error(`CoreHub: ${msg.type} failed:`, error);
              answer({ type: 'ctlReply', requestId, ok: false, error: 'spawn-failed' });
            });
          return;
        }
        case 'ctlHandoff':
        case 'ctlExternalHandoff': {
          const { requestId, provider } = msg;
          const sessionId = msg.type === 'ctlHandoff' ? msg.sessionId : msg.targetId;
          const sourceProvider = msg.type === 'ctlHandoff' ? manager.providerOf(sessionId) : null;
          const detail = sourceProvider && this.settings?.enabledProviders[sourceProvider] === false ? sourceProvider : provider;
          const error = msg.type === 'ctlHandoff'
            ? manager.handoff(sessionId, provider, requestId)
            : manager.handoffExternal(sessionId, provider, requestId);
          answer(error === null
            ? { type: 'ctlReply', requestId, ok: true, sessionId }
            : { type: 'ctlReply', requestId, ok: false, error, ...(error === 'cli-not-found' && { detail }) });
          return;
        }
        case 'ctlSend':
        case 'ctlRestart': {
          const result = msg.type === 'ctlSend'
            ? manager.send(msg.sessionId, msg.text, msg.confirm)
            : manager.restart(msg.sessionId, msg.confirm);
          if (result instanceof Promise) confirmed(msg.requestId, msg.sessionId, result);
          else reply(msg.requestId, result, msg.sessionId);
          return;
        }
        case 'ctlApprove': reply(msg.requestId, manager.approve(msg.sessionId, msg.approvalId, msg.answer), msg.sessionId); return;
        case 'ctlInterrupt': confirmed(msg.requestId, msg.sessionId, manager.interruptConfirmed(msg.sessionId)); return;
        case 'ctlEnd': reply(msg.requestId, manager.end(msg.sessionId), msg.sessionId); return;
        case 'ctlSet': {
          const { model, effort, permissionMode } = msg;
          confirmed(msg.requestId, msg.sessionId, manager.setConfirmed(msg.sessionId, { model, effort, permissionMode }));
          return;
        }
        case 'ctlSetupDetect':
          void this.detectSetup().then(setup => answer({ type: 'ctlReply', requestId: msg.requestId, ok: true, setup }),
            () => answer({ type: 'ctlReply', requestId: msg.requestId, ok: false }));
          return;
        case 'ctlTermOpen':
          this.openTerminal(client, msg);
          return;
        case 'ctlTermClose': {
          const { requestId: closeId, terminalId } = msg;
          const terminals = this.terminals;
          const unknown = { type: 'ctlReply', requestId: closeId ?? -1, ok: false, error: 'unknown-terminal' } as const;
          if (!terminals) {
            if (closeId !== undefined) answer(unknown);
            return;
          }
          void terminals.close(terminalId).then(closed => {
            if (closed) for (const ids of this.termAttachments.values()) ids.delete(terminalId);
            if (closeId !== undefined) answer(closed ? { type: 'ctlReply', requestId: closeId, ok: true, terminalId } : unknown);
          }, () => {
            if (closeId !== undefined) answer({ type: 'ctlReply', requestId: closeId, ok: false, error: 'terminal-unavailable' });
          });
          return;
        }
        case 'chatSubscribe': {
          const chats = this.chatCursors.get(client);
          const id = msg.sessionId;
          if (!chats || !manager.has(id)) return;
          if (!chats.has(id) && chats.size >= maxSubscriptions) return;
          const { items, hasMore } = manager.page(id, null);
          chats.set(id, items.at(-1)?.seq ?? -1);
          this.send(client, { type: 'chat', sessionId: id, items, reset: true, older: false, hasMore });
          // A reload mid-stream: show the text streamed so far instead of a blank bubble.
          const delta = manager.currentDelta(id);
          if (delta !== '') this.send(client, { type: 'chatDelta', sessionId: id, text: delta });
          return;
        }
        case 'chatUnsubscribe': this.chatCursors.get(client)?.delete(msg.sessionId); return;
        case 'chatOlder': {
          if (!manager.has(msg.sessionId)) return;
          const { items, hasMore } = manager.page(msg.sessionId, msg.beforeSeq);
          this.send(client, { type: 'chat', sessionId: msg.sessionId, items, reset: false, older: true, hasMore, requestId: msg.requestId });
          return;
        }
      }
    } catch (error) {
      // A throwing manager call (e.g. a database error) must still answer the request.
      console.error(`CoreHub: ${msg.type} failed:`, error);
      if (msg.type === 'ctlHandoff' || msg.type === 'ctlExternalHandoff') answer({ type: 'ctlReply', requestId: msg.requestId, ok: false, error: 'spawn-failed' });
      else if (requestId !== undefined) this.send(client, { type: 'ctlReply', requestId, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  }

  private receive(client: CoreClient, cursors: Map<string, number>, msg: unknown) {
    if (!msg || typeof msg !== 'object' || !('type' in msg)) return;
    if (typeof msg.type === 'string' && msg.type.startsWith('term')) {
      const term = parseTermMsg(msg);
      if (term) this.receiveTerm(client, term);
      return;
    }
    const isControlRequest = typeof msg.type === 'string' && msg.type.startsWith('ctl');
    if (isControlRequest || isCtlType(msg.type)) {
      const ctl = parseCtlMsg(msg);
      if (ctl) {
        if (this.manager) this.receiveCtl(client, ctl);
      } else if (isControlRequest && 'requestId' in msg && isRequestId(msg.requestId)) {
        // An invalid ctl request with a usable id is answered, so the client does not wait for its timeout.
        this.send(client, { type: 'ctlReply', requestId: msg.requestId, ok: false, error: 'invalid-input' });
      }
      // Other invalid controlled-session messages are ignored.
      return;
    }
    if (msg.type === 'refreshAgy') {
      if (this.settings?.enabledProviders.agy) void this.agyPolling?.poller.refresh().catch(error => console.error('agy:', error));
    } else if (msg.type === 'refreshProviders') {
      this.refreshProviderBinaries();
    } else if (msg.type === 'refreshWorktreeAvailability' && 'workspaceId' in msg && typeof msg.workspaceId === 'string') {
      const workspace = this.workspaces?.get(msg.workspaceId);
      if (workspace && !workspace.archived) void this.manager?.checkWorktreeAvailability(workspace.path);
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
          'requestId' in msg && isRequestId(msg.requestId) ? msg.requestId : undefined);
      }
    }
  }

  private async initialize(external?: AbortSignal) {
    const signal = external ? AbortSignal.any([external, this.abort.signal]) : this.abort.signal;
    this.signal = signal;
    mkdirSync(this.dataDir, { recursive: true });
    await cleanClaudeMcpConfigs(this.claudeMcpTempDir);
    signal.throwIfAborted();
    this.db = openAppDb(this.dataDir);
    this.workspaces = createWorkspaceRepo(this.db);
    this.roles = createRoleRepo(this.db);
    this.layouts = createLayoutRepo(this.db);
    this.officeLayouts = createOfficeLayoutRepo(this.db);
    this.settings = loadSettings(this.db, this.skipOnboarding);
    const catalog = this.catalog = createModelCatalog({
      db: this.db, now: Date.now,
      resolveCommand: provider => this.settings?.enabledProviders[provider] ? this.providerCommand(provider) : null,
      probe: (provider, signal, command) => command ? probeModels(provider, command, signal) : Promise.resolve(null),
    });
    this.bridgeWanted = this.settings.statuslineBridge;
    const agents = createAgentRepo(this.db);
    const manager = this.manager = new SessionManager({
      repo: createSessionRepo(this.db),
      catalog,
      dataDir: this.dataDir,
      agents,
      roles: () => this.roleViews(),
      spawnSettings: () => this.settings!,
      issueMcpLease: (parentId, generation) => this.mcp?.issue(parentId, generation),
      mcpAvailable: () => this.mcp !== undefined,
      nativeSubagents: () => this.settings!.nativeSubagents,
      agentRunChanged: agent => this.publishAgentRun(agent, agents.get(agent.id)?.worktreePath ?? null),
      workspaces: this.workspaces,
      workspaceChanged: this.publishWorkspaces,
      worktreeAvailabilityChanged: this.publishWorktreeAvailability,
      adapters: { claude: () => this.adapterFor('claude'), codex: () => this.adapterFor('codex'), agy: () => this.adapterFor('agy') },
      publish: session => this.broadcast({ type: 'ctl', session }),
      chat: this.pushChat,
      delta: this.pushDelta,
      handoffDone: this.broadcast,
      externalLookup: targetId => {
        const session = this.watcher?.externalSnapshot(targetId);
        return session ? this.linkWorktreeSession(session) : null;
      },
      externalList: workspaceKey => this.watcher?.externalHistory(workspaceKey) ?? [],
    });
    manager.setEnabledProviders(this.settings.enabledProviders);
    manager.load();
    for (const { id } of agents.list()) {
      const worktree = agents.get(id)?.worktreePath;
      if (worktree) this.worktreeRunPaths.set(id, worktree);
    }
    this.rebuildWorktreeSessionLinker();
    signal.throwIfAborted();
    const mcp = await startSessionMcpServer((server, parentId, generation, leaseSignal) => {
      registerAgentTools(server, manager, { parentId, generation }, leaseSignal);
    }).catch(() => {
      console.warn('Dashboard MCP listener could not bind.');
      return undefined;
    });
    if (signal.aborted) {
      await mcp?.close();
      signal.throwIfAborted();
    }
    this.mcp = mcp;
    this.store.applySettings(this.settings);
    this.daily = new DailyTokens(path.join(this.dataDir, 'daily-tokens.json'));
    this.watcher = new DashboardWatcher(this.roots, this.home, this.store, this.daily, this.stream);
    await this.watcher.start(signal);
    signal.throwIfAborted();
    const sources = this.watcher;
    this.configureAgyPolling();
    this.tick = setInterval(() => {
      this.store.tick(Date.now());
      sources.publishDaily();
      this.agyPolling?.poller.setAgyRunning(sources.agyRunning(this.settings!.stuckMinutes));
    }, 5000);
    this.store.on('msg', this.publishStoreMessage);
    this.ready = true;
    const snapshot = this.snapshot();
    for (const client of [...this.subscriptions.keys()]) this.send(client, snapshot);
    this.syncBridge();
  }

  private async dispose() {
    this.ready = false;
    this.abort.abort();
    clearTimeout(this.worktreePublicationTimer);
    this.pendingWorktreeAvailability.clear();
    const errors: unknown[] = [];
    const attempt = async (fn: () => unknown) => {
      try { await fn(); } catch (error) { errors.push(error); }
    };
    const closeMcp = attempt(() => this.mcp?.close());
    // Cancel hand-offs immediately and keep the db open until the provider processes have closed.
    const manager = this.manager;
    const closeManager = attempt(() => manager?.closeAll());
    // Wait for terminal process trees and PTY handles to be released.
    const closeTerminals = attempt(() => this.terminals?.closeAll());
    // start() may be assigning its startup promise in the same turn as stop().
    await Promise.resolve();
    await this.starting?.catch(() => {});
    if (this.manager !== manager) await attempt(() => this.manager?.closeAll());
    clearInterval(this.tick);
    this.store.off('msg', this.publishStoreMessage);
    // Restore the user's statusline first, once any pending install has finished.
    await this.bridgeOps;
    if (this.owner) {
      this.owner = false;
      await attempt(() => uninstallBridge(this.roots.statuslinePs1, this.backup));
    }
    await Promise.all([closeMcp, closeManager, closeTerminals]);
    await attempt(() => this.stopAgyPolling());
    await attempt(() => this.watcher?.close());
    await attempt(() => this.daily?.save());
    await attempt(() => this.db?.close());
    for (const client of [...this.subscriptions.keys()]) this.close(client);
    this.subscriptions.clear();
    this.termAttachments.clear();
    if (errors.length) throw new AggregateError(errors, 'CoreHub shutdown failed');
  }
}
