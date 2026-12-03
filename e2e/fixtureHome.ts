import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { paths } from '../core/src/paths';
import { buildAgyDb, genRow, userStep } from '../core/test/helpers/agyFixture';

const fixtures = path.join(import.meta.dirname, '..', 'core', 'test', 'fixtures');

/** Temp empty home (no ~/.claude, ~/.codex, ~/.gemini). */
export function makeEmptyHome(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'ad-e2e-empty-'));
}

/** Temp home with one Claude session, one Codex rollout and one agy conversation. */
export async function makeFixtureHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), 'ad-e2e-home-'));
  const roots = paths(home);
  const now = Date.now();
  await mkdir(path.join(roots.claudeProjects, 'demo'), { recursive: true });
  await mkdir(roots.claudeSessions, { recursive: true });
  const row = JSON.stringify({ type: 'user', timestamp: new Date(now).toISOString(), cwd: home, message: { content: 'hello' } }) + '\n';
  await writeFile(path.join(roots.claudeProjects, 'demo', 'main.jsonl'), row);
  await writeFile(path.join(roots.claudeSessions, `${process.pid}.json`),
    JSON.stringify({ pid: process.pid, sessionId: 'main', cwd: home, startedAt: now }));
  const rollout = path.join(roots.codexSessions, '2026', '11', '26');
  await mkdir(rollout, { recursive: true });
  // Write a fresh file so the watcher sees a recent rollout even on Windows.
  await writeFile(path.join(rollout, 'rollout-test.jsonl'), await readFile(path.join(fixtures, 'codex', 'rollout.jsonl')));
  await mkdir(roots.agyConversations, { recursive: true });
  buildAgyDb(path.join(roots.agyConversations, 'cascade.db'), {
    workspaceUri: 'file:///C:/demo',
    gen: [genRow('agy-model', 10, 4, 80)],
    steps: [userStep('agy', Math.floor(now / 1000))],
  });
  return home;
}

/** Temp userData dir (never the real %APPDATA%). */
export function makeUserData(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'ad-e2e-userdata-'));
}
