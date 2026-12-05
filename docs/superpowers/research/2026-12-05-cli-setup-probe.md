# CLI setup probe (phase 9 Task 1)

Date: 2026-12-05. Machine: Windows 11, win32-x64. Probe: `npx tsx core/scripts/probe-cli-setup.ts <outDir>`. Binaries are resolved with `resolveClaudeBinary` / `resolveCodexBinary` / `resolveAgyBinary` with a blank setting and run through `execFile`, with no shell and a 5 s timeout. Only `--version`, the status command and `--help` were run. Install and sign-in were never run. Raw output stays outside the repo.

The probe now keeps only `loggedIn`, `authMethod`, and `apiProvider` from Claude status JSON and discards invalid status stdout. Plain text output, including `--help` and Codex stderr, receives only home-path, user-name, and e-mail substitutions.

Install, sign-in and minimum-version lines come from the official docs read on 2026-12-05 (source URL on each line). "Not documented" means the official pages do not say. Task 4 treats those as `null`.

## Claude Code

Sources: setup https://code.claude.com/docs/en/setup, CLI reference https://code.claude.com/docs/en/cli-reference.

- Binary: native `claude.exe` (`<HOME>\.local\bin\claude.exe`).
- Version (probed): `claude --version` exits 0 with stdout `2.1.337 (Claude Code)`, shape `<semver> (Claude Code)` (same shape in the setup docs).
- Sign-in status (probed + cli-reference): `claude auth status` prints one JSON object. Signed in (probed): exit 0 with `loggedIn: true`, `authMethod: "claude.ai"`, `apiProvider: "firstParty"`, plus account fields (e-mail, org, plan). The app must not show or store the account fields. Signed out (cli-reference, not probed here): exit 1. `authMethod` is one of `none|claude.ai|oauth_token|api_key|api_key_helper|third_party`. `--text` gives human-readable output. `configDirectory` needs v2.1.268+ and `loginExpiresAt` needs v2.1.318+. Caveat (GitHub issue, not vendor docs, https://github.com/anthropics/claude-code/issues/105645): exit 1 can also come from a crash, so parse `loggedIn` as well. If the JSON does not parse, the state is `unknown`.
- Other subcommands in `--help` (probed): `auth`, `doctor`, `install [target]` (native build), `setup-token`, `update|upgrade`.
- Windows install (setup): PowerShell `irm https://claude.ai/install.ps1 | iex`. CMD: `curl -fsSL https://claude.ai/install.cmd -o install.cmd && install.cmd && del install.cmd`. Alternatives: `winget install Anthropic.ClaudeCode` (no auto-update; `winget upgrade Anthropic.ClaudeCode`), and `npm install -g @anthropic-ai/claude-code@latest` (Node.js 22+; the binary does not use Node at runtime).
- POSIX install (setup): `curl -fsSL https://claude.ai/install.sh | bash` (macOS/Linux/WSL), or `brew install --cask claude-code`.
- Sign-in (setup, cli-reference): run `claude` and follow the browser prompts, or `claude auth login` (flags `--email`, `--sso`, `--console`). In a session: `/login`. Sign-out: `claude auth logout`. CI token: `claude setup-token`.
- Requirements (setup): Windows 10 1809+ / Server 2019+, macOS 13.0+, Ubuntu 20.04+, Debian 10+, Alpine 3.19+, 4 GB+ RAM, x64 or ARM64. Git for Windows is optional.
- Minimum CLI version: not documented. The docs only describe org pinning settings (`minimumVersion` / `requiredMinimumVersion`). App minimum: 2.1.332 (CONST probe; the protocol was verified on it).

## Codex CLI

Sources: README https://github.com/openai/codex, CLI https://learn.chatgpt.com/docs/codex/cli, auth https://learn.chatgpt.com/docs/auth, commands https://learn.chatgpt.com/docs/developer-commands?surface=cli.

- Binary: native `codex.exe` from the npm global `@openai/codex-win32-x64` vendor folder.
- Version (probed): `codex --version` exits 0 with stdout `codex-cli 0.172.0`, shape `codex-cli <semver>`. The docs do not show the `--version` output.
- Sign-in status (probed + commands page): `codex login status` prints the active auth method and exits 0 when signed in. Probed signed in: exit 0, stdout empty, stderr `Logged in using ChatGPT`. Exit code when signed out: not documented (the auth page lists no exit codes). Rule for Task 4: exit 0 with `Logged in` on stdout or stderr means signed in. A non-zero exit whose output says `not logged in` (case-insensitive) means signed out. Any other result (another exit code, exit 0 without `Logged in`, a crash or an old CLI without the subcommand) is `unknown` (`failed`); a timeout is `unknown` (`timeout`).
- Other subcommands in `--help` (probed): `login`, `logout`, `update`, `doctor`, `app`.
- Windows install (README): `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"`. It downloads from releases.openai.com and falls back to GitHub Releases. `CODEX_INSTALLER_USE_RELEASES_OPENAI_COM=false` forces GitHub. Alternative on any OS: `npm install -g @openai/codex`. A winget package for the CLI is not documented.
- POSIX install (README, CLI page): `curl -fsSL https://chatgpt.com/codex/install.sh | sh`, or `brew install --cask codex`.
- Sign-in (README, CLI page, auth page): run `codex` and choose "Sign in with ChatGPT", or `codex login` (browser). Headless (beta): `codex login --device-auth`. API key: `codex login --with-api-key` (key on stdin). Access token: `codex login --with-access-token` (token on stdin). Sign-out: `codex logout`.
- Requirements: the Node version is not documented. Native Windows: Windows 11 recommended, Windows 10 1809+ best-effort (https://learn.chatgpt.com/docs/windows/windows-sandbox). `docs/install.md` in the repo (may be stale) lists macOS 12+, Ubuntu 20.04+/Debian 10+, 4 GB RAM.
- Minimum CLI version: not documented. App minimum: 0.172.0 (CONST probe; the generated app-server bindings are pinned to it).

## Antigravity CLI (agy)

Sources: getting started https://antigravity.google/docs/getting-started, install/auth https://antigravity.google/docs/install?tab=cli.

- Binary: `agy.exe` (`<HOME>\AppData\Local\agy\bin\agy.exe`, the documented Windows location; POSIX `~/.local/bin/agy`).
- Version (probed + getting started): `agy --version` exits 0 with stdout `1.5.24` (bare semver).
- Sign-in status: none. `agy --help` (printed on stderr, exit 0) lists no login or status subcommand: `acp`, `agent(s)`, `changelog`, `conversations`, `help`, `install` (configures paths and shell settings), `mcp`, `mic-serve`, `models`, `plugin(s)`, `remote-control`, `update`, `usage`. The docs show no non-interactive auth status either. The wizard shows the sign-in state as `unknown` ("—"), with the reason.
- Windows install (getting started): PowerShell `irm https://antigravity.google/cli/install.ps1 | iex`. CMD: `curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd`. Installer flags: `--skip-aliases`, `--skip-path` (install page). winget: not documented on the official pages (an unverified search snippet names `Google.AntigravityCLI`; not used).
- POSIX install (getting started): `curl -fsSL https://antigravity.google/cli/install.sh | bash`.
- Sign-in (install page): run `agy` and choose Google OAuth (personal) or "Use a Google Cloud project". A token in the keyring is reused silently. Over SSH it prints a URL and you paste the code back. Sign-out: `/logout` in the TUI. The API key and ADC alternatives need a settings file or env vars, so the app does not offer them.
- Requirements: CLI system requirements are not documented.
- Minimum CLI version: not documented. App minimum: 1.5.20 (CONST probe; ACP control was verified on it).

## node-pty

- `node-pty` 1.1.0 ships N-API prebuilds (`prebuilds/win32-x64/pty.node`, `conpty.node`). No compiler ran.
- Plain Node (`core/scripts/probe-pty.ts`): Windows PowerShell `-NoLogo` in ConPTY echoed `ad-pty-probe-ok`. After `kill()`, node-pty's console-list agent printed `AttachConsole failed` (harmless). ConPTY handles keep the event loop alive, so the probe exits explicitly.
- Built app (`npm run build`, `AD_E2E=1`, temporary hook): the core utilityProcess on Electron 45.5.0 logged `loadPty=ok`, and `out/main/core.js` kept `node-pty` as a runtime require.
