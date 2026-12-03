// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import type { ChatItem } from '@shared/types';
import { LanguageContext } from '../i18n';
import { ChatItems } from './ChatItems';

afterEach(cleanup);

test.each([['en', /Could not resume/], ['tr', /devam ettirilemedi/i]] as const)('renders the self hand-off notice in %s', (language, label) => {
  const item: ChatItem = { kind: 'notice', code: 'selfHandoff', seq: 1, ts: 0 };
  render(<LanguageContext.Provider value={language}><ChatItems items={[item]} /></LanguageContext.Provider>);
  expect(screen.getByText(label)).toBeTruthy();
});
