import { expect, test } from 'vitest';
import { linkAgents } from '../src/linking';
import type { CliCall } from '../src/readers/claude';

const cwd = 'C:\\Users\\u\\projects\\demo';
const start = Date.UTC(2026, 10, 26, 10);

function call(provider: CliCall['provider'], overrides: Partial<CliCall> = {}): CliCall {
  return { provider, ts: start, command: provider, resultSessionId: null, toolUseId: 'call', ...overrides };
}

function codex(overrides = {}) {
  return { id: 'codex:run', sessionId: 'run', cwd, ts: start + 1_000, originator: 'codex_exec', ...overrides };
}

test('links a Codex result session exactly and reserves its call before heuristics', () => {
  const links = linkAgents({
    claude: [{ sessionId: 'claude:parent', cwd, calls: [call('codex', { resultSessionId: 'run' })] }],
    codex: [
      codex({ id: 'codex:other', sessionId: 'other' }),
      codex({ cwd: 'D:/other', ts: start + 125_000 }),
    ],
    agy: [],
  });

  expect(links.get('codex:run')).toEqual({ sessionId: 'claude:parent', link: 'exact', isSubagent: true });
  expect(links.get('codex:other')).toEqual({ sessionId: null, link: 'none', isSubagent: true });
});

test('heuristically links a call within 120 seconds across Windows path spellings', () => {
  const links = linkAgents({
    claude: [{ sessionId: 'claude:parent', cwd, calls: [call('codex'), call('agy', { ts: start + 119_000 })] }],
    codex: [codex({ cwd: 'c:/USERS/u/projects/demo', ts: start + 120_000 })],
    agy: [],
  });

  expect(links.get('codex:run')).toEqual({ sessionId: 'claude:parent', link: 'heuristic', isSubagent: true });
});

test('leaves conversations outside the forward 120-second window unlinked', () => {
  const links = linkAgents({
    claude: [{ sessionId: 'claude:parent', cwd, calls: [call('agy')] }],
    codex: [],
    agy: [
      { id: 'agy:late', cwd, ts: start + 120_001 },
      { id: 'agy:early', cwd, ts: start - 1 },
    ],
  });

  for (const id of ['agy:late', 'agy:early']) {
    expect(links.get(id)).toEqual({ sessionId: null, link: 'none', isSubagent: false });
  }
});

test('links two agy conversations to different calls by closeness in either input order', () => {
  const claude = [
    { sessionId: 'claude:first', cwd, calls: [call('agy')] },
    { sessionId: 'claude:second', cwd, calls: [call('agy', { ts: start + 10_000 })] },
  ];
  const agy = [
    { id: 'agy:later', cwd, ts: start + 20_000 },
    { id: 'agy:nearer', cwd, ts: start + 12_000 },
  ];
  const links = linkAgents({ claude, codex: [], agy });
  const reversed = linkAgents({ claude: [...claude].reverse(), codex: [], agy: [...agy].reverse() });

  expect(links.get('agy:nearer')).toEqual({ sessionId: 'claude:second', link: 'heuristic', isSubagent: true });
  expect(links.get('agy:later')).toEqual({ sessionId: 'claude:first', link: 'heuristic', isSubagent: true });
  expect([...reversed]).toEqual([...links]);
});

test('classifies interactive Codex with no matching call as a main session', () => {
  const links = linkAgents({ claude: [], codex: [codex({ originator: 'codex_cli_rs' })], agy: [] });

  expect(links.get('codex:run')).toEqual({ sessionId: null, link: 'none', isSubagent: false });
});

test('classifies unmatched codex_exec as a subagent without a parent session', () => {
  const links = linkAgents({ claude: [], codex: [codex()], agy: [] });

  expect(links.get('codex:run')).toEqual({ sessionId: null, link: 'none', isSubagent: true });
});

test('never hands a call that names an unloaded result session to an unrelated agent', () => {
  const links = linkAgents({
    claude: [{ sessionId: 'claude:parent', cwd, calls: [call('codex', { resultSessionId: 'not-loaded' })] }],
    codex: [codex({ id: 'codex:other', sessionId: 'other' })],
    agy: [],
  });

  expect(links.get('codex:other')).toEqual({ sessionId: null, link: 'none', isSubagent: true });
});

test('ignores agy with unknown cwd and calls of another provider or cwd', () => {
  const links = linkAgents({
    claude: [
      { sessionId: 'claude:parent', cwd, calls: [call('codex')] },
      { sessionId: 'claude:elsewhere', cwd: 'D:/elsewhere', calls: [call('agy')] },
    ],
    codex: [],
    agy: [
      { id: 'agy:nocwd', cwd: null, ts: start + 1_000 },
      { id: 'agy:here', cwd, ts: start + 1_000 },
    ],
  });

  expect(links.get('agy:nocwd')).toEqual({ sessionId: null, link: 'none', isSubagent: false });
  expect(links.get('agy:here')).toEqual({ sessionId: null, link: 'none', isSubagent: false });
});
