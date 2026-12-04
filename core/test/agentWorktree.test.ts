import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createAgentWorktrees } from '../src/workspaces/agentWorktree';

let scratch: string;
let original: string;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'core.autocrlf=false', ...args], {
    cwd, timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratch, 'no-config'), GIT_TERMINAL_PROMPT: '0' },
  });
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'dashboard-worktree-'));
  original = join(scratch, 'original');
  mkdirSync(original);
  git(original, 'init', '--initial-branch=main');
  writeFileSync(join(original, 'tracked.txt'), 'base\n');
  writeFileSync(join(original, '.gitignore'), '*.ignored\n');
  git(original, 'add', '.');
  git(original, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base');
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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
