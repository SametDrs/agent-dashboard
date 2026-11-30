import { createContext, useContext, useMemo } from 'react';
import type { ServerSettings } from '@shared/types';
import { en } from './en';
import type { MessageKey } from './en';
import { tr } from './tr';

export type Lang = ServerSettings['language'];
export type Vars = Record<string, string | number>;
export type T = (key: MessageKey, vars?: Vars) => string;
export type { MessageKey };

const dictionaries: Record<Lang, Record<MessageKey, string>> = { en, tr };

export function translate(lang: Lang, key: MessageKey, vars?: Vars): string {
  const dictionary: Record<string, string> = dictionaries[lang] ?? en;
  // Simple English plural: `<key>.one` is used when {n} is 1.
  const text = (vars?.['n'] === 1 ? dictionary[`${key}.one`] : undefined) ?? dictionary[key] ?? en[key];
  return vars ? text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match)) : text;
}

// App provides the language from settings; components outside a provider (tests) get English.
export const LanguageContext = createContext<Lang>('en');

export function useT(): T {
  const lang = useContext(LanguageContext);
  return useMemo(() => (key, vars) => translate(lang, key, vars), [lang]);
}
