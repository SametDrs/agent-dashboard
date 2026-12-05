import { expect, test } from 'vitest';
import { resolveShell, scrubTerminalEnv } from '../src/terminal/shell';

const files = (...paths: string[]) => {
  const set = new Set(paths.map(p => p.toLowerCase()));
  return (p: string) => set.has(p.toLowerCase());
};
const WIN_PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

test('auto prefers pwsh on PATH', () => {
  const env = { Path: 'C:\\Tools;C:\\Program Files\\PowerShell\\7', SystemRoot: 'C:\\Windows' };
  const isFile = files('C:\\Program Files\\PowerShell\\7\\pwsh.exe', WIN_PS);
  expect(resolveShell('', env, 'win32', isFile)).toEqual({ file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'] });
});

test('auto falls back to Windows PowerShell under SystemRoot', () => {
  expect(resolveShell('', { PATH: 'C:\\Tools', SystemRoot: 'C:\\Windows' }, 'win32', files(WIN_PS)))
    .toEqual({ file: WIN_PS, args: ['-NoLogo'] });
  // windir when SystemRoot is missing; key lookup is case-insensitive on Windows
  expect(resolveShell('', { WINDIR: 'C:\\Windows' }, 'win32', files(WIN_PS))).toEqual({ file: WIN_PS, args: ['-NoLogo'] });
  // relative SystemRoot is ignored, then the absolute ComSpec
  const cmd = 'C:\\Windows\\System32\\cmd.exe';
  expect(resolveShell('', { SystemRoot: 'Windows', ComSpec: cmd }, 'win32', files(cmd, 'Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')))
    .toEqual({ file: cmd, args: [] });
  expect(resolveShell('', { ComSpec: 'cmd.exe' }, 'win32', files('cmd.exe'))).toBeNull();
  expect(resolveShell('', { ComSpec: 'C:\\x\\run.bat' }, 'win32', files('C:\\x\\run.bat'))).toBeNull();
  expect(resolveShell('', {}, 'win32', () => true)).toBeNull();
});

test('auto ignores relative PATH entries', () => {
  const env = { PATH: 'tools;.;"C:\\Quoted Dir"', SystemRoot: 'C:\\Windows' };
  expect(resolveShell('', env, 'win32', files('tools\\pwsh.exe', '.\\pwsh.exe', WIN_PS))).toEqual({ file: WIN_PS, args: ['-NoLogo'] });
  expect(resolveShell('', env, 'win32', files('C:\\Quoted Dir\\pwsh.exe', WIN_PS)))
    .toEqual({ file: 'C:\\Quoted Dir\\pwsh.exe', args: ['-NoLogo'] });
});

test('shell setting must be an absolute exe', () => {
  const env = { SystemRoot: 'C:\\Windows' };
  const all = () => true;
  expect(resolveShell('C:\\Shells\\nu.exe', env, 'win32', all)).toEqual({ file: 'C:\\Shells\\nu.exe', args: [] });
  expect(resolveShell('C:\\Program Files\\PowerShell\\7\\pwsh.exe', env, 'win32', all))
    .toEqual({ file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoLogo'] });
  // a set but invalid value never falls back to auto
  for (const bad of ['nu.exe', 'Shells\\nu.exe', 'C:nu.exe', '\\nu.exe', 'C:\\Shells\\nu.cmd', 'C:\\Shells\\nu.bat',
    'C:\\Shells\\nu', 'C:\\Shells\\n' + String.fromCharCode(0) + 'u.exe', ' ']) {
    expect(resolveShell(bad, env, 'win32', all), bad).toBeNull();
  }
  expect(resolveShell('C:\\Shells\\missing.exe', env, 'win32', () => false)).toBeNull();
  expect(resolveShell('/usr/bin/fish', {}, 'linux', files('/usr/bin/fish'))).toEqual({ file: '/usr/bin/fish', args: [] });
  expect(resolveShell('fish', {}, 'linux', all)).toBeNull();
});

test('Windows rejects UNC and device namespaces before probing files', () => {
  const probes: string[] = [];
  const file = (p: string) => { probes.push(p); return true; };
  for (const path of ['//host/share/a.exe', '\\\\?\\C:\\a.exe', '\\\\.\\pipe\\a.exe']) {
    expect(resolveShell(path, {}, 'win32', file)).toBeNull();
    expect(resolveShell('', { PATH: path, ComSpec: path, SystemRoot: path }, 'win32', file)).toBeNull();
  }
  expect(probes).toEqual([]);
});

test('posix uses an absolute SHELL or /bin/sh', () => {
  expect(resolveShell('', { SHELL: '/bin/zsh' }, 'darwin', files('/bin/zsh', '/bin/sh'))).toEqual({ file: '/bin/zsh', args: [] });
  expect(resolveShell('', { SHELL: 'zsh' }, 'linux', () => true)).toEqual({ file: '/bin/sh', args: [] });
  expect(resolveShell('', { SHELL: '/missing/zsh' }, 'linux', files('/bin/sh'))).toEqual({ file: '/bin/sh', args: [] });
  expect(resolveShell('', {}, 'linux', files('/bin/sh'))).toEqual({ file: '/bin/sh', args: [] });
  expect(resolveShell('', {}, 'linux', () => false)).toBeNull();
});

test('env drops app secrets and Electron flags', () => {
  const env = scrubTerminalEnv({
    PATH: '/usr/bin', HOME: '/home/u', LANG: 'C.UTF-8', AD_CODEX_DASHBOARD_MCP_TOKEN: 'secret', ad_e2e: '1',
    ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', NODE_OPTIONS: '--inspect', CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli', CODEX_THREAD_ID: 't', CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1',
    AGENT_DASHBOARD_USER_DATA: '/tmp/x', Term: 'dumb', UNDEFINED: undefined,
  });
  expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/u', LANG: 'C.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor' });
});
