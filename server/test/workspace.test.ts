import { test, expect } from 'vitest';
import { toWorkspace } from '../src/util/workspace';

test('toWorkspace', () => {
  expect(toWorkspace('C:\\Users\\u\\Desktop\\projects\\agent-dashboard', 'C:\\Users\\u'))
    .toEqual({ project: 'agent-dashboard', workspace: '~\\Desktop\\projects' });
  expect(toWorkspace('D:\\work\\x', 'C:\\Users\\u')).toEqual({ project: 'x', workspace: 'D:\\work' });
  expect(toWorkspace('C:\\', 'C:\\Users\\u')).toEqual({ project: 'C:\\', workspace: 'C:\\' });
});
