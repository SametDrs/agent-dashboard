import type { ReactNode } from 'react';
import type { Limits, LimitWindow, Provider, ServerSettings } from '@shared/types';
import { Mascot } from '../mascots';
import { send } from '../coreStore';
import { providerName } from './SessionGrid';
import { useT } from '../i18n';
import type { T } from '../i18n';
import { agyErrorMessage } from '../i18n/eventText';

const minuteMs = 60_000;

function resetTime(resetsAt: number | null, now: number, t: T) {
  if (resetsAt === null) return '—';
  const minutes = Math.max(0, Math.floor((resetsAt - now) / minuteMs));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return t('limits.resetDays', { d: days, h: hours % 24 });
  if (hours) return t('limits.resetHours', { h: hours, m: String(minutes % 60).padStart(2, '0') });
  return t('limits.resetMinutes', { m: minutes });
}

function age(updatedAt: number | null, now: number) {
  return updatedAt === null ? null : Math.max(0, Math.floor((now - updatedAt) / minuteMs));
}

function staleLabel(minutes: number | null, stale: boolean, t: T) {
  return minutes !== null && stale ? t('limits.stale', { m: minutes }) : '';
}

interface LimitCardProps {
  provider: Provider;
  subtitle: string;
  rows: [string, LimitWindow | null][];
  source: ReactNode;
  sourceTitle?: string;
  now: number;
  threshold: number;
}

function LimitCard({ provider, subtitle, rows, source, sourceTitle, now, threshold }: LimitCardProps) {
  const t = useT();
  const hasData = rows.some(([, window]) => window !== null);
  return (
    <div className={`lim ${provider}`}>
      <Mascot provider={provider} />
      <div>
        <h3><b>{providerName[provider]}</b><span>{subtitle}</span></h3>
        {!hasData ? <p className="lim-empty">{t('limits.noDataYet')}</p> : rows.map(([label, window]) => {
          const used = window?.usedPct;
          return (
            <div className="row" key={label} title={window === null ? t('limits.noSource') : undefined}>
              <span>{label}<small>{resetTime(window?.resetsAt ?? null, now, t)}</small></span>
              <div className="bar">
                <div style={{ width: `${used ?? 0}%`, background: used !== undefined && used >= threshold ? 'var(--warn)' : `var(--${provider})` }} />
              </div>
              <span>{used === undefined ? '—' : `${Math.round(used)}%`}</span>
            </div>
          );
        })}
        <div className="src" title={sourceTitle}>{source}</div>
      </div>
    </div>
  );
}

interface LimitCardsProps {
  limits: Limits;
  now: number;
  threshold: number;
  agyIntervalMin: number;
  connected: boolean;
  claudeActive: boolean;
  codexActive: boolean;
  enabledProviders?: ServerSettings['enabledProviders'];
}

export function LimitCards({ limits, now, threshold, agyIntervalMin, connected, claudeActive, codexActive, enabledProviders }: LimitCardsProps) {
  const t = useT();
  const { claude, codex, agy } = limits;
  const claudeAge = age(claude.updatedAt, now);
  const codexAge = age(codex.updatedAt, now);
  const agyAge = age(agy.updatedAt, now);
  const codexCurrent = connected && codexActive;
  const agyStale = !connected || agy.error !== null || (agyAge !== null && agyAge >= agyIntervalMin);

  return (
    <section className="limits">
      {enabledProviders?.claude !== false && <LimitCard provider="claude" subtitle="Max" now={now} threshold={threshold}
        rows={ [[t('limits.fiveHour'), claude.fiveHour], [t('limits.weekly'), claude.weekly]] }
        source={`${t('limits.sourceClaude')}${staleLabel(claudeAge, !connected || !claudeActive, t)}`} />}
      {enabledProviders?.codex !== false && <LimitCard provider="codex" subtitle="GPT" now={now} threshold={threshold}
        rows={ [[t('limits.fiveHour'), codex.fiveHour], [t('limits.weekly'), codex.weekly]] }
        source={`${t('limits.sourceCodex')}${codexCurrent && codexAge !== null ? t('limits.live') : staleLabel(codexAge, !codexCurrent, t)}`} />}
      {enabledProviders?.agy !== false && <LimitCard provider="agy" subtitle="Antigravity" now={now} threshold={threshold}
        rows={ [[t('limits.geminiFive'), agy.geminiFiveHour], [t('limits.geminiWeek'), agy.geminiWeekly], [t('limits.argonWeek'), agy.argonWeekly]] }
        sourceTitle={agy.error === null ? undefined : agyErrorMessage(agy.error, t)}
        source={<>{t('limits.sourceAgy')}{agyStale ? staleLabel(agyAge, true, t) : agyAge !== null && t('limits.ago', { m: agyAge })}{' '}
          <button type="button" aria-label={t('limits.refresh')} disabled={!connected} onClick={() => send({ type: 'refreshAgy' })}
            style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer' }}>⟳</button></>} />}
    </section>
  );
}
