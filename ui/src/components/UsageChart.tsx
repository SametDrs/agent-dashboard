import { useMemo, useRef, useState } from 'react';
import type { DailyTokens } from '@shared/types';
import { providerName } from './SessionGrid';
import { useT } from '../i18n';

const order = ['claude', 'codex', 'agy'] as const;
const colors = { claude: 'var(--color-claude)', codex: 'var(--color-codex)', agy: 'var(--color-agy)' };
const dayKey = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' });
const width = 760;
const height = 220;
const left = 44;
const right = width - 8;
const top = 10;
const bottom = height - 26;
const plotHeight = bottom - top;
const groupWidth = (right - left) / 7;
const barWidth = Math.min(44, groupWidth * .55);

function shortTokens(tokens: number) {
  return `${Number((tokens / 1000).toFixed(3))}k`;
}

function roundedBar(x: number, y: number, base: number) {
  const radius = Math.min(4, base - y);
  return `M${x},${base}V${y + radius}a${radius},${radius} 0 0 1 ${radius},-${radius}h${barWidth - 2 * radius}a${radius},${radius} 0 0 1 ${radius},${radius}V${base}Z`;
}

export function UsageChart({ daily, now }: { daily: DailyTokens[]; now: number }) {
  const t = useT();
  const locale = t('locale');
  const dayLabel = useMemo(() => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }), [locale]);
  const [tableView, setTableView] = useState(false);
  const [hover, setHover] = useState<{ index: number; x: number; y: number } | null>(null);
  const box = useRef<HTMLElement>(null);
  const byDay = new Map(daily.map(row => [row.day, row]));
  const today = new Date(now);
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6 + index);
    const day = dayKey.format(date);
    const row = byDay.get(day) ?? { day, claude: 0, codex: 0, agy: 0 };
    return { ...row, label: dayLabel.format(date), total: row.claude + row.codex + row.agy };
  });
  const peak = Math.max(...days.map(row => row.total));
  const tick = 200_000 * Math.max(1, Math.ceil(peak / 1_000_000));
  const ticks = Math.max(1, Math.ceil(peak / tick));
  const scale = plotHeight / (tick * ticks);
  const hovered = hover ? days[hover.index] : null;

  return (
    <section className="chartbox" ref={box} style={{ border: 0, borderRadius: 0 }}>
      <div className="ch">
        <h3 style={{ color: 'var(--color-text-muted)', fontWeight: 500 }}>{t('usage.last7')}</h3>
        <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
          <div className="legend">
            {order.map(provider => <span key={provider}><i style={{ background: `var(--color-${provider})` }} />{providerName[provider]}</span>)}
          </div>
          <button type="button" className="linkbtn" onClick={() => { setHover(null); setTableView(value => !value); }}>
            {t(tableView ? 'usage.chart' : 'usage.table')}
          </button>
        </div>
      </div>
      <div className="usage-chart">
        {tableView ? (
          <table className="tv">
            <thead><tr><th scope="col">{t('usage.day')}</th>{order.map(provider => <th key={provider} scope="col">{providerName[provider]}</th>)}<th scope="col">{t('usage.total')}</th></tr></thead>
            <tbody>{days.map(row => (
              <tr key={row.day}><td>{row.label}</td>{order.map(provider => <td key={provider}>{shortTokens(row[provider])}</td>)}<td>{shortTokens(row.total)}</td></tr>
            ))}</tbody>
          </table>
        ) : (
          <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={t('usage.aria')}>
            {Array.from({ length: ticks + 1 }, (_, index) => {
              const value = index * tick;
              const y = bottom - value * scale;
              return (
                <g key={value}>
                  <line x1={left} x2={right} y1={y} y2={y} style={{ stroke: 'var(--color-border)' }} />
                  <text x={left - 8} y={y + 4} textAnchor="end" fontSize="11" className="mono" style={{ fill: 'var(--color-text-subtle)' }}>{shortTokens(value)}</text>
                </g>
              );
            })}
            {days.map((row, index) => {
              const startX = left + groupWidth * index;
              const x = startX + (groupWidth - barWidth) / 2;
              const topProvider = order.findLast(provider => row[provider] > 0);
              let base = bottom;
              let hasLowerSegment = false;
              return (
                <g key={row.day} data-day={row.day}>
                  {order.map(provider => {
                    const segmentHeight = row[provider] * scale;
                    const y = base - segmentHeight;
                    const gap = hasLowerSegment ? Math.min(2, segmentHeight / 2) : 0;
                    const segmentBase = base - gap;
                    base = y;
                    hasLowerSegment ||= segmentHeight > 0;
                    return provider === topProvider
                      ? <path key={provider} data-provider={provider} style={{ fill: colors[provider] }} d={roundedBar(x, y, segmentBase)} />
                      : <rect key={provider} data-provider={provider} style={{ fill: colors[provider] }} x={x} y={y} width={barWidth} height={segmentBase - y} />;
                  })}
                  <text x={x + barWidth / 2} y={height - 8} textAnchor="middle" fontSize="11" style={{ fill: 'var(--color-text-muted)' }}>{row.label}</text>
                  <rect x={startX} y={top} width={groupWidth} height={plotHeight} className="hit" data-i={index}
                    style={{ fill: hover?.index === index ? 'color-mix(in srgb, var(--color-text) 3%, transparent)' : 'transparent' }} onMouseLeave={() => setHover(null)}
                    onMouseMove={event => {
                      const bounds = box.current?.getBoundingClientRect();
                      if (!bounds) return;
                      let x = event.clientX - bounds.left + 14;
                      if (x + 170 > bounds.width) x -= 190;
                      setHover({ index, x: Math.max(0, x), y: Math.max(0, event.clientY - bounds.top - 20) });
                    }} />
                </g>
              );
            })}
          </svg>
        )}
      </div>
      {hover && hovered && (
        <div className="tip" role="tooltip" style={{ left: hover.x, top: hover.y, opacity: 1 }}>
          <div style={{ color: 'var(--color-text-muted)', marginBottom: 4 }}>{hovered.label}</div>
          {[...order].reverse().map(provider => (
            <div key={provider}><span><i style={{ background: colors[provider] }} />{providerName[provider]}</span><span>{shortTokens(hovered[provider])}</span></div>
          ))}
          <div style={{ borderTop: '1px solid var(--color-border)', marginTop: 4, paddingTop: 4 }}><span>{t('usage.total')}</span><span>{shortTokens(hovered.total)}</span></div>
        </div>
      )}
    </section>
  );
}
