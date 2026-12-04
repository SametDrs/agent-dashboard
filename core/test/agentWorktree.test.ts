import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createAgentWorktrees } from '../src/workspaces/agentWorktree';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, lstat: vi.fn(actual.lstat), realpath: vi.fn(actual.realpath) };
});
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

let scratch: string;
let original: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', ...args], {
    cwd, timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratch, 'no-config'), GIT_TERMINAL_PROMPT: '0' },
  });
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'dashboard-worktree-'));
  original = join(scratch, 'original');
  mkdirSync(original);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(scratch, 'no-config'));
  git(original, 'init', '--initial-branch=main');
  writeFileSync(join(original, 'tracked.txt'), 'base\n');
  writeFileSync(join(original, '.gitignore'), '*.ignored\n');
  git(original, 'add', '.');
  git(original, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base');
});

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(spawn).mockReset();
  vi.mocked(fs.lstat).mockReset();
  vi.mocked(fs.realpath).mockReset();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('a Git spawn error settles even when the child never emits close', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill: vi.fn() });
  vi.mocked(spawn).mockImplementationOnce(() => {
    queueMicrotask(() => child.emit('error', new Error('spawn failed')));
    return child as unknown as ReturnType<typeof spawn>;
  });
  expect(await createAgentWorktrees(join(scratch, 'data')).available(original)).toBe(false);
});

test.each(['checkout-index', 'add'] as const)('%s gets the long timeout and settles even without a close event', async command => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill: vi.fn() });
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  let spawned!: () => void;
  const started = new Promise<void>(resolve => { spawned = resolve; });
  const service = createAgentWorktrees(join(scratch, 'data'));
  const allocated = command === 'add' ? await service.allocate(original, () => {}) : null;
  vi.mocked(spawn).mockImplementation((file, args, options) => {
    if (Array.isArray(args) && args.includes(command)) {
      vi.useFakeTimers();
      spawned();
      return child as unknown as ReturnType<typeof spawn>;
    }
    return actual.spawn(file, args as string[], options);
  });
  let location = allocated?.path;
  const operation = (allocated ? service.preview(allocated) : service.allocate(original, tree => { location = tree.path; }))
    .catch((error: Error) => error.message);
  await started;
  await vi.advanceTimersByTimeAsync(5000);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(55_000);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  await vi.advanceTimersByTimeAsync(100);
  vi.useRealTimers();
  expect(await operation).toBe('worktree-unavailable');
  expect(existsSync(location!)).toBe(!!allocated);
});

test('a failed apply with the whole forward patch still applicable reports a conflict', async () => {
  const service = createAgentWorktrees(join(scratch, 'data'));
  const tree = await service.allocate(original, () => {});
  writeFileSync(join(tree.path, 'tracked.txt'), 'edited\n');
  const { patch } = await service.preview(tree);
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  vi.mocked(spawn).mockImplementation((file, args, options) => {
    if (!Array.isArray(args) || !args.includes('apply') || args.includes('--check')) return actual.spawn(file, args as string[], options);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    queueMicrotask(() => child.emit('close', 1));
    return child as unknown as ReturnType<typeof spawn>;
  });
  const journal = vi.fn();
  expect(await service.apply(tree, patch!, ['tracked.txt'], journal)).toEqual({ applied: false, conflictPaths: ['tracked.txt'] });
  expect(journal).toHaveBeenCalledOnce();
  expect(readFileSync(join(original, 'tracked.txt'), 'utf8')).toBe('base\n');
});

test('honors effective conversion and excludes while isolating hooks and diff programs', async () => {
  const home = join(scratch, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(home, '.gitconfig'));
  const globalIgnore = join(home, 'ignore');
  writeFileSync(globalIgnore, '*.global-ignore\n');
  writeFileSync(join(home, '.gitconfig'), `[core]\n\tautocrlf = true\n\texcludesFile = "${globalIgnore.replaceAll('\\', '/')}"\n\tfsmonitor = missing-fsmonitor\n[diff]\n\texternal = missing-diff\n[diff "test"]\n\ttextconv = missing-textconv\n[filter "test"]\n\tclean = missing-clean\n\trequired = true\n`);
  const hooks = join(scratch, 'hooks');
  mkdirSync(hooks);
  const hook = join(hooks, 'post-checkout');
  writeFileSync(hook, '#!/bin/sh\nprintf "executed" > hook-ran\n', { mode: 0o700 });
  git(original, 'config', 'core.hooksPath', hooks);
  git(original, 'config', 'core.fsmonitor', hook);
  git(original, 'config', 'diff.test.textconv', hook);
  writeFileSync(join(original, '.git', 'info', 'exclude'), '*.repo-ignore\n');
  writeFileSync(join(original, '.gitattributes'), '*.txt diff=test filter=test\n');
  git(original, 'add', '.gitattributes');
  git(original, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Attributes');
  writeFileSync(join(original, 'tracked.txt'), 'base\r\n');
  const service = createAgentWorktrees(join(scratch, 'data'));
  const tree = await service.allocate(original, () => {});
  expect(readFileSync(join(tree.path, 'tracked.txt'), 'utf8')).toBe('base\r\n');
  writeFileSync(join(tree.path, 'tracked.txt'), 'edited\r\n');
  writeFileSync(join(tree.path, 'skip.global-ignore'), 'excluded\n');
  writeFileSync(join(tree.path, 'skip.repo-ignore'), 'excluded\n');
  const { preview, patch } = await service.preview(tree);
  expect(preview.files.map(file => file.path)).toEqual(['tracked.txt']);
  expect(await service.apply(tree, patch!, ['tracked.txt'], () => {})).toMatchObject({ applied: true });
  expect(readFileSync(join(original, 'tracked.txt'), 'utf8')).toBe('edited\r\n');
  expect(existsSync(join(tree.path, 'hook-ran'))).toBe(false);
  expect(existsSync(join(original, 'hook-ran'))).toBe(false);
});

test('rejects directory junctions in preview and at the worktree root during cleanup', async () => {
  const service = createAgentWorktrees(join(scratch, 'data'));
  const tree = await service.allocate(original, () => {});
  const linked = join(tree.path, 'linked');
  let simulated = false;
  try {
    symlinkSync(original, linked, 'junction');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    // The Windows test sandbox can deny junction creation. Exercise the same lstat/realpath branch.
    simulated = true;
    mkdirSync(linked);
    const { lstat, realpath } = await vi.importActual<typeof fs>('node:fs/promises');
    vi.mocked(fs.lstat).mockImplementation(async (target, options) => {
      const actual = await lstat(target, options);
      return target === linked || target === tree.path && !existsSync(join(tree.path, '.git'))
        ? Object.assign(actual!, { isSymbolicLink: () => true, isDirectory: () => false }) : actual;
    });
    vi.mocked(fs.realpath).mockImplementation((target, options) => realpath(target === linked ? original : target, options));
  }
  await expect(service.preview(tree)).rejects.toThrow('worktree-unavailable');
  rmSync(linked, { recursive: true });
  rmSync(tree.path, { recursive: true });
  if (simulated) mkdirSync(tree.path);
  else symlinkSync(original, tree.path, 'junction');
  await expect(service.remove(tree)).rejects.toThrow('worktree-unavailable');
  expect(readFileSync(join(original, 'tracked.txt'), 'utf8')).toBe('base\n');
});

test('reports files hidden by an uninitialized gitlink and blocks apply', async () => {
  const commit = git(original, 'rev-parse', 'HEAD').toString().trim();
  git(original, 'update-index', '--add', '--cacheinfo', `160000,${commit},module`);
  git(original, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Gitlink');
  const service = createAgentWorktrees(join(scratch, 'data'));
  const tree = await service.allocate(original, () => {});
  mkdirSync(join(tree.path, 'module', 'nested'), { recursive: true });
  writeFileSync(join(tree.path, 'module', 'nested', 'hidden.txt'), 'child output\n');
  expect(await service.preview(tree)).toMatchObject({
    patch: null, preview: { submodulePaths: ['module/nested/hidden.txt'], unassigned: ['module/nested/hidden.txt'] },
  });
});

test('previews and applies binary, deletion and non-ASCII changes without committing', async () => {
  const service = createAgentWorktrees(join(scratch, 'data'));
  const tree = await service.allocate(original, () => {});
  const base = git(original, 'rev-parse', 'HEAD').toString();
  expect((await service.preview(tree)).patch).toHaveLength(0);
  rmSync(join(tree.path, 'tracked.txt'));
  const binary = Buffer.from([0, 0xff, 1, 2]);
  writeFileSync(join(tree.path, 'değişim.bin'), binary);
  const { preview, patch } = await service.preview(tree);
  expect(preview.files.map(file => file.path)).toEqual(['değişim.bin', 'tracked.txt']);
  expect(preview.files[0].unified).toContain('değişim.bin');
  expect(await service.apply(tree, patch!, preview.files.map(file => file.path), () => {})).toMatchObject({ applied: true });
  expect(readFileSync(join(original, 'değişim.bin'))).toEqual(binary);
  expect(existsSync(join(original, 'tracked.txt'))).toBe(false);
  expect(git(original, 'rev-parse', 'HEAD').toString()).toBe(base);
});

test('falls back to the worktree root for an untracked parent cwd', async () => {
  const service = createAgentWorktrees(join(scratch, 'data'));
  const subfolder = join(original, 'untracked');
  mkdirSync(subfolder);
  const tree = await service.allocate(original, () => {}, subfolder);
  expect(tree.cwd).toBe(tree.path);
});

test('refuses cleanup when the registered path resolves outside the worktree root', async () => {
  const service = createAgentWorktrees(join(scratch, 'data'));
  const other = createAgentWorktrees(join(scratch, 'other-data'));
  const tree = await other.allocate(original, () => {});
  await expect(service.remove(tree)).rejects.toThrow('worktree-unavailable');
  expect(readFileSync(join(tree.path, 'tracked.txt'), 'utf8')).toBe('base\n');
  expect(existsSync(tree.path)).toBe(true);
});

test('preview leaves the user and child indexes unchanged and includes untracked non-ignored files and commits', async () => {
  const service = createAgentWorktrees(join(scratch, 'data'));
  const tree = await service.allocate(original, () => {});
  const index = join(original, '.git', 'index');
  const childIndex = git(tree.cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index').toString().trim();
  writeFileSync(join(original, 'staged.txt'), 'staged parent content\n');
  git(original, 'add', 'staged.txt');
  writeFileSync(join(tree.cwd, 'tracked.txt'), 'committed child content\n');
  git(tree.cwd, 'add', 'tracked.txt');
  git(tree.cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Child');
  writeFileSync(join(tree.cwd, 'staged-child.txt'), 'staged child content\n');
  git(tree.cwd, 'add', 'staged-child.txt');
  writeFileSync(join(tree.cwd, 'new file.txt'), 'shell output\n');
  writeFileSync(join(tree.cwd, 'skip.ignored'), 'ignored content\n');
  const before = readFileSync(index);
  const childBefore = readFileSync(childIndex);
  const { preview, patch } = await service.preview(tree);
  expect(preview.files.map(file => file.path)).toEqual(['new file.txt', 'staged-child.txt', 'tracked.txt']);
  expect(patch?.toString()).toContain('+shell output');
  expect(readFileSync(index)).toEqual(before);
  expect(readFileSync(childIndex)).toEqual(childBefore);
  expect(readFileSync(join(original, 'tracked.txt'), 'utf8')).toBe('base\n');
});

test('checkout and preview do not require repository filter programs', async () => {
  writeFileSync(join(original, '.gitattributes'), '*.txt filter=external-worktree-test\n');
  git(original, 'add', '.gitattributes');
  git(original, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Attributes');
  for (const phase of ['clean', 'smudge']) git(original, 'config', `filter.external-worktree-test.${phase}`, 'missing-test-program');
  git(original, 'config', 'filter.external-worktree-test.required', 'true');
  const service = createAgentWorktrees(join(scratch, 'data'));
  const tree = await service.allocate(original, () => {});
  writeFileSync(join(tree.cwd, 'tracked.txt'), 'edited\n');
  expect((await service.preview(tree)).preview).toMatchObject({ truncated: false, files: [{ path: 'tracked.txt' }] });
  expect(readFileSync(join(original, 'tracked.txt'), 'utf8')).toBe('base\n');
});
