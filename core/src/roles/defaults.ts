import type { RoleInput } from '../../../shared/types';

const shared = { workingFolder: 'shared', allowedTools: null, appearanceId: null } as const;

export const STARTER_ROLES: readonly RoleInput[] = [
  { ...shared, name: 'scout', provider: 'claude', model: 'haiku', effort: 'low', permissionMode: 'plan',
    instructions: 'Map the relevant files and entry points. Report where the behavior lives.' },
  // The current agy ACP probe rejected gemini-3.8-flash-low. Use the CLI default model with low effort.
  { ...shared, name: 'researcher', provider: 'agy', model: null, effort: 'low', permissionMode: 'plan',
    instructions: 'Collect evidence for the assigned question and summarize your findings with references.' },
  { ...shared, name: 'coder', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high', permissionMode: 'ask',
    instructions: 'Implement the assigned bounded change and run the relevant tests.' },
  { ...shared, name: 'coder-critical', provider: 'claude', model: 'opus', effort: 'high', permissionMode: 'ask',
    instructions: 'Implement and verify the assigned critical changes.' },
  { ...shared, name: 'reviewer', provider: 'claude', model: 'sonnet', effort: 'medium', permissionMode: 'plan',
    instructions: 'Review the changes and report defects with file and line references.' },
  { ...shared, name: 'reviewer-critical', provider: 'agy', model: 'gemini-4-neon-xhigh', effort: 'xhigh', permissionMode: 'plan',
    instructions: 'Independently review correctness and regressions. Report defects with file and line references.' },
];
