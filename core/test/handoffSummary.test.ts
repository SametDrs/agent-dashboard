import { ChildProcess, execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import type { ChatItem, ConvLine } from '../../shared/types';
import {
  appendHandoffDiff, buildExternalHandoffFallback, buildHandoffFallback, capHandoffText, GIT_DIFF_CAP, HANDOFF_TEXT_CAP,
  readWorkspaceDiffSummary,
} from '../src/sessions/handoffSummary';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  return {
    ...actual,
    execFile: Object.defineProperty((...args: Parameters<typeof actual.execFile>) => actual.execFile(...args), promisify.custom, {
      value: vi.fn((...args: Parameters<typeof run>) => run(...args)),
    }),
  };
});

test('fallback includes recent dialogue and only confirmed edits', () => {
  const items: ChatItem[] = [
    { seq: 13, ts: 13, kind: 'assistant', text: 'latest reply' },
    { seq: 12, ts: 12, kind: 'user', text: 'dropped prompt', undelivered: true },
    { seq: 11, ts: 11, kind: 'assistant', text: 'provider warning', notice: 'warning' },
    { seq: 10, ts: 10, kind: 'toolResult', toolUseId: 'agy', ok: true, text: 'raw tool output', editedFiles: ['a.ts', 'agy.ts'] },
    { seq: 9, ts: 9, kind: 'toolResult', toolUseId: 'failed', ok: false, text: 'failed output', editedFiles: ['failed.ts'] },
    { seq: 8, ts: 8, kind: 'tool', toolUseId: 'failed', name: 'edit', summary: 'failed.ts', editedFiles: ['failed.ts'] },
    { seq: 7, ts: 7, kind: 'tool', toolUseId: 'agy', name: 'edit', summary: 'edit', editedFiles: ['agy-input.ts'] },
    { seq: 6, ts: 6, kind: 'toolResult', toolUseId: 'codex', ok: true, text: '' },
    { seq: 5, ts: 5, kind: 'tool', toolUseId: 'codex', name: 'edit', summary: 'a.ts', editedFiles: ['a.ts', 'b.ts'] },
    { seq: 4, ts: 4, kind: 'toolResult', toolUseId: 'claude', ok: true, text: '' },
    { seq: 3, ts: 3, kind: 'tool', toolUseId: 'claude', name: 'MultiEdit', summary: 'claude.ts', editedFiles: ['claude.ts'] },
    { seq: 2, ts: 2, kind: 'tool', toolUseId: 'pending', name: 'Write', summary: 'pending.ts' },
    { seq: 1, ts: 1, kind: 'user', text: 'original goal' },
  ];
  const summary = buildHandoffFallback(items);
  expect(summary.indexOf('original goal')).toBeGreaterThanOrEqual(0);
  expect(summary.indexOf('latest reply')).toBeGreaterThan(summary.indexOf('original goal'));
  for (const edited of ['b.ts', 'claude.ts', 'agy.ts', 'agy-input.ts']) expect(summary).toContain(edited);
  expect(summary.match(/\ba\.ts\b/g)).toHaveLength(1);
  for (const excluded of ['failed.ts', 'pending.ts', 'raw tool output', 'dropped prompt', 'provider warning']) {
    expect(summary).not.toContain(excluded);
  }
});

test('fallback tolerates corrupt and pre-v4 tool rows and caps Unicode', () => {
  const items: ChatItem[] = [
    { seq: 10, ts: 10, kind: 'user', text: 'newest user text! ' + '\u{1f600}'.repeat(HANDOFF_TEXT_CAP) },
    { seq: 9, ts: 9, kind: 'assistant', text: 'older answer' },
    null as unknown as ChatItem,
    { kind: 'user', text: 9 } as unknown as ChatItem,
    { seq: 7, ts: 7, kind: 'toolResult', toolUseId: 'legacy-edit', ok: true, text: 'diff-secret.txt' },
    { seq: 6, ts: 6, kind: 'tool', toolUseId: 'legacy-edit', name: 'edit', summary: 'legacy-codex.ts' },
    { seq: 5, ts: 5, kind: 'toolResult', toolUseId: 'legacy-write', ok: true, text: '' },
    { seq: 4, ts: 4, kind: 'tool', toolUseId: 'legacy-write', name: 'Write', summary: 'src/legacy-claude' },
    { seq: 3, ts: 3, kind: 'toolResult', toolUseId: 'legacy-no-path', ok: true, text: 'path-in-output.ts' },
    { seq: 2, ts: 2, kind: 'tool', toolUseId: 'legacy-no-path', name: 'edit', summary: 'edit' },
  ];
  const summary = buildHandoffFallback(items);
  expect(summary.length).toBeLessThanOrEqual(HANDOFF_TEXT_CAP);
  expect(summary).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  expect(summary).toContain('newest user text');
  expect(summary.length).toBe(HANDOFF_TEXT_CAP - 1);
  expect(summary).toContain('legacy-codex.ts');
  expect(summary).toContain('src/legacy-claude');
  expect(summary).not.toMatch(/older answer|diff-secret\.txt|path-in-output\.ts/u);
  expect(capHandoffText('x'.repeat(HANDOFF_TEXT_CAP - 1) + '😀')).toBe('x'.repeat(HANDOFF_TEXT_CAP - 1));
  expect(buildHandoffFallback([])).toMatch(/\S/u);
});

test('fallback limits recent dialogue and edited paths', () => {
  const dialogue: ChatItem[] = Array.from({ length: 13 }, (_, seq) => ({ seq, ts: seq, kind: 'user', text: `message-[${seq}]` }));
  const summary = buildHandoffFallback([
    { seq: 14, ts: 14, kind: 'toolResult', toolUseId: 'bulk', ok: true, text: '' },
    { seq: 13, ts: 13, kind: 'tool', toolUseId: 'bulk', name: 'edit', summary: 'edit',
      editedFiles: Array.from({ length: 41 }, (_, i) => `src/file-${i}.ts`) },
    ...dialogue.reverse(),
  ]);
  expect(summary.match(/message-\[/g)).toHaveLength(12);
  expect(summary).not.toContain('message-[0]');
  expect(summary.match(/src\/file-\d+\.ts/g)).toHaveLength(40);
});

test('fallback keeps older dialogue after a fitting message loses a lone high surrogate', () => {
  const summary = buildHandoffFallback([
    { seq: 2, ts: 2, kind: 'user', text: 'hello\uD83D' },
    { seq: 1, ts: 1, kind: 'assistant', text: 'older answer' },
  ]);
  expect(summary).toBe('Assistant: older answer\n\nUser: hello');
});

test('fallback requires a nonempty paired id and only uses its newest result', () => {
  const summary = buildHandoffFallback([
    { seq: 10, ts: 10, kind: 'toolResult', toolUseId: 'orphan', ok: true, text: '', editedFiles: ['orphan.ts'] },
    { seq: 9, ts: 9, kind: 'toolResult', toolUseId: '', ok: true, text: '', editedFiles: ['empty-result.ts'] },
    { seq: 8, ts: 8, kind: 'tool', toolUseId: '', name: 'Write', summary: 'empty-call.ts' },
    { seq: 7, ts: 7, kind: 'toolResult', toolUseId: 'failed', ok: false, text: '' },
    { seq: 6, ts: 6, kind: 'toolResult', toolUseId: 'failed', ok: true, text: '', editedFiles: ['failed-result.ts'] },
    { seq: 5, ts: 5, kind: 'tool', toolUseId: 'failed', name: 'Write', summary: 'failed-call.ts' },
    { seq: 4, ts: 4, kind: 'toolResult', toolUseId: 'ok', ok: true, text: '', editedFiles: ['latest.ts'] },
    { seq: 3, ts: 3, kind: 'toolResult', toolUseId: 'ok', ok: true, text: '', editedFiles: ['duplicate.ts'] },
    { seq: 2, ts: 2, kind: 'tool', toolUseId: 'ok', name: 'Write', summary: 'confirmed.ts' },
    { seq: 1, ts: 1, kind: 'tool', toolUseId: 'ok', name: 'Write', summary: 'duplicate-call.ts' },
  ]);
  expect(summary.match(/[\w-]+\.ts/gu)).toEqual(['latest.ts', 'confirmed.ts']);
});

test.each([20, 800])('appending a diff preserves complete edited paths of length %i', length => {
  const path = 'a'.repeat(length) + '.ts';
  const summary = buildHandoffFallback([
    { seq: 3, ts: 3, kind: 'user', text: 'x'.repeat(HANDOFF_TEXT_CAP + 3000) },
    { seq: 2, ts: 2, kind: 'toolResult', toolUseId: 'ok', ok: true, text: '' },
    { seq: 1, ts: 1, kind: 'tool', toolUseId: 'ok', name: 'Write', summary: path },
  ]);
  const diff = 'd'.repeat(300);
  const combined = appendHandoffDiff(summary, diff);
  expect(combined.length).toBe(HANDOFF_TEXT_CAP);
  expect(combined).toMatch(/^User: x+/u);
  expect(combined.endsWith('\n\nEdited files:\n- ' + path + '\n\nWorkspace diff:\n' + diff)).toBe(true);
});

const GIT_OPTIONS = ['--no-optional-locks', '-c', 'core.quotePath=false', '-c', 'color.ui=never',
  '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath='];
const UNBORN_DIFF = [...GIT_OPTIONS, 'diff', '--stat', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--'];
const DIFF = [...UNBORN_DIFF.slice(0, -1), 'HEAD', '--'];
const VERIFY_HEAD = [...GIT_OPTIONS, 'rev-parse', '--verify', '-q', 'HEAD'];
const UNTRACKED = [...GIT_OPTIONS, 'ls-files', '--others', '--exclude-standard', '-z'];

test('git diff summary appends stat and untracked files, caps size and omits silently on failure', async () => {
  const run = vi.fn(async (args: string[], _cwd: string, _timeoutMs: number) =>
    args.includes('diff') ? ' a.ts | 1 +' : 'new.txt\0a\n\nfake.ts\0' + '\u{1f600}'.repeat(GIT_DIFF_CAP) + '\0');
  const diff = await readWorkspaceDiffSummary('workspace', { run });
  expect(run.mock.calls.map(([args, cwd]) => [args, cwd])).toEqual([[DIFF, 'workspace'], [UNTRACKED, 'workspace']]);
  expect(diff).toContain('a.ts');
  expect(diff).toContain('new.txt');
  expect(diff?.split('\n')).toContain('afake.ts');
  expect(diff?.split('\n')).not.toContain('fake.ts');
  expect(diff!.length).toBeLessThanOrEqual(GIT_DIFF_CAP);
  expect(diff).not.toMatch(/[\uD800-\uDBFF]$/u);
  const nonGitDir = 'non-git-dir';
  const failed = vi.fn(async () => null);
  expect(await readWorkspaceDiffSummary(nonGitDir, { run: failed })).toBeNull();
  expect(failed).toHaveBeenCalledTimes(2);
  expect(await readWorkspaceDiffSummary('workspace', { run: async () => '' })).toBeNull();
  const combined = appendHandoffDiff('x'.repeat(HANDOFF_TEXT_CAP), diff);
  expect(combined.length).toBeLessThanOrEqual(HANDOFF_TEXT_CAP);
  expect(combined).toContain('Workspace diff:');
  expect(combined).toContain(diff);
  expect(appendHandoffDiff('summary', null)).toBe('summary');
  expect(appendHandoffDiff('summary', '   ')).toBe('summary');
});

test('git diff uses unstaged stat on an unborn branch and lists at most 40 untracked paths', async () => {
  const run = vi.fn(async (args: string[]) => {
    if (args.includes('rev-parse')) throw Object.assign(new Error('missing ref'), { code: 1 });
    if (args.includes('HEAD')) throw Object.assign(new Error('git diff failed'), {
      code: 128, stderr: "fatal: argumento ambiguo 'HEAD'",
    });
    if (args.includes('diff')) return ' a.ts | 1 +';
    return '\0\n\t\0' + Array.from({ length: 41 }, (_, i) => `new-${i}.txt\0`).join('');
  });
  const diff = await readWorkspaceDiffSummary('workspace', { run });
  expect(run.mock.calls.map(([args]) => args)).toEqual([DIFF, VERIFY_HEAD, UNBORN_DIFF, UNTRACKED]);
  expect(diff).toContain('a.ts');
  expect(diff?.match(/new-\d+\.txt/g)).toHaveLength(40);
  expect(diff).not.toContain('new-40.txt');
});

test.each([false, true])('git diff resolves null on timeout with rejectOnAbort=%s', async rejectOnAbort => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    let finishDiff!: (stat: string) => void;
    const run = vi.fn((_args: string[], _cwd: string, _timeoutMs: number, _signal: AbortSignal) =>
      new Promise<string>(resolve => { finishDiff = resolve; }));
    const controller = new AbortController();
    const result = readWorkspaceDiffSummary('workspace', { timeoutMs: 50, run, signal: controller.signal, rejectOnAbort });
    expect(run).toHaveBeenCalledWith(DIFF, 'workspace', 50, expect.any(AbortSignal));
    const signal = run.mock.calls[0][3];
    expect(signal.aborted).toBe(false);
    clock.mockReturnValue(49.5);
    await Promise.all([expect(result).resolves.toBeNull(), vi.advanceTimersByTimeAsync(50)]);
    expect(signal.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    finishDiff('a.ts | 1 +');
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

test('git diff preserves either half when the other command fails', async () => {
  expect(await readWorkspaceDiffSummary('workspace', {
    run: async args => {
      if (args.includes('diff')) return ' a.ts | 1 +';
      throw Object.assign(new Error('untracked failed'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    },
  })).toBe('a.ts | 1 +');
  expect(await readWorkspaceDiffSummary('workspace', {
    run: async args => {
      if (args.includes('ls-files')) return 'new.txt\0partial';
      throw Object.assign(new Error('stat failed'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    },
  })).toBe('Untracked files:\nnew.txt');
});

test.each([false, true])('caller cancellation forwards the abort to git with rejectOnAbort=%s', async rejectOnAbort => {
  const controller = new AbortController();
  let finish!: (output: string) => void;
  const run = vi.fn((_args: string[], _cwd: string, _timeout: number, _signal: AbortSignal) =>
    new Promise<string>(resolve => { finish = resolve; }));
  const pending = readWorkspaceDiffSummary('workspace', { run, signal: controller.signal, rejectOnAbort });
  expect(run).toHaveBeenCalledTimes(1);
  controller.abort();
  expect(run.mock.calls[0][3].aborted).toBe(true);
  if (rejectOnAbort) await expect(pending).rejects.toBe(controller.signal.reason);
  else expect(await pending).toBeNull();
  finish('ignored late stat');
  await Promise.resolve();
  expect(run).toHaveBeenCalledTimes(1);
});

test.each([
  { pid: undefined, settleOnAbort: true },
  { pid: 123, settleOnAbort: true },
  { pid: 123, settleOnAbort: false },
])('git cancellation is bounded without close (pid $pid, rejects on abort $settleOnAbort)', async ({ pid, settleOnAbort }) => {
  vi.useFakeTimers();
  const git = vi.mocked(promisify(execFile));
  const child = Object.assign(new ChildProcess(), { pid });
  git.mockImplementationOnce((_file, _args, options) => Object.assign(new Promise<never>((_resolve, reject) => {
    if (settleOnAbort) {
      options?.signal?.addEventListener('abort', () => reject(new Error('git aborted')), { once: true });
    }
  }), { child }) as ReturnType<typeof git>);
  try {
    const result = vi.fn();
    void readWorkspaceDiffSummary('workspace', { timeoutMs: 50 }).then(result);
    await vi.advanceTimersByTimeAsync(pid === undefined ? 50 : 500);
    expect(result).toHaveBeenCalledExactlyOnceWith(null);
    expect(child.listenerCount('close')).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

function initGit(cwd: string) {
  const run = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  run('init', '--template=');
  run('config', 'color.diff', 'always');
  writeFileSync(join(cwd, 'tracked.txt'), 'before\n');
  run('add', '--', 'tracked.txt');
  writeFileSync(join(cwd, 'tracked.txt'), 'after\n');
}

test('real git handles unborn and non-repository directories, Unicode names and control characters', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff git & test-'));
  try {
    const git = vi.mocked(promisify(execFile));
    git.mockClear();
    expect(await readWorkspaceDiffSummary(root)).toBeNull();
    expect(git.mock.calls.some(([, args]) => args?.includes('diff'))).toBe(false);

    const repo = join(root, 'repo');
    mkdirSync(repo);
    initGit(repo);
    const unicode = 'caf\u00e9.ts';
    writeFileSync(join(repo, unicode), '');
    if (process.platform !== 'win32') writeFileSync(join(repo, 'a\n\nfake.ts'), '');
    git.mockClear();
    const diff = await readWorkspaceDiffSummary(repo);
    expect(diff).toContain('tracked.txt');
    expect(diff?.split('\n')).toContain(unicode);
    expect(diff).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f]/u);
    if (process.platform !== 'win32') {
      expect(diff?.split('\n')).toContain('afake.ts');
      expect(diff?.split('\n')).not.toContain('fake.ts');
    }
    const calls = git.mock.calls.map(([, args]) => args);
    expect(calls.filter(args => args?.includes('diff'))).toEqual([[
      ...GIT_OPTIONS, expect.stringMatching(/^--git-dir=/u), expect.stringMatching(/^--work-tree=/u),
      ...UNBORN_DIFF.slice(GIT_OPTIONS.length),
    ]]);
    expect(calls.at(-1)).toEqual(UNTRACKED);
    for (const [file, , options] of git.mock.calls) {
      expect(isAbsolute(file)).toBe(true);
      const { cwd, shell, windowsHide, timeout, maxBuffer, signal, env } = options!;
      expect(env?.LC_ALL).toBe('C');
      expect(env?.GIT_OPTIONAL_LOCKS).toBe('0');
      expect({ cwd, shell, windowsHide, timeout, maxBuffer, signal }).toEqual({
        cwd: repo,
        shell: false,
        windowsHide: true,
        timeout: expect.any(Number),
        maxBuffer: 256 * 1024,
        signal: expect.any(AbortSignal),
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing git resolution is cached for one minute', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'handoff-missing-git-'));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  vi.stubEnv('PATH', '.');
  vi.resetModules();
  const git = vi.mocked(promisify(execFile));
  git.mockClear();
  try {
    const { readWorkspaceDiffSummary: read } = await import('../src/sessions/handoffSummary');
    expect(await read(workspace)).toBeNull();
    vi.unstubAllEnvs();
    clock.mockReturnValue(159_999);
    expect(await read(workspace)).toBeNull();
    expect(git).not.toHaveBeenCalled();
    clock.mockReturnValue(160_000);
    expect(await read(workspace)).toBeNull();
    expect(git).toHaveBeenCalled();
  } finally {
    clock.mockRestore();
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('real git summarizes unstaged edits without running repository-configured filters', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'handoff-filter-'));
  try {
    initGit(repo);
    const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
    run('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Baseline');
    writeFileSync(join(repo, 'tracked.txt'), 'before\nadded line\n');
    writeFileSync(join(repo, '.gitattributes'), '*.txt filter=custom-fixture\n');
    mkdirSync(join(repo, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo, '.git', 'info', 'attributes'), '*.txt filter=custom-fixture\n');
    const command = 'echo ran > filter-ran';
    run('config', 'filter.custom-fixture.clean', command);
    run('config', 'filter.custom-fixture.smudge', command);
    run('config', 'filter.custom-fixture.process', command);
    run('config', 'filter.custom-fixture.required', 'true');

    const diff = await readWorkspaceDiffSummary(repo);
    expect(existsSync(join(repo, 'filter-ran'))).toBe(false);
    expect(diff).toMatch(/^tracked\.txt +\| +1 \+$/m);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('real git retains stat and early untracked paths when listing exceeds the stdout buffer', { timeout: 15_000 }, async () => {
  const repo = mkdtempSync(join(tmpdir(), 'handoff-overflow-'));
  try {
    initGit(repo);
    for (let i = 0; i < 40; i++) writeFileSync(join(repo, 'early-' + i + '.txt'), '');
    for (let i = 0; i < 2700; i++) writeFileSync(join(repo, 'z' + i + 'x'.repeat(100)), '');
    const diff = await readWorkspaceDiffSummary(repo, { timeoutMs: 10_000 });
    expect(diff).toContain('tracked.txt');
    expect(diff?.match(/early-\d+\.txt/gu)).toHaveLength(40);
    expect(diff).not.toMatch(/^z\d+x/mu);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('reader fallback takes recent dialogue and unique edited paths without tool output', () => {
  const lines: ConvLine[] = Array.from({ length: 14 }, (_, seq) => ({
    seq, ts: seq, kind: seq === 13 ? 'out' : seq % 2 ? 'ai' : 'user', text: 'reader-line-' + seq + '!',
  }));
  const diffs = Array.from({ length: 41 }, (_, i) => ({ path: 'edit-' + i + '.ts', added: 1, removed: 0, unified: 'secret output' }));
  const summary = buildExternalHandoffFallback(lines, [diffs[0], ...diffs]);
  expect(summary.match(/reader-line-/g)).toHaveLength(12);
  expect(summary).toContain('Assistant: reader-line-11!');
  expect(summary).not.toMatch(/reader-line-(0|13)!|secret output/);
  expect(summary.match(/edit-\d+\.ts/g)).toHaveLength(40);
});
