import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import type { ChatItem, ConvLine, FileDiff } from '../../../shared/types';
import { resolveGitBinary } from '../providers/resolveBinary';
import { boundedEditedFiles, EDITED_FILE_LIMIT } from '../providers/types';

export const HANDOFF_TEXT_CAP = 12_000;
export const GIT_DIFF_TIMEOUT_MS = 3_000;
export const GIT_DIFF_CAP = 2_000;

type Dialogue = { label: string; text: string };
const DIALOGUE_LIMIT = 12;
const FILE_LIST_CAP = HANDOFF_TEXT_CAP / 2;
const EMPTY_CONTEXT = 'No recent conversation was recorded.';

function clip(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

export function capHandoffText(text: string): string {
  return clip(text, HANDOFF_TEXT_CAP);
}

function callPaths(item: Extract<ChatItem, { kind: 'tool' }>): string[] {
  if (Array.isArray(item.editedFiles)) return boundedEditedFiles(item.editedFiles);
  // Older Claude and Codex rows stored the selected path as the entire approval summary.
  const { name, summary } = item;
  if (name !== 'Edit' && name !== 'Write' && name !== 'MultiEdit' && name !== 'edit') return [];
  return typeof summary === 'string' && /[/\\]|\.[\w-]+$/u.test(summary)
    ? boundedEditedFiles([summary])
    : [];
}

/** Consumes stored items newest first. */
export function buildHandoffFallback(items: Iterable<ChatItem>, budget = HANDOFF_TEXT_CAP): string {
  const dialogue: Dialogue[] = [];
  const results = new Map<string, string[] | null>();
  const paths = new Set<string>();
  function addPaths(files: string[]) {
    for (const file of files) {
      if (paths.size === EDITED_FILE_LIMIT) break;
      paths.add(file);
    }
  }

  for (const item of items) {
    if (dialogue.length === DIALOGUE_LIMIT && paths.size === EDITED_FILE_LIMIT) break;
    if (!item) continue;
    if (dialogue.length < DIALOGUE_LIMIT &&
      ((item.kind === 'user' && !item.undelivered) || (item.kind === 'assistant' && !item.notice)) &&
      !item.handoffCapture && typeof item.text === 'string' && item.text.trim()) {
      dialogue.push({ label: item.kind === 'user' ? 'User: ' : 'Assistant: ', text: item.text });
    }
    if (paths.size === EDITED_FILE_LIMIT || (item.kind !== 'toolResult' && item.kind !== 'tool')) continue;
    const { toolUseId } = item;
    if (typeof toolUseId !== 'string' || !toolUseId.trim()) continue;
    if (item.kind === 'toolResult') {
      if (results.has(toolUseId)) continue;
      results.set(toolUseId, item.ok === true ? item.editedFiles ?? [] : null);
    } else {
      const resultPaths = results.get(toolUseId);
      if (!resultPaths) continue;
      // Keep the ID marked as seen so an older duplicate cannot confirm another call.
      results.set(toolUseId, null);
      if (Array.isArray(resultPaths)) addPaths(boundedEditedFiles(resultPaths));
      addPaths(callPaths(item));
    }
  }

  return formatFallback(dialogue, [...paths], budget);
}

export function buildExternalHandoffFallback(lines: readonly ConvLine[], diffs: readonly FileDiff[]): string {
  const dialogue: Dialogue[] = [];
  for (let i = lines.length - 1; i >= 0 && dialogue.length < DIALOGUE_LIMIT; i--) {
    const { kind, text } = lines[i];
    if ((kind === 'user' || kind === 'ai') && text.trim()) {
      dialogue.push({ label: kind === 'user' ? 'User: ' : 'Assistant: ', text });
    }
  }
  return formatFallback(dialogue, boundedEditedFiles(diffs.map(file => file.path)));
}

function formatFallback(dialogue: Dialogue[], paths: string[], budget = HANDOFF_TEXT_CAP): string {
  let fileList = '\n\nEdited files:';
  for (const path of paths) {
    const line = '\n- ' + path;
    if (fileList.length + line.length <= FILE_LIST_CAP) fileList += line;
  }
  if (paths.length === 0) fileList = '';

  let remaining = budget - fileList.length;
  const messages: string[] = [];
  for (const { label, text } of dialogue) {
    const separator = messages.length > 0 ? 2 : 0;
    const available = remaining - separator - label.length;
    if (available <= 0) break;
    const body = clip(text, available);
    if (body) {
      messages.push(label + body);
      remaining -= separator + label.length + body.length;
    }
    if (text.length > available) break;
  }
  return (messages.reverse().join('\n\n') || EMPTY_CONTEXT) + fileList;
}

type RunGit = (args: string[], cwd: string, timeoutMs: number, signal: AbortSignal) => Promise<string | null>;
const git = promisify(execFile);
const GIT_OPTIONS = ['--no-optional-locks', '-c', 'core.quotePath=false', '-c', 'color.ui=never',
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath='];
const DIFF_STAT = ['diff', '--stat', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
const GIT_CLOSE_GRACE_MS = 100;
const GIT_RESOLVE_RETRY_MS = 60_000;
let gitPath: string | null = null;
let retryGitAt = 0;

const runGit: RunGit = async (args, cwd, timeout, signal) => {
  const now = Date.now();
  if (gitPath === null && now >= retryGitAt) {
    gitPath = resolveGitBinary(process.env);
    retryGitAt = now + GIT_RESOLVE_RETRY_MS;
  }
  const file = gitPath;
  if (file === null) return null;
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
  const run = (args: string[], options: NodeJS.ProcessEnv = env) => runGitProcess(file, args, cwd, timeout, signal, options);
  if (args[GIT_OPTIONS.length] !== 'diff') return run(args);
  return isolatedDiffStat(run, env, signal).catch(() => null);
};

async function isolatedDiffStat(run: (args: string[], env?: NodeJS.ProcessEnv) => Promise<string | null>,
  env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | null> {
  const layout = await run([...GIT_OPTIONS, 'rev-parse', '--path-format=absolute', '--show-toplevel',
    '--absolute-git-dir', '--git-path', 'objects', '--show-object-format']);
  if (!layout) return null;
  const [root, gitDir, objects, format, extra] = layout.trimEnd().split(/\r?\n/u);
  if (extra !== undefined || (format !== 'sha1' && format !== 'sha256') || ![root, gitDir, objects].every(isAbsolute)) return null;

  const head = await run([...GIT_OPTIONS, 'rev-parse', '--verify', '-q', 'HEAD^{tree}']).catch(error => {
    if (gitErrorCode(error) === 1) return '';
    throw error;
  });
  const tree = head?.trim();
  if (signal.aborted || tree === undefined || (tree && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tree))) return null;

  // Diff the original index, objects and worktree with an empty common directory so Git
  // cannot load repository filter commands, including those referenced by .gitattributes.
  const common = await mkdtemp(join(tmpdir(), 'ad-handoff-git-'));
  try {
    await mkdir(join(common, 'refs'));
    if (format === 'sha256') {
      await writeFile(join(common, 'config'), '[core]\nrepositoryformatversion = 1\n[extensions]\nobjectformat = sha256\n');
    }
    const isolatedEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^GIT_/iu.test(key)));
    return await run([...GIT_OPTIONS, `--git-dir=${gitDir}`, `--work-tree=${root}`,
      ...DIFF_STAT, ...(tree ? [tree] : []), '--'], {
      ...isolatedEnv, GIT_COMMON_DIR: common, GIT_OBJECT_DIRECTORY: objects,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(common, 'global-config'),
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
    });
  } finally {
    await rm(common, { recursive: true, force: true });
  }
}

async function runGitProcess(file: string, args: string[], cwd: string, timeout: number, signal: AbortSignal,
  env: NodeJS.ProcessEnv): Promise<string | null> {
  if (signal.aborted) return null;
  const command = git(file, args, {
    cwd, shell: false, windowsHide: true, timeout, maxBuffer: 256 * 1024, signal,
    env,
  });
  const { child } = command;
  let onClose!: () => void;
  const closed = child.pid === undefined ? null : new Promise<void>(resolve => {
    onClose = resolve;
    child.once('close', onClose);
  });
  let onAbort!: () => void;
  const aborted = new Promise<null>(resolve => { onAbort = () => resolve(null); });
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    const output = await Promise.race([command, aborted]);
    return signal.aborted ? null : output?.stdout ?? null;
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (closed) {
      if (signal.aborted) {
        const timer = setTimeout(() => {
          // A descendant may keep the pipes open after git exits.
          child.stdout?.destroy();
          child.stderr?.destroy();
          onClose();
        }, GIT_CLOSE_GRACE_MS);
        await closed;
        clearTimeout(timer);
      }
      child.removeListener('close', onClose);
    }
  }
}

function gitErrorCode(error: unknown): unknown {
  return error && typeof error === 'object' && 'code' in error ? error.code : undefined;
}

function untrackedSection(stdout: string, limit: number): string {
  const heading = 'Untracked files:';
  let section = heading;
  let count = 0;
  // Only use NUL-terminated entries. Buffer overflow may leave a partial final path.
  for (const [entry] of stdout.matchAll(/[^\0]*\0/guy)) {
    const path = entry.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/gu, '');
    if (!path.trim()) continue;
    if (section.length + 1 + path.length <= limit) section += '\n' + path;
    if (++count === EDITED_FILE_LIMIT) break;
  }
  return section === heading ? '' : section;
}

export async function readWorkspaceDiffSummary(
  cwd: string,
  { timeoutMs = GIT_DIFF_TIMEOUT_MS, cap = GIT_DIFF_CAP, run = runGit, signal: parentSignal, rejectOnAbort = false }: {
    timeoutMs?: number; cap?: number; run?: RunGit; signal?: AbortSignal; rejectOnAbort?: boolean;
  } = {},
): Promise<string | null> {
  const limit = Math.min(GIT_DIFF_CAP, Math.floor(cap));
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !(limit > 0)) return null;

  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
  if (rejectOnAbort) parentSignal?.throwIfAborted();
  if (signal.aborted) return null;
  const deadline = performance.now() + timeoutMs;
  const runNext = async (args: string[]) => {
    const remaining = Math.ceil(deadline - performance.now());
    return !signal.aborted && remaining > 0 ? run([...GIT_OPTIONS, ...args], cwd, remaining, signal) : null;
  };

  async function readStat(): Promise<string | null> {
    try {
      return await runNext([...DIFF_STAT, 'HEAD', '--']);
    } catch (error) {
      if (typeof gitErrorCode(error) !== 'number') return null;
    }

    try {
      await runNext(['rev-parse', '--verify', '-q', 'HEAD']);
    } catch (error) {
      // A non-repository exits fatally. Exit 1 from this quiet probe means HEAD did not resolve.
      if (gitErrorCode(error) === 1) return await runNext([...DIFF_STAT, '--']);
    }
    return null;
  }

  async function readUntracked(): Promise<string | null> {
    try {
      return await runNext(['ls-files', '--others', '--exclude-standard', '-z']);
    } catch (error) {
      if (gitErrorCode(error) === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
        error && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string') {
        return error.stdout;
      }
      return null;
    }
  }

  async function collect(): Promise<string | null> {
    const stat = (await readStat().catch(() => null))?.trim() ?? '';
    const stdout = await readUntracked();
    if (signal.aborted || performance.now() >= deadline) return null;

    const untrackedLimit = stat ? Math.max(Math.floor(limit / 2), limit - stat.length - 2) : limit;
    const untracked = stdout ? untrackedSection(stdout, untrackedLimit) : '';
    const diff = clip(stat, limit - (untracked ? untracked.length + 2 : 0)).trimEnd();
    return [diff, untracked].filter(Boolean).join('\n\n') || null;
  }

  let abort!: () => void;
  const aborted = new Promise<null>(resolve => { abort = () => resolve(null); });
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const collecting = collect().catch(() => null);
  try {
    const diff = await Promise.race([aborted, collecting]);
    if (rejectOnAbort) parentSignal?.throwIfAborted();
    return diff;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    if (signal.aborted && run === runGit) await collecting;
  }
}

function handoffDiffBlock(diffSummary: string | null): string {
  const diff = clip(diffSummary?.trim() ?? '', GIT_DIFF_CAP);
  return diff ? 'Workspace diff:\n' + diff : '';
}

export function handoffSummaryBudget(diffSummary: string | null): number {
  const block = handoffDiffBlock(diffSummary);
  return block ? HANDOFF_TEXT_CAP - block.length - 2 : HANDOFF_TEXT_CAP;
}

export function appendHandoffDiff(summary: string, diffSummary: string | null): string {
  const block = handoffDiffBlock(diffSummary);
  if (!block) return capHandoffText(summary);
  const budget = HANDOFF_TEXT_CAP - block.length - 2;
  const files = /\n\nEdited files:(?:\n- [^\r\n]+)+$/u.exec(summary);
  const context = files && files[0].length <= FILE_LIST_CAP
    ? clip(summary.slice(0, files.index), budget - files[0].length).trimEnd() + files[0]
    : clip(summary, budget).trimEnd();
  return context ? context + '\n\n' + block : block;
}
