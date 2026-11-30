import type { ReactNode } from 'react';
import type { Limits, LimitWindow, Provider } from '@shared/types';
import { Mascot } from '../mascots';
import { send } from '../coreStore';
import { providerName } from './SessionGrid';

const minuteMs = 60_000;

function resetTime(resetsAt: number | null, now: number) {
  if (resetsAt === null) return '—';
  const minutes = Math.max(0, Math.floor((resetsAt - now) / minuteMs));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days) return `${days}g ${hours % 24}s`;
  if (hours) return `${hours}s ${String(minutes % 60).padStart(2, '0')}dk`;
  return `${minutes}dk`;
}

function age(updatedAt: number | null, now: number) {
  return updatedAt === null ? null : Math.max(0, Math.floor((now - updatedAt) / minuteMs));
}

function staleLabel(minutes: number | null, stale: boolean) {
  return minutes !== null && stale ? ` · son güncelleme: ${minutes} dk önce` : '';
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
  return (
    <div className={`lim ${provider}`}>
      <Mascot provider={provider} />
      <div>
        <h3><b>{providerName[provider]}</b><span>{subtitle}</span></h3>
        {rows.map(([label, window]) => {
          const used = window?.usedPct;
          return (
            <div className="row" key={label} title={window === null ? 'kaynak yok' : undefined}>
              <span>{label}<small>{resetTime(window?.resetsAt ?? null, now)}</small></span>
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
}

export function LimitCards({ limits, now, threshold, agyIntervalMin, connected, claudeActive, codexActive }: LimitCardsProps) {
  const { claude, codex, agy } = limits;
  const claudeAge = age(claude.updatedAt, now);
  const codexAge = age(codex.updatedAt, now);
  const agyAge = age(agy.updatedAt, now);
  const codexCurrent = connected && codexActive;
  const agyStale = !connected || agy.error !== null || (agyAge !== null && agyAge >= agyIntervalMin);

  return (
    <section className="limits">
      <LimitCard provider="claude" subtitle="Max" now={now} threshold={threshold}
        rows={ [['5 saat', claude.fiveHour], ['Haftalık', claude.weekly]] }
        source={`kaynak: doğrulanacak${staleLabel(claudeAge, !connected || !claudeActive)}`} />
      <LimitCard provider="codex" subtitle="GPT" now={now} threshold={threshold}
        rows={ [['5 saat', codex.fiveHour], ['Haftalık', codex.weekly]] }
        source={`kaynak: ~/.codex/sessions${codexCurrent && codexAge !== null ? ' · anlık' : staleLabel(codexAge, !codexCurrent)}`} />
      <LimitCard provider="agy" subtitle="Antigravity" now={now} threshold={threshold}
        rows={ [['Gemini 5s', agy.geminiFiveHour], ['Gemini hafta', agy.geminiWeekly], ['Argon hafta', agy.argonWeekly]] }
        sourceTitle={agy.error ?? undefined}
        source={<>kaynak: agy /usage{agyStale ? staleLabel(agyAge, true) : agyAge !== null && ` · ${agyAge} dk önce`}{' '}
          <button type="button" aria-label="Yenile" disabled={!connected} onClick={() => send({ type: 'refreshAgy' })}
            style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer' }}>⟳</button></>} />
    </section>
  );
}
