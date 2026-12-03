import type { ChatItem, Provider } from '@shared/types';
import { useT } from '../i18n';
import type { MessageKey, T } from '../i18n';
import { providerName } from './SessionGrid';

type ToolResult = Extract<ChatItem, { kind: 'toolResult' }>;

/** Exit/spawn notices carry JSON `{ code, stderr }`; anything else is shown as plain text. */
function parseNotice(detail: string | undefined): { code: number | null; stderr: string } {
  if (!detail) return { code: null, stderr: '' };
  try {
    const value: unknown = JSON.parse(detail);
    if (value && typeof value === 'object') {
      const { code, stderr } = value as { code?: unknown; stderr?: unknown };
      return { code: typeof code === 'number' ? code : null, stderr: typeof stderr === 'string' ? stderr : '' };
    }
  } catch { /* not JSON */ }
  return { code: null, stderr: detail };
}

function Notice({ item, provider }: { item: Extract<ChatItem, { kind: 'notice' }>; provider: Provider }) {
  const t = useT();
  if (item.code === 'selfHandoff') return <div className="cline chat-notice">{t('chat.notice.selfHandoff')}</div>;
  if (item.code === 'sendFailed' || item.code === 'warning') {
    const reason = item.code === 'sendFailed'
      ? item.error === 'cli-not-found'
        ? t('ctl.error.cli-not-found-provider', { provider: providerName[provider] })
        : t(`ctl.error.${item.error ?? 'unknown'}`)
      : null;
    return (
      <div className="cline chat-notice">
        <strong>{t(`chat.notice.${item.code}`)}</strong>
        {reason && <div>{reason}</div>}
        {item.detail && <div className="chat-notice-detail">{item.detail}</div>}
      </div>
    );
  }
  const { code, stderr } = parseNotice(item.detail);
  const label = t(`chat.notice.${item.code}`, { provider: providerName[provider] }) + (code === null ? '' : ` · ${t('chat.exitCode', { code })}`);
  if (!stderr) return <div className="cline">{label}</div>;
  return (
    <details className="cline">
      <summary>{label}</summary>
      <div className="cdetail-title">{t('chat.stderr')}</div>
      <pre>{stderr}</pre>
    </details>
  );
}

function turnText(item: Extract<ChatItem, { kind: 'turn' }>, t: T) {
  const label = item.interrupted ? t('chat.turn.interrupted') : item.ok ? t('chat.turn.done') : t('chat.turn.failed');
  const parts = [label];
  if (item.durationMs !== null) parts.push(t('chat.turn.seconds', { s: (item.durationMs / 1000).toFixed(1) }));
  if (item.costUsd !== null) parts.push(`$${item.costUsd.toFixed(4)}`);
  return parts.join(' · ');
}

function ChatEntry({ item, result, live, provider }: { item: ChatItem; result: ToolResult | undefined; live: boolean; provider: Provider }) {
  const t = useT();
  const truncated = 'truncated' in item && item.truncated ? ` ${t('chat.truncated')}` : '';
  switch (item.kind) {
    case 'user':
      return (
        <div className={item.undelivered ? 'msg user undelivered' : 'msg user'}>
          {item.undelivered && <div className="delivery-status">{t('chat.undelivered')}</div>}
          {item.text}{truncated}
        </div>
      );
    case 'assistant':
      if (item.notice === 'warning') {
        const detail = item.text.replace(/^Warning: /, '') + truncated;
        return <Notice item={{ seq: item.seq, ts: item.ts, kind: 'notice', code: 'warning', detail }} provider={provider} />;
      }
      return <div className="msg assistant">{item.text}{truncated}</div>;
    case 'tool':
      return (
        <details className="tool">
          <summary>
            <span className="tname">{item.name}</span> <span className="tsum">{item.summary}</span>{' '}
            <span className={result && !result.ok ? 'tstate bad' : 'tstate'}>
              {result ? t(result.ok ? 'chat.toolOk' : 'chat.toolFailed') : t(live ? 'chat.toolRunning' : 'chat.toolNoResult')}
            </span>
          </summary>
          {result && <pre>{result.text}{result.truncated ? ` ${t('chat.truncated')}` : ''}</pre>}
        </details>
      );
    case 'toolResult':
      // A result whose call is not loaded (older page missing).
      return <details className="tool"><summary>{t(item.ok ? 'chat.toolOk' : 'chat.toolFailed')}</summary><pre>{item.text}{truncated}</pre></details>;
    case 'approval':
      return <div className="cline">{t('chat.approval', { tool: item.tool, decision: t(`chat.decision.${item.decision}` satisfies MessageKey) })} · {item.summary}</div>;
    case 'turn':
      return <div className="cline">{turnText(item, t)}</div>;
    case 'notice':
      return <Notice item={item} provider={provider} />;
  }
}

/** The timeline: tool results nest under their call, everything is plain text. */
export function ChatItems({ items, live = true, provider = 'claude' }: { items: ChatItem[]; live?: boolean; provider?: Provider }) {
  const calls = new Set<string>();
  const results = new Map<string, ToolResult>();
  for (const item of items) {
    if (item.kind === 'tool') calls.add(item.toolUseId);
    else if (item.kind === 'toolResult') results.set(item.toolUseId, item);
  }
  return (
    <>
      {items.map(item => {
        if (item.kind === 'toolResult' && calls.has(item.toolUseId)) return null;
        return <ChatEntry key={item.seq} item={item} result={item.kind === 'tool' ? results.get(item.toolUseId) : undefined} live={live} provider={provider} />;
      })}
    </>
  );
}
