import { useEffect, useState } from 'react';
import type { FileDiff } from '@shared/types';
import { onTerminal, send } from '../../coreStore';
import { useT } from '../../i18n';
import { useDockView, usePanelVisible } from '../../layout/DockContext';
import { DiffView } from '../DiffView';

function SessionDiff({ targetId, shared, snapshotEpoch }: { targetId: string; shared: boolean; snapshotEpoch: number }) {
  const [files, setFiles] = useState<FileDiff[]>([]);
  useEffect(() => onTerminal(message => {
    if (message.type === 'diff' && message.targetId === targetId) setFiles(message.files);
  }), [targetId]);

  useEffect(() => {
    // The transcript modal owns the same target subscription while it is open.
    if (shared) return;
    send({ type: 'subscribe', targetId });
    return () => send({ type: 'unsubscribe', targetId });
  }, [shared, snapshotEpoch, targetId]);

  return <DiffView files={files} />;
}

export function DiffPanel() {
  const t = useT();
  const { chatSession, chatId, selected, limitCards: { connected }, snapshotEpoch, terminalTargetId } = useDockView();
  const visible = usePanelVisible('diff');
  const reader = !chatId && !selected?.virtual ? selected?.session : undefined;
  const targetId = chatSession?.nativeId ? `${chatSession.provider}:${chatSession.nativeId}` : reader?.id;
  if (!targetId) return <div className="diff-empty">— {t(chatSession ? 'panel.diffNoNativeId' : 'panel.diffNoSession')}</div>;
  if (!connected) return <div className="diff-empty">— {t('ctl.error.disconnected')}</div>;
  return visible && <SessionDiff key={targetId} targetId={targetId} shared={targetId === terminalTargetId} snapshotEpoch={snapshotEpoch} />;
}
