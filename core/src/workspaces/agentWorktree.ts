import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, opendir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { WorktreePreview } from '../../../shared/types';
import { resolveGitBinary } from '../providers/resolveBinary';
import { existingWorkspacePath, normalizeWorkspacePath } from './path';

const TIMEOUT_MS = 5000;
const KILL_GRACE_MS = 100;
const IO_TIMEOUT_MS = 60_000;
const PATCH_LIMIT = 512 * 1024;
const STDERR_LIMIT = 16 * 1024;
const FILE_LIMIT = 500;
const LINE_LIMIT = 10_000;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const options = ['--no-pager', '--no-optional-locks', '-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false',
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
type GitInput = { env?: NodeJS.ProcessEnv; input?: Buffer; hash?: boolean; timeout?: number; effectiveConfig?: boolean;
  onOutput?: (chunk: Buffer) => void };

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

function gitEnvironment(noConfig: string, effectiveConfig: boolean): NodeJS.ProcessEnv {
  const config = effectiveConfig
    ? Object.fromEntries(Object.entries(process.env).filter(([key]) => /^GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)$/iu.test(key)))
    : { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: noConfig };
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
    ...config, LC_ALL: 'C', GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_PAGER: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0',
  };
}

function runGit(cwd: string, args: string[], hooks: string, noConfig: string,
  { env, input, hash, timeout = TIMEOUT_MS, effectiveConfig = false, onOutput }: GitInput = {}): Promise<GitResult> {
  const binary = resolveGitBinary(process.env);
  if (!binary) return Promise.reject(new Error('worktree-unavailable'));
  return new Promise((accept, reject) => {
    const proc = spawn(binary, [...options, '-c', `core.hooksPath=${hooks}`, ...args], {
      cwd, env: { ...gitEnvironment(noConfig, effectiveConfig), ...env }, windowsHide: true, shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const digest = hash ? createHash('sha256') : undefined;
    const output: Buffer[] = [];
    const diagnostics: Buffer[] = [];
    let size = 0;
    let storedDiagnostics = 0;
    let finished = false;
    let timedOut = false;
    let killGrace: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(stop, timeout);
    function fail() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(killGrace);
      reject(new Error('worktree-unavailable'));
    }
    function stop() {
      if (finished || timedOut) return;
      timedOut = true;
      killGrace = setTimeout(fail, KILL_GRACE_MS);
      try { proc.kill('SIGKILL'); } catch { /* The child may already have exited. */ }
    }
    proc.stdout.on('data', (chunk: Buffer) => {
      if (finished || timedOut) return;
      if (onOutput) {
        try { onOutput(chunk); } catch { stop(); }
        return;
      }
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
    proc.on('error', fail);
    proc.on('close', code => {
      if (finished) return;
      if (timedOut || code === null) { fail(); return; }
      finished = true;
      clearTimeout(timer);
      accept({ code, out: Buffer.concat(output), stderr: Buffer.concat(diagnostics).toString('utf8'),
        overflow: size > PATCH_LIMIT, revision: digest?.digest('hex') });
    });
    proc.stdin.end(input);
  });
}

function success(result: GitResult): Buffer {
  if (result.code !== 0) return unavailable();
  return result.out;
}

type GitRunner = (cwd: string, args: string[], input?: GitInput) => Promise<GitResult>;

async function layout(git: GitRunner, cwd: string): Promise<GitLayout> {
  if (!existingWorkspacePath(cwd)) return unavailable();
  const result = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir',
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

async function head(git: GitRunner, cwd: string): Promise<string> {
  const commit = success(await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'])).toString('ascii').trim();
  return oidPattern.test(commit) ? commit : unavailable();
}

function sameRepo(a: GitLayout, b: GitLayout): boolean {
  return a.format === b.format && samePath(a.common, b.common) && samePath(a.objects, b.objects);
}

const conversion: Record<string, RegExp> = {
  autocrlf: /^(true|false|input)$/iu, eol: /^(lf|crlf|native)$/iu, safecrlf: /^(true|false|warn)$/iu,
};

async function conversionOptions(git: GitRunner, original: GitLayout): Promise<string[]> {
  const local = await git(original.root, ['config', '--local', '--no-includes', '--get-regexp',
    '^core\\.(filemode|symlinks|ignorecase|precomposeunicode)$']);
  const options = local.code === 1 ? [] : success(local).toString('utf8').split(/\r?\n/u).flatMap(line => {
    const match = /^core\.([a-z]+) (true|false)$/iu.exec(line);
    if (!match) return [];
    return ['-c', `core.${match[1]}=${match[2]}`];
  });
  const effective = await Promise.all(Object.entries(conversion).map(async ([key, allowed]) => {
    const result = await git(original.root, ['config', '--type=bool-or-str', '--get', `core.${key}`], { effectiveConfig: true });
    if (result.code === 1) return [];
    const value = success(result).toString('utf8').trim();
    return allowed.test(value) ? ['-c', `core.${key}=${value}`] : [];
  }));
  return [...options, ...effective.flat()];
}

async function configureExcludes(git: GitRunner, original: GitLayout, scratch: string): Promise<string> {
  const result = await git(original.root, ['config', '--null', '--path', '--get', 'core.excludesFile'], { effectiveConfig: true });
  const origin = result.code === 1
    ? path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || homedir(), '.config'), 'git', 'ignore')
    : success(result).toString('utf8').slice(0, -1);
  const global = path.join(scratch, 'global-exclude');
  const copy = async (source: string, target: string) => {
    try { await copyFile(source, target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  };
  await mkdir(path.join(scratch, 'info'));
  await copy(path.join(original.common, 'info', 'exclude'), path.join(scratch, 'info', 'exclude'));
  if (origin) await copy(path.resolve(original.root, origin), global);
  return global;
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
    if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file) ||
        file.split(process.platform === 'win32' ? /[/\\]/u : '/').includes('..')) return null;
    files.push({ path: file, added: Number(match[1]) || 0, removed: Number(match[2]) || 0, unified });
  }
  return files.length || !patch.length ? files : null;
}

export interface WorktreePatch {
  preview: WorktreePreview;
  patch: Buffer | null;
}

type ApplyResult = { applied: true } | { applied: false; conflictPaths: string[]; partial?: true };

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

  const git: GitRunner = async (cwd, args, input) => {
    const folder = await root();
    const hooks = path.join(folder, 'empty-hooks');
    await mkdir(hooks, { recursive: true, mode: 0o700 });
    await owned(folder, hooks);
    const dir = await opendir(hooks);
    try { if (await dir.read()) return unavailable(); }
    finally { await dir.close(); }
    return runGit(cwd, args, hooks, path.join(hooks, 'global-config'), input);
  };

  async function removeScratch(folder: string, scratch: string): Promise<void> {
    try {
      await rm(await owned(folder, scratch), { force: true, recursive: true, maxRetries: 2, retryDelay: 50 });
    } catch { /* Startup can retry cleanup of a scratch directory. */ }
  }

  async function insideWorktree(tree: AgentWorktree): Promise<string> {
    const folder = await root();
    if (!uuidPattern.test(path.basename(tree.path)) || !samePath(folder, path.dirname(tree.path))) return unavailable();
    return folder;
  }

  async function originalLayout(tree: AgentWorktree): Promise<GitLayout> {
    const actual = await layout(git, tree.original.root);
    if (!sameRepo(tree.original, actual) || !samePath(tree.original.root, actual.root) ||
        !samePath(tree.original.gitDir, actual.gitDir) || tree.original.identity !== actual.identity) return unavailable();
    return actual;
  }

  async function childLayout(tree: AgentWorktree): Promise<GitLayout> {
    await owned(await insideWorktree(tree), tree.path);
    const actual = await layout(git, tree.path);
    if (!sameRepo(tree.original, actual) || !samePath(tree.path, actual.root) ||
        !samePath(path.join(actual.common, 'worktrees', path.basename(tree.path)), actual.gitDir)) return unavailable();
    return actual;
  }

  async function isolated<T>(original: GitLayout, checkout: string,
    action: (run: (args: string[], input?: GitInput) => Promise<GitResult>, scratch: string) => Promise<T>): Promise<T> {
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
      const config = await conversionOptions(git, original);
      const index = path.join(scratch, 'index');
      const run = (args: string[], input: GitInput = {}) => git(checkout,
        [`--git-dir=${scratch}`, `--work-tree=${checkout}`, ...config, ...args], { ...input, env: { GIT_INDEX_FILE: index, ...input.env } });
      return await action(run, scratch);
    } finally {
      await removeScratch(folder, scratch);
    }
  }

  const service = {
    async sweep(): Promise<void> {
      const folder = await root();
      for await (const entry of await opendir(folder)) {
        if (entry.isDirectory() && entry.name.startsWith('review-')) {
          await removeScratch(folder, path.join(folder, entry.name));
        }
      }
    },

    async available(workspace: string): Promise<boolean> {
      const folder = normalizeWorkspacePath(workspace);
      if (!folder) return false;
      try {
        if (!(await stat(folder.path)).isDirectory()) return false;
        const result = await git(folder.path, ['rev-parse', '--show-toplevel', '--verify', 'HEAD^{commit}']);
        const [top, commit, extra] = success(result).toString('utf8').trimEnd().split(/\r?\n/u);
        return extra === undefined && path.isAbsolute(top ?? '') && oidPattern.test(commit ?? '');
      } catch { return false; }
    },

    async allocate(workspace: string, record: (tree: AgentWorktree) => void, parentCwd = workspace): Promise<AgentWorktree> {
      const folder = await root();
      const original = await layout(git, workspace);
      if (strictlyInside(original.root, folder) || strictlyInside(folder, original.root) || samePath(folder, original.root)) return unavailable();
      const parent = await realpath(parentCwd);
      if (!samePath(original.root, parent) && !strictlyInside(original.root, parent)) return unavailable();
      const base = await head(git, original.root);
      const target = path.join(folder, randomUUID());
      const relative = path.relative(original.root, parent).split(path.sep).join('/');
      const kind = relative ? await git(original.root, ['cat-file', '-t', `${base}:${relative}`]) : null;
      const cwd = kind?.code === 0 && kind.out.toString('ascii').trim() === 'tree' ? path.join(target, relative) : target;
      const tree = { original, path: target, cwd, base };
      // Journal the allocation before Git creates any persistent worktree state.
      record(tree);
      try {
        success(await git(original.root, ['worktree', 'add', '--detach', '--no-checkout', '--', target, base]));
        const child = await childLayout(tree);
        await isolated(original, target, async run => {
          const env = { GIT_INDEX_FILE: path.join(child.gitDir, 'index') };
          success(await run(['read-tree', base], { env, timeout: IO_TIMEOUT_MS }));
          success(await run(['checkout-index', '--all'], { env, timeout: IO_TIMEOUT_MS }));
        });
        if (!existingWorkspacePath(tree.cwd) || !samePath(tree.cwd, await realpath(tree.cwd))) return unavailable();
        return tree;
      } catch (error) {
        try { await service.remove(tree, true); } catch { /* The allocation journal is retried at startup. */ }
        throw error;
      }
    },

    async preview(tree: AgentWorktree): Promise<WorktreePatch> {
      const child = await childLayout(tree);
      const original = await originalLayout(tree);
      const childHead = await head(git, tree.path);
      if (!oidPattern.test(tree.base)) return unavailable();
      return isolated(original, tree.path, async (run, scratch) => {
        const excludes = await configureExcludes(git, original, scratch);
        success(await run(['read-tree', childHead], { timeout: IO_TIMEOUT_MS }));
        const gitlinks = new Set<string>();
        let tail = '';
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        success(await run(['ls-files', '--stage', '-z'], { timeout: IO_TIMEOUT_MS, onOutput: chunk => {
          const rows = (tail + decoder.decode(chunk, { stream: true })).split('\0');
          tail = rows.pop()!;
          if (tail.length > 64 * 1024) return unavailable();
          for (const row of rows) {
            if (row.startsWith('160000 ')) {
              if (gitlinks.size >= FILE_LIMIT) return unavailable();
              gitlinks.add(row.slice(row.indexOf('\t') + 1));
            }
          }
        } }));
        const submodulePaths = await scanWorktree(tree.path, gitlinks);
        success(await run(['-c', `core.excludesFile=${excludes}`, 'add', '--all', '--', '.'], { timeout: IO_TIMEOUT_MS }));
        const diff = ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
          '--ignore-submodules=none', '--src-prefix=a/', '--dst-prefix=b/'];
        const output = await run([...diff, '--binary', '--full-index', tree.base, '--'], { hash: true, timeout: IO_TIMEOUT_MS });
        const patch = success(output);
        const stats = output.overflow ? null : success(await run([...diff, '--numstat', '-z', tree.base, '--'], { timeout: IO_TIMEOUT_MS }));
        const files = stats && filePreview(patch, stats);
        // A replaced worktree or its administrative directory cannot authorize a preview.
        if (child.identity !== (await childLayout(tree)).identity) return unavailable();
        return { preview: { revision: output.revision!, files: files ?? [], unassigned: submodulePaths, truncated: !files,
          ...(submodulePaths.length > 0 && { submodulePaths }) }, patch: files && !submodulePaths.length ? patch : null };
      });
    },

    async apply(tree: AgentWorktree, patch: Buffer, files: string[], beforeApply: () => void, recovering = false): Promise<ApplyResult> {
      const original = await originalLayout(tree);
      if (!patch.length) return { applied: true };
      return isolated(original, original.root, async run => {
        const flags = ['apply', '--whitespace=nowarn'];
        const input = { input: patch, timeout: IO_TIMEOUT_MS };
        const classify = async (): Promise<ApplyResult> => {
          const reverse = await run([...flags, '--reverse', '--check', '-'], input).catch(() => null);
          if (reverse?.code === 0) return { applied: true };
          const forward = await run([...flags, '--check', '-'], input).catch(() => null);
          return { applied: false, conflictPaths: files, ...(forward?.code !== 0 && { partial: true }) };
        };
        if (recovering) return classify();
        const checked = await run([...flags, '--check', '-'], input);
        if (checked.code !== 0) {
          const lines = checked.stderr.split(/\r?\n/u);
          const conflicts = files.filter(file => lines.some(line => line.startsWith(`error: patch failed: ${file}:`) ||
            line.startsWith(`error: ${file}:`) || line === `error: ${file}: already exists in working directory`));
          return { applied: false, conflictPaths: conflicts.length ? conflicts : files };
        }
        // A pre-existing reverse match would make interrupted-apply recovery ambiguous.
        const alreadyFits = await run([...flags, '--reverse', '--check', '-'], input);
        if (alreadyFits.code === 0) return { applied: false, conflictPaths: files };
        beforeApply();
        const applied = await run([...flags, '-'], input).catch(() => null);
        return applied?.code === 0 ? { applied: true } : classify();
      });
    },

    async remove(tree: AgentWorktree, allocating = false): Promise<void> {
      const folder = await insideWorktree(tree);
      const original = await originalLayout(tree);
      const registrationRoot = path.join(original.common, 'worktrees');
      const registration = path.join(registrationRoot, path.basename(tree.path));
      const target = await statIfPresent(tree.path);
      if (target) {
        if (!target.isDirectory()) return unavailable();
        await owned(folder, tree.path);
        await scanWorktree(tree.path);
      }
      if (!await statIfPresent(registration)) {
        if (target && !allocating) return unavailable();
        if (target) await rm(await owned(folder, tree.path), { force: true, recursive: true, maxRetries: 2, retryDelay: 50 });
        return;
      }
      const backlink = path.join(registration, 'gitdir');
      const link = await statIfPresent(backlink);
      if (!link?.isFile() || link.size > 4096 || !samePath(backlink, await realpath(backlink))) return unavailable();
      const registeredPath = (await readFile(backlink, 'utf8')).replace(/\r?\n$/u, '');
      if (!samePath(path.resolve(registration, registeredPath), path.join(tree.path, '.git'))) return unavailable();
      if (!target) {
        // Prune only when no unrelated worktree would be pruned by Git.
        const prune = ['worktree', 'prune', '--expire=now', '--verbose'];
        const candidates = await git(original.root, [...prune, '--dry-run']);
        const entries = success(candidates).toString('utf8').trim().split(/\r?\n/u);
        if (entries.length === 1 && entries[0].startsWith(`Removing worktrees/${path.basename(tree.path)}: `)) {
          success(await git(original.root, prune));
          if (await statIfPresent(registration)) return unavailable();
          return;
        }
      } else {
        // A failed cleanup or a damaged child can leave the folder without its Git pointer.
        // The validated administrative backlink is the authority for reconstructing it.
        const pointer = path.join(tree.path, '.git');
        const info = await statIfPresent(pointer);
        const contents = `gitdir: ${registration.replaceAll(path.sep, '/')}\n`;
        if (!info) await writeFile(pointer, contents, { flag: 'wx' });
        else {
          if (!info.isFile() || info.size > 4096) return unavailable();
          const current = (await readFile(pointer, 'utf8')).replace(/\r?\n$/u, '');
          if (!current.startsWith('gitdir: ') || !samePath(path.resolve(tree.path, current.slice(8)), registration)) {
            const replacement = path.join(tree.path, `review-pointer-${randomUUID()}`);
            await writeFile(replacement, contents, { flag: 'wx' });
            await rename(replacement, pointer);
          }
        }
      }
      success(await git(original.root, ['worktree', 'remove', '--force', '--', tree.path], { timeout: IO_TIMEOUT_MS }));
    },
  };
  return service;
}

// Directory links can escape the checkout during staging or recursive removal.
async function scanWorktree(folder: string, gitlinks = new Set<string>()): Promise<string[]> {
  const deadline = Date.now() + IO_TIMEOUT_MS;
  const pending = [{ directory: folder, relative: '', submodule: false }];
  const files: string[] = [];
  while (pending.length) {
    const { directory, relative, submodule } = pending.pop()!;
    for await (const entry of await opendir(directory, { bufferSize: 256 })) {
      if (Date.now() > deadline) return unavailable();
      const file = path.join(directory, entry.name);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      const info = entry.isDirectory() || entry.isSymbolicLink() ? await statIfPresent(file) : entry;
      if (info?.isDirectory()) pending.push({ directory: file, relative: name, submodule: submodule || gitlinks.has(name) });
      if (info?.isSymbolicLink()) {
        const target = await realpath(file).catch(() => null);
        const destination = target && await statIfPresent(target);
        if (destination ? destination.isDirectory() : process.platform === 'win32') return unavailable();
      }
      if (submodule && info && !info.isDirectory()) {
        if (files.length >= FILE_LIMIT) return unavailable();
        files.push(name);
      }
    }
  }
  return files.sort();
}
