import type { ReactNode } from 'react';

/** Shared empty state: a title, an optional hint and an optional action. */
export function EmptyState({ title, hint, action, compact }: { title: string; hint?: string; action?: ReactNode; compact?: boolean }) {
  return <div className={compact ? 'state-empty compact' : 'state-empty'} role="status">
    <p className="state-title">{title}</p>
    {hint && <p className="state-hint">{hint}</p>}
    {action}
  </div>;
}

/** Shared inline error with an optional retry button. */
export function ErrorNote({ children, onRetry, retryLabel }: { children: ReactNode; onRetry?: () => void; retryLabel?: string }) {
  return <div className="state-error" role="alert">
    {children}
    {onRetry && <button type="button" className="btn sm" onClick={onRetry}>{retryLabel}</button>}
  </div>;
}
