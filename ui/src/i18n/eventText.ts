import type { Provider } from '@shared/types';
import { AGY_INCOMPLETE } from '@shared/types';
import type { MessageKey, T } from './index';

const providerName: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', agy: 'agy' };
const windowKey: Record<string, MessageKey> = {
  fiveHour: 'limits.fiveHour', weekly: 'limits.weekly',
  geminiFiveHour: 'limits.geminiFive', geminiWeekly: 'limits.geminiWeek', argonWeekly: 'limits.argonWeek',
};
const statuses = ['done', 'err', 'stuck'] as const;

const own = (table: object, key: string) => Object.hasOwn(table, key);

function limitLabel(window: string, t: T): string | undefined {
  const [provider, name, ...rest] = window.split('.');
  if (rest.length || name === undefined || !own(providerName, provider) || !own(windowKey, name)) return undefined;
  return `${providerName[provider as Provider]} · ${t(windowKey[name])}`;
}

/** Translates the JSON EventText that core puts in an event `msg`; anything else (or malformed) is shown as is. */
export function eventMessage(msg: string, t: T): string {
  let text: unknown;
  try { text = JSON.parse(msg); } catch { return msg; }
  if (!text || typeof text !== 'object' || Array.isArray(text)) return msg;
  const e = text as Record<string, unknown>;
  if (e['k'] === 'agent') {
    const { provider, task, status } = e;
    if (typeof provider !== 'string' || !own(providerName, provider) || typeof task !== 'string' ||
        typeof status !== 'string' || !(statuses as readonly string[]).includes(status)) return msg;
    return t(`event.agent.${status as typeof statuses[number]}`, { provider: providerName[provider as Provider], task });
  }
  if (e['k'] === 'limit') {
    const { window, pct } = e;
    if (typeof window !== 'string' || typeof pct !== 'number' || !Number.isFinite(pct)) return msg;
    const label = limitLabel(window, t);
    return label === undefined ? msg : t('event.limit', { window: label, pct });
  }
  return msg;
}

export function agyErrorMessage(error: string, t: T): string {
  return error === AGY_INCOMPLETE ? t('limits.agyIncomplete') : error;
}
