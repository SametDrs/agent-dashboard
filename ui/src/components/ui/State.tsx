import type { ReactNode } from 'react';

/**
 * Shared empty state: a title, an optional hint and an optional action.
 * `live` makes it a polite status region; use it only where the content changes at runtime, not for static placeholders.
 * With an action, only the title and hint form the live region; the action button never sits inside it.
 */
export function EmptyState({ title, hint, action, compact, live }: { title: string; hint?: string; action?: ReactNode; compact?: boolean; live?: boolean }) {
  const text = <>
    <p className="state-title">{title}</p>
    {hint && <p className="state-hint">{hint}</p>}
  </>;
  return <div className={compact ? 'state-empty compact' : 'state-empty'} role={live && !action ? 'status' : undefined}>
    {live && action ? <div className="state-live" role="status">{text}</div> : text}
    {action}
  </div>;
}

/** A retry button always has a name: `onRetry` and `retryLabel` come together or not at all. */
type Retry = { onRetry: () => void; retryLabel: string } | { onRetry?: undefined; retryLabel?: undefined };

/** Shared inline error with an optional retry button. */
export function ErrorNote({ children, onRetry, retryLabel }: { children: ReactNode } & Retry) {
  return <div className="state-error" role="alert">
    {children}
    {onRetry && <button type="button" className="btn sm" onClick={onRetry}>{retryLabel}</button>}
  </div>;
}
