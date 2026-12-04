import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, opendir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { WorktreePreview } from '../../../shared/types';
import { resolveGitBinary } from '../providers/resolveBinary';
import { existingWorkspacePath, normalizeWorkspacePath } from './path';

const TIMEOUT_MS = 5000;
const CLOSE_GRACE_MS = 100;
const PATCH_LIMIT = 512 * 1024;
const STDERR_LIMIT = 16 * 1024;
const FILE_LIMIT = 500;
const LINE_LIMIT = 10_000;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const options = ['--no-pager', '--no-optional-locks', '-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=', '-c', 'submodule.recurse=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];

interface GitLayout {
  root: string;
  gitDir: string;
  common: string;
  objects: string;
  format: 'sha1' | 'sha256';
  identity: string;
}

export interface AgentWorktree {
  original: GitLayout;
  path: string;
  cwd: string;
  base: string;
}

type GitResult = { code: number; out: Buffer; stderr: string; overflow: boolean; revision?: string };
type GitInput = { env?: NodeJS.ProcessEnv; input?: Buffer; hash?: boolean };

function unavailable(): never {
  throw new Error('worktree-unavailable');
}

function strictlyInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function samePath(a: string, b: string): boolean {
  return path.relative(a, b) === '';
}

async function statIfPresent(file: string) {
  try { return await lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_PAGER: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
  };
}

function runGit(cwd: string, args: string[], { env, input, hash }: GitInput = {}): Promise<GitResult> {
  const binary = resolveGitBinary(process.env);
  if (!binary) return Promise.reject(new Error('worktree-unavailable'));
  return new Promise((accept, reject) => {
    const proc = spawn(binary, [...options, ...args], { cwd, env: { ...gitEnvironment(), ...env }, windowsHide: true, shell: false,
      stdio: ['pipe', 'pipe', 'pipe'] });
    const digest = hash ? createHash('sha256') : undefined;
    const output: Buffer[] = [];
    const diagnostics: Buffer[] = [];
    let size = 0;
    let storedDiagnostics = 0;
    let expired = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(stop, TIMEOUT_MS);
    function stop() {
      if (expired) return;
      expired = true;
      proc.kill('SIGKILL');
      grace = setTimeout(() => reject(new Error('worktree-unavailable')), CLOSE_GRACE_MS);
    }
    proc.stdout.on('data', (chunk: Buffer) => {
      if (expired) return;
      digest?.update(chunk);
      if (size + chunk.length <= PATCH_LIMIT) output.push(chunk);
      size += chunk.length;
      // Patch previews hash the entire stream without retaining it past the display limit.
      if (size > PATCH_LIMIT && !digest) stop();
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      if (storedDiagnostics >= STDERR_LIMIT) return;
      const bounded = chunk.subarray(0, STDERR_LIMIT - storedDiagnostics);
      diagnostics.push(bounded);
      storedDiagnostics += bounded.length;
    });
    proc.stdin.on('error', () => { /* Git can close stdin early on failure. */ });
    proc.on('error', () => { expired = true; });
    proc.on('close', code => {
      clearTimeout(timer);
      clearTimeout(grace);
      if (expired || code === null) reject(new Error('worktree-unavailable'));
      else accept({ code, out: Buffer.concat(output), stderr: Buffer.concat(diagnostics).toString('utf8'),
        overflow: size > PATCH_LIMIT, revision: digest?.digest('hex') });
    });
    proc.stdin.end(input);
  });
}

function success(result: GitResult): Buffer {
  if (result.code !== 0) return unavailable();
  return result.out;
}

async function layout(cwd: string): Promise<GitLayout> {
  if (!existingWorkspacePath(cwd)) return unavailable();
  const result = await runGit(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir',
    '--git-common-dir', '--git-path', 'objects', '--show-object-format']);
  const [root, gitDir, common, objects, format, extra] = success(result).toString('utf8').trimEnd().split(/\r?\n/u);
  if (extra !== undefined || (format !== 'sha1' && format !== 'sha256') ||
      ![root, gitDir, common, objects].every(value => value && path.isAbsolute(value))) return unavailable();
  const canonical = await Promise.all([root, gitDir, common, objects].map(value => realpath(value)));
  const locations = await Promise.all(canonical.map(value => stat(value, { bigint: true })));
  if (locations.some(value => !value.isDirectory())) return unavailable();
  const identity = locations.map(value => `${value.dev}:${value.ino}`).join('/');
  return { root: canonical[0], gitDir: canonical[1], common: canonical[2], objects: canonical[3], format, identity };
}

async function head(cwd: string): Promise<string> {
  const commit = success(await runGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])).toString('ascii').trim();
  return oidPattern.test(commit) ? commit : unavailable();
}

function sameRepo(a: GitLayout, b: GitLayout): boolean {
  return a.format === b.format && samePath(a.common, b.common) && samePath(a.objects, b.objects);
}

const safeCoreConfig: Record<string, RegExp> = {
  autocrlf: /^(true|false|input)$/iu, eol: /^(lf|crlf|native)$/iu, filemode: /^(true|false)$/iu,
  symlinks: /^(true|false)$/iu, ignorecase: /^(true|false)$/iu, precomposeunicode: /^(true|false)$/iu,
};

async function conversionOptions(original: GitLayout): Promise<string[]> {
  const values = await runGit(original.root, ['config', '--local', '--no-includes', '--get-regexp',
    '^core\\.(autocrlf|eol|filemode|symlinks|ignorecase|precomposeunicode)$']);
  if (values.code === 1) return [];
  return success(values).toString('utf8').split(/\r?\n/u).flatMap(line => {
    const match = /^core\.([a-z]+) ([a-z]+)$/iu.exec(line);
    if (!match || !Object.hasOwn(safeCoreConfig, match[1]) || !safeCoreConfig[match[1]].test(match[2])) return [];
    return ['-c', `core.${match[1]}=${match[2]}`];
  });
}

function filePreview(patch: Buffer, stat: Buffer): WorktreePreview['files'] | null {
  let lineEnd = -1;
  for (let i = 0; i <= LINE_LIMIT; i++) {
    lineEnd = patch.indexOf(10, lineEnd + 1);
    if (lineEnd === -1) break;
  }
  if (lineEnd !== -1) return null;
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let entries: string[];
  let sections: string[];
  try {
    entries = decode.decode(stat).split('\0');
    sections = decode.decode(patch).split(/(?<=\n)(?=diff --git )/u);
  } catch { return null; }
  if (entries.pop() !== '' || entries.length > FILE_LIMIT || (entries.length && entries.length !== sections.length)) return null;
  const files: WorktreePreview['files'] = [];
  for (const [index, entry] of entries.entries()) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/su.exec(entry);
    const unified = sections[index];
    // Applying a Gitlink without --index may ignore the submodule update entirely.
    if (!match || !unified.startsWith('diff --git ') || /^(?:(?:new file|deleted file|old|new) mode 160000|index [a-f0-9.]+ 160000)$/mu.test(unified)) return null;
    const file = match[3];
    if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || file.split('/').some(part => part === '..')) return null;
    files.push({ path: file, added: Number(match[1]) || 0, removed: Number(match[2]) || 0, unified });
  }
  return files.length || !patch.length ? files : null;
}

export interface WorktreePatch {
  preview: WorktreePreview;
  patch: Buffer | null;
}

export function createAgentWorktrees(dataDir: string) {
  async function root(): Promise<string> {
    if (!normalizeWorkspacePath(dataDir)) return unavailable();
    await mkdir(dataDir, { recursive: true });
    const folder = path.join(await realpath(dataDir), 'worktrees');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    if (!samePath(folder, await realpath(folder))) return unavailable();
    return folder;
  }

  async function owned(folder: string, target: string): Promise<string> {
    if (!strictlyInside(folder, target)) return unavailable();
    const canonical = await realpath(target);
    if (!strictlyInside(folder, canonical) || !samePath(canonical, target) || !samePath(folder, await realpath(folder))) return unavailable();
    return canonical;
  }

  async function insideWorktree(tree: AgentWorktree): Promise<string> {
    const folder = await root();
    if (!uuidPattern.test(path.basename(tree.path)) || !samePath(folder, path.dirname(tree.path))) return unavailable();
    return folder;
  }

  async function originalLayout(tree: AgentWorktree): Promise<GitLayout> {
    const actual = await layout(tree.original.root);
    if (!sameRepo(tree.original, actual) || !samePath(tree.original.root, actual.root) ||
        !samePath(tree.original.gitDir, actual.gitDir) || tree.original.identity !== actual.identity) return unavailable();
    return actual;
  }

  async function childLayout(tree: AgentWorktree): Promise<GitLayout> {
    await owned(await insideWorktree(tree), tree.path);
    const actual = await layout(tree.path);
    if (!sameRepo(tree.original, actual) || !samePath(tree.path, actual.root) ||
        !samePath(path.join(actual.common, 'worktrees', path.basename(tree.path)), actual.gitDir)) return unavailable();
    return actual;
  }

  async function isolated<T>(original: GitLayout, checkout: string,
    action: (run: (args: string[], input?: GitInput) => Promise<GitResult>) => Promise<T>): Promise<T> {
    const folder = await root();
    const scratch = await mkdtemp(path.join(folder, 'review-'));
    try {
      const objectInfo = path.join(scratch, 'objects', 'info');
      const version = original.format === 'sha256' ? '1\n[extensions]\nobjectFormat = sha256' : '0';
      if (/[\r\n]/u.test(original.objects)) return unavailable();
      await mkdir(objectInfo, { recursive: true });
      await mkdir(path.join(scratch, 'refs'));
      await writeFile(path.join(scratch, 'HEAD'), 'ref: refs/heads/review\n');
      await writeFile(path.join(scratch, 'config'), `[core]\nrepositoryFormatVersion = ${version}\n`);
      await writeFile(path.join(objectInfo, 'alternates'), `${original.objects.replaceAll(path.sep, '/')}\n`);
      const config = await conversionOptions(original);
      const index = path.join(scratch, 'index');
      const run = (args: string[], input: GitInput = {}) => runGit(checkout,
        [`--git-dir=${scratch}`, `--work-tree=${checkout}`, ...config, ...args], { ...input, env: { GIT_INDEX_FILE: index, ...input.env } });
      return await action(run);
    } finally {
      await rm(await owned(folder, scratch), { force: true, recursive: true });
    }
  }

  const service = {
    available(workspace: string): boolean {
      const binary = resolveGitBinary(process.env);
      if (!binary || !existingWorkspacePath(workspace)) return false;
      const result = spawnSync(binary, [...options, 'rev-parse', '--show-toplevel', '--verify', 'HEAD^{commit}'], {
        cwd: workspace, env: gitEnvironment(), timeout: TIMEOUT_MS, maxBuffer: STDERR_LIMIT, encoding: 'utf8',
        windowsHide: true, shell: false, killSignal: 'SIGKILL',
      });
      if (result.status !== 0) return false;
      const [top, commit, extra] = result.stdout.trimEnd().split(/\r?\n/u);
      return extra === undefined && path.isAbsolute(top ?? '') && oidPattern.test(commit ?? '');
    },

    async allocate(workspace: string, record: (tree: AgentWorktree) => void, parentCwd = workspace): Promise<AgentWorktree> {
      const folder = await root();
      const original = await layout(workspace);
      if (strictlyInside(original.root, folder) || strictlyInside(folder, original.root) || samePath(folder, original.root)) return unavailable();
      const parent = await realpath(parentCwd);
      if (!samePath(original.root, parent) && !strictlyInside(original.root, parent)) return unavailable();
      const base = await head(original.root);
      const target = path.join(folder, randomUUID());
      const tree = { original, path: target, cwd: path.join(target, path.relative(original.root, parent)), base };
      // Journal the allocation before Git creates any persistent worktree state.
      record(tree);
      success(await runGit(original.root, ['worktree', 'add', '--detach', '--no-checkout', '--', target, base]));
      const child = await childLayout(tree);
      await isolated(original, target, async run => {
        const env = { GIT_INDEX_FILE: path.join(child.gitDir, 'index') };
        success(await run(['read-tree', base], { env }));
        success(await run(['checkout-index', '--all'], { env }));
      });
      if (!existingWorkspacePath(tree.cwd) || !samePath(tree.cwd, await realpath(tree.cwd))) return unavailable();
      return tree;
    },

    async preview(tree: AgentWorktree): Promise<WorktreePatch> {
      const child = await childLayout(tree);
      const original = await originalLayout(tree);
      const childHead = await head(tree.path);
      if (!oidPattern.test(tree.base)) return unavailable();
      return isolated(original, tree.path, async run => {
        success(await run(['read-tree', childHead]));
        const exclude = path.join(original.common, 'info', 'exclude');
        const excludeStat = await statIfPresent(exclude);
        const ignore = excludeStat?.isFile() && samePath(exclude, await realpath(exclude)) ? ['-c', `core.excludesFile=${exclude}`] : [];
        success(await run([...ignore, 'add', '--all', '--', '.']));
        const diff = ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
          '--ignore-submodules=none', '--src-prefix=a/', '--dst-prefix=b/'];
        const output = await run([...diff, '--binary', '--full-index', tree.base, '--'], { hash: true });
        const patch = success(output);
        const stats = output.overflow ? null : success(await run([...diff, '--numstat', '-z', tree.base, '--']));
        const files = stats && filePreview(patch, stats);
        // A replaced worktree or its administrative directory cannot authorize a preview.
        if (child.identity !== (await childLayout(tree)).identity) return unavailable();
        return { preview: { revision: output.revision!, files: files ?? [], unassigned: [], truncated: !files }, patch: files ? patch : null };
      });
    },

    async apply(tree: AgentWorktree, patch: Buffer, files: string[], beforeApply: () => void, reverse = false):
    Promise<{ applied: boolean; conflictPaths?: string[] }> {
      const original = await originalLayout(tree);
      if (!patch.length) return { applied: true };
      return isolated(original, original.root, async run => {
        const flags = ['apply', '--whitespace=nowarn', ...(reverse ? ['--reverse'] : [])];
        const checked = await run([...flags, '--check', '-'], { input: patch });
        if (checked.code !== 0) {
          const lines = checked.stderr.split(/\r?\n/u);
          const conflicts = files.filter(file => lines.some(line => line.startsWith(`error: patch failed: ${file}:`) ||
            line.startsWith(`error: ${file}:`) || line === `error: ${file}: already exists in working directory`));
          return { applied: false, conflictPaths: conflicts.length ? conflicts : files };
        }
        if (!reverse) {
          // If both directions already fit, a crash could make a reverse check mistake pre-existing
          // content for a successful merge. Keep the worktree for review instead of journaling ambiguity.
          const alreadyFits = await run([...flags, '--reverse', '--check', '-'], { input: patch });
          if (alreadyFits.code === 0) return { applied: false, conflictPaths: files };
          beforeApply();
          const applied = await run([...flags, '-'], { input: patch });
          if (applied.code !== 0) return { applied: false, conflictPaths: files };
        }
        return { applied: true };
      });
    },

    async remove(tree: AgentWorktree, expectedRevision?: string): Promise<void> {
      const folder = await insideWorktree(tree);
      const original = await originalLayout(tree);
      if (!await statIfPresent(tree.path)) {
        // A previous removal can finish before its database update. Do not delete anything here.
        const registration = path.join(original.common, 'worktrees', path.basename(tree.path));
        if (await statIfPresent(registration)) return unavailable();
        return;
      }
      await childLayout(tree);
      if (process.platform === 'win32') await rejectDirectoryLinks(tree.path);
      if (expectedRevision && (await service.preview(tree)).preview.revision !== expectedRevision) throw new Error('worktree-stale');
      await owned(folder, tree.path);
      success(await runGit(original.root, ['worktree', 'remove', '--force', '--', tree.path]));
    },
  };
  return service;
}

// Git for Windows can encounter junctions during recursive removal. Refuse them before deleting.
async function rejectDirectoryLinks(folder: string): Promise<void> {
  const deadline = Date.now() + TIMEOUT_MS;
  const pending = [folder];
  let seen = 0;
  while (pending.length) {
    const current = pending.pop()!;
    for await (const entry of await opendir(current)) {
      if (++seen > 100_000 || Date.now() > deadline) return unavailable();
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(file);
      if (entry.isSymbolicLink() && (await statIfPresent(file))?.isSymbolicLink()) {
        const target = await realpath(file).catch(() => null);
        if (target && (await statIfPresent(target))?.isDirectory()) return unavailable();
      }
    }
  }
}
