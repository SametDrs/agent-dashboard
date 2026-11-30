import os from 'node:os';
import path from 'node:path';
import { APP_NAME } from '../../shared/appInfo';

export interface Paths {
  claudeSessions: string; claudeProjects: string; claudeStatuslineDir: string; statuslinePs1: string;
  codexSessions: string; agyConversations: string; agyHistory: string;
}

export function paths(home: string = os.homedir()): Paths {
  const claude = path.join(home, '.claude');
  const agy = path.join(home, '.gemini', 'antigravity-cli');
  return {
    claudeSessions: path.join(claude, 'sessions'),
    claudeProjects: path.join(claude, 'projects'),
    claudeStatuslineDir: path.join(claude, 'agent-dashboard', 'statusline'),
    statuslinePs1: path.join(claude, 'statusline.ps1'),
    codexSessions: path.join(home, '.codex', 'sessions'),
    agyConversations: path.join(agy, 'conversations'),
    agyHistory: path.join(agy, 'history.jsonl'),
  };
}

/** Per-user data dir: %APPDATA%/<APP_NAME>. Callers that run inside the app get it from HubOptions instead. */
export function defaultDataDir(home: string = os.homedir()): string {
  return path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), APP_NAME);
}
