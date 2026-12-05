import { homedir } from 'node:os';
import path from 'node:path';
import type { Provider } from '../../../shared/types';
import type { TermLaunch } from '../terminal/manager';
import type { ShellLaunch } from '../terminal/shell';

export interface CliSetupEntry {
  readonly versionArgs: readonly string[];
  readonly status: { args: readonly string[]; signedInExit: readonly number[]; signedOutExit: readonly number[] } | null;
  readonly install: { win32: string | null; posix: string | null };
  readonly login: { args: readonly string[] } | null;
  readonly minVersion: string;
  readonly docsUrl: string;
}

function freeze<T extends object>(value: T): Readonly<T> {
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') freeze(child);
  }
  return Object.freeze(value);
}

export const CLI_SETUP: Readonly<Record<Provider, CliSetupEntry>> = freeze({
  claude: {
    versionArgs: ['--version'], status: { args: ['auth', 'status'], signedInExit: [0], signedOutExit: [1] },
    install: { win32: 'irm https://claude.ai/install.ps1 | iex', posix: 'curl -fsSL https://claude.ai/install.sh | bash' },
    login: { args: ['auth', 'login'] }, minVersion: '2.1.332', docsUrl: 'https://code.claude.com/docs/en/setup',
  },
  codex: {
    versionArgs: ['--version'], status: { args: ['login', 'status'], signedInExit: [0], signedOutExit: [] },
    install: { win32: 'irm https://chatgpt.com/codex/install.ps1 | iex', posix: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh' },
    login: { args: ['login'] }, minVersion: '0.172.0', docsUrl: 'https://github.com/openai/codex',
  },
  agy: {
    versionArgs: ['--version'], status: null,
    install: { win32: 'irm https://antigravity.google/cli/install.ps1 | iex', posix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
    login: { args: [] }, minVersion: '1.5.20', docsUrl: 'https://antigravity.google/docs/getting-started',
  },
});

export type CliSetupTable = Readonly<Record<Provider, CliSetupEntry>>;

export function installCommand(provider: Provider, platform: NodeJS.Platform, table: CliSetupTable = CLI_SETUP): string | null {
  const { install } = table[provider];
  if (platform === 'win32') return install.win32;
  return platform === 'linux' || platform === 'darwin' ? install.posix : null;
}

export function installLaunch(provider: Provider, platform: NodeJS.Platform, shell: ShellLaunch | null, cwd = homedir(),
  table: CliSetupTable = CLI_SETUP): TermLaunch | null {
  const command = installCommand(provider, platform, table);
  if (!command) return null;
  const title = provider;
  if (platform !== 'win32') return { file: '/bin/sh', args: ['-c', command], cwd, title };
  if (!shell || !/^[a-z]:[\\/]/i.test(shell.file) || !/^powershell\.exe$/i.test(path.win32.basename(shell.file))) return null;
  return { file: shell.file, args: ['-NoLogo', '-NoProfile', '-Command', command], cwd, title };
}

export function loginLaunch(provider: Provider, binary: readonly string[], cwd = homedir()): TermLaunch | null {
  const { login } = CLI_SETUP[provider];
  const [file, ...prefix] = binary;
  return file && login ? { file, args: [...prefix, ...login.args], cwd, title: provider } : null;
}
