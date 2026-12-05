import type { ReactNode } from 'react';
import type { Limits, LimitWindow, Provider, ServerSettings } from '@shared/types';
import { Mascot } from '../mascots';
import { send } from '../coreStore';
import { providerName } from './SessionGrid';
import { useT } from '../i18n';
import type { T } from '../i18n';
import { agyErrorMessage } from '../i18n/eventText';
import { EmptyState } from './ui/State';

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
  source: string;
  sourceTitle?: string;
  refresh?: ReactNode;
  now: number;
  threshold: number;
  compact: boolean;
}

function LimitCard({ provider, subtitle, rows, source, sourceTitle, refresh, now, threshold, compact }: LimitCardProps) {
  const t = useT();
  const hasData = rows.some(([, window]) => window !== null);
  const status = sourceTitle ? `${source}\n${sourceTitle}` : source;
  return (
    <div className={`lim ${provider}`} title={compact ? status : undefined}>
      <Mascot provider={provider} />
      <div className="lim-content">
        <div className="lim-heading">
          <h3><b>{providerName[provider]}</b>{!compact && <span>{subtitle}</span>}</h3>
          {compact && refresh}
        </div>
        {!hasData ? <EmptyState compact live title={t('limits.noDataYet')} /> : rows.map(([label, window]) => {
          const used = window?.usedPct;
          const reset = resetTime(window?.resetsAt ?? null, now, t);
          let title = window === null ? t('limits.noSource') : undefined;
          if (compact) {
            if (window !== null) title = t('limits.resetsIn', { time: reset });
            title = title ? `${title}\n${status}` : status;
          }
          return (
            <div className="row" key={label} title={title}>
              <span>{label}{!compact && <small>{reset}</small>}</span>
              <div className="bar">
                <div style={{ width: `${used ?? 0}%`, background: used !== undefined && used >= threshold ? 'var(--color-warning)' : `var(--color-${provider})` }} />
              </div>
              <span>{used === undefined ? '—' : `${Math.round(used)}%`}</span>
            </div>
          );
        })}
        {!compact && <div className="src" title={sourceTitle}>{source}{refresh && <> {refresh}</>}</div>}
      </div>
    </div>
  );
}

export interface LimitCardsProps {
  limits: Limits;
  now: number;
  threshold: number;
  agyIntervalMin: number;
  connected: boolean;
  claudeActive: boolean;
  codexActive: boolean;
  /** A null value means the initial settings snapshot has not arrived. */
  enabledProviders?: ServerSettings['enabledProviders'] | null;
  variant?: 'detail' | 'compact';
}

export function LimitCards({ limits, now, threshold, agyIntervalMin, connected, claudeActive, codexActive, enabledProviders, variant = 'detail' }: LimitCardsProps) {
  const t = useT();
  if (enabledProviders === null) return null;
  const compact = variant === 'compact';
  const { claude, codex, agy } = limits;
  const claudeAge = age(claude.updatedAt, now);
  const codexAge = age(codex.updatedAt, now);
  const agyAge = age(agy.updatedAt, now);
  const codexCurrent = connected && codexActive;
  const agyStale = !connected || agy.error !== null || (agyAge !== null && agyAge >= agyIntervalMin);
  const agyAgeLabel = agyStale ? staleLabel(agyAge, true, t) : agyAge === null ? '' : t('limits.ago', { m: agyAge });

  return (
    <section className={compact ? 'limits limits-compact' : 'limits'} aria-label={compact ? t('limits.sidebar') : undefined}>
      {enabledProviders?.claude !== false && <LimitCard provider="claude" subtitle="Max" now={now} threshold={threshold} compact={compact}
        rows={ [[t('limits.fiveHour'), claude.fiveHour], [t('limits.weekly'), claude.weekly]] }
        source={`${t('limits.sourceClaude')}${staleLabel(claudeAge, !connected || !claudeActive, t)}`} />}
      {enabledProviders?.codex !== false && <LimitCard provider="codex" subtitle="GPT" now={now} threshold={threshold} compact={compact}
        rows={ [[t('limits.fiveHour'), codex.fiveHour], [t('limits.weekly'), codex.weekly]] }
        source={`${t('limits.sourceCodex')}${codexCurrent && codexAge !== null ? t('limits.live') : staleLabel(codexAge, !codexCurrent, t)}`} />}
      {enabledProviders?.agy !== false && <LimitCard provider="agy" subtitle="Antigravity" now={now} threshold={threshold} compact={compact}
        rows={ [[t('limits.geminiFive'), agy.geminiFiveHour], [t('limits.geminiWeek'), agy.geminiWeekly], [t('limits.argonWeek'), agy.argonWeekly]] }
        sourceTitle={agy.error === null ? undefined : agyErrorMessage(agy.error, t)}
        source={`${t('limits.sourceAgy')}${agyAgeLabel}`}
        refresh={<button type="button" aria-label={t('limits.refresh')} disabled={!connected} onClick={() => send({ type: 'refreshAgy' })}
          style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer' }}>⟳</button>} />}
    </section>
  );
}
