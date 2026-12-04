import { useRef, useState } from 'react';
import type { ApprovalAnswer, PendingApproval, Provider, Question } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { runCommand } from './ctlError';
import type { Failure } from './ctlError';
import { diffLineClass } from './DiffView';
import { providerName } from './SessionGrid';
import { BypassConfirm } from './BypassConfirm';

interface ShellInfo { command: string; cwd: string; reason: string; parsed: boolean }
interface EditInfo { diff: string; reason: string }

function parseShell(approval: PendingApproval): ShellInfo | null {
  if (approval.kind !== 'tool' || approval.tool !== 'shell') return null;
  let command = '';
  let cwd = '';
  let reason = '';
  let parsed = false;
  if (approval.detail) {
    try {
      const value: unknown = JSON.parse(approval.detail);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const rec = value as Record<string, unknown>;
        if (typeof rec.command === 'string') command = rec.command;
        else if (Array.isArray(rec.command)) command = rec.command.filter((x): x is string => typeof x === 'string').join(' ');
        if (typeof rec.cwd === 'string') cwd = rec.cwd;
        if (typeof rec.reason === 'string') reason = rec.reason;
        parsed = Boolean(command || cwd || reason);
      }
    } catch { /* plain text detail */ }
  }
  if (!command && approval.summary && approval.summary !== 'shell') command = approval.summary;
  if (!command && !cwd && !reason) return null;
  return { command, cwd, reason, parsed };
}

function parseEdit(approval: PendingApproval): EditInfo | null {
  if (approval.kind !== 'tool' || approval.tool !== 'edit' || (!approval.detail && !approval.reason)) return null;
  try {
    const value: unknown = JSON.parse(approval.detail);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      const reason = approval.reason ?? (typeof rec.reason === 'string' ? rec.reason : '');
      if (typeof rec.diff === 'string') return { diff: rec.diff, reason };
      if (Array.isArray(rec.changes)) {
        const parts = rec.changes.flatMap(entry => {
          if (!entry || typeof entry !== 'object') return [];
          const { path, diff } = entry as { path?: unknown; diff?: unknown };
          const header = typeof path === 'string' && path ? `--- ${path}\n` : '';
          return typeof diff === 'string' && diff ? [`${header}${diff}`] : [];
        });
        if (parts.length) return { diff: parts.join('\n'), reason };
      }
      if (rec.changes && typeof rec.changes === 'object' && !Array.isArray(rec.changes)) {
        const parts = Object.entries(rec.changes as Record<string, unknown>).flatMap(([path, entry]) => {
          if (!entry || typeof entry !== 'object') return [];
          const diff = (entry as { diff?: unknown }).diff;
          return typeof diff === 'string' && diff ? [`--- ${path}\n${diff}`] : [];
        });
        if (parts.length) return { diff: parts.join('\n'), reason };
      }
    }
  } catch { /* detail is already unified diff text */ }
  return { diff: approval.detail, reason: approval.reason ?? '' };
}

function DiffBlock({ text }: { text: string }) {
  return (
    <div className="diff approval-detail">
      {text.split(/\r?\n/).map((line, index) => <div className={diffLineClass(line)} key={index}>{line || '\u00a0'}</div>)}
    </div>
  );
}

function Detail({ text }: { text: string }) {
  if (!text) return null;
  const isDiff = /^(?:@@|diff --git |--- |\+\+\+ )/m.test(text);
  return isDiff ? <DiffBlock text={text} /> : <pre className="approval-detail">{text}</pre>;
}

/** Core limits (clientMsg.ts): reason/answer texts 4000, at most 32 answers. */
const maxText = 4000;
const maxAnswers = 32;

function QuestionForm({ approvalId, questions, onSubmit, disabled }: { approvalId: string; questions: Question[]; onSubmit: (answers: Record<string, string>) => void; disabled: boolean }) {
  const t = useT();
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const otherFor = (q: Question) => q.allowOther ? (q.secret ? other[q.id] : other[q.id]?.trim()) : '';
  const answerFor = (q: Question) => otherFor(q) || (picked[q.id] ?? []).join(', ');
  const complete = questions.every(q => answerFor(q) !== '');
  const valid = questions.length <= maxAnswers && questions.every(q => q.id.length <= maxText && answerFor(q).length <= maxText);

  function toggle(q: Question, label: string) {
    setPicked(current => {
      const now = current[q.id] ?? [];
      const next = !q.multiSelect ? [label] : now.includes(label) ? now.filter(l => l !== label) : [...now, label];
      return { ...current, [q.id]: next };
    });
    // A picked option replaces a typed "Other" answer, for single and multi select alike.
    setOther(current => ({ ...current, [q.id]: '' }));
  }

  return (
    <>
      {questions.map((q, index) => (
        <fieldset className="aq" key={q.id} disabled={disabled}>
          <legend>{q.header ? `${q.header}: ` : ''}{q.question}</legend>
          {q.options.map(option => (
            <label key={option.label} className="aopt" title={option.description ?? undefined}>
              <input type={q.multiSelect ? 'checkbox' : 'radio'} name={`${approvalId}-q${index}`}
                checked={(picked[q.id] ?? []).includes(option.label) && !otherFor(q)}
                onChange={() => toggle(q, option.label)} />
              {option.label}
            </label>
          ))}
          {q.allowOther && (
            <input type={q.secret ? 'password' : 'text'} autoComplete={q.secret ? 'off' : undefined} spellCheck={q.secret ? false : undefined}
              className="num wide" aria-label={t('approval.other')} placeholder={t('approval.other')} value={other[q.id] ?? ''}
              onChange={event => { const text = event.currentTarget.value; setOther(current => ({ ...current, [q.id]: text })); }} />
          )}
        </fieldset>
      ))}
      {!valid && <div className="cerr" role="alert">{t('approval.invalid')}</div>}
      <button type="button" className="btn primary" disabled={disabled || !complete || !valid}
        onClick={() => onSubmit(Object.fromEntries(questions.map(q => [q.id, answerFor(q)])))}>{t('approval.sendAnswer')}</button>
    </>
  );
}

/** One pending approval. The card disappears when core's ctl update drops it from `pending`. */
export function ApprovalCard({ approval, provider }: { approval: PendingApproval; provider?: Provider }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const answering = useRef(false);
  const { kind } = approval;
  const spawn = kind === 'spawn' ? approval.spawn : undefined;
  const questions = kind === 'question' ? (approval.questions ?? []) : [];
  const shell = parseShell(approval);
  const edit = parseEdit(approval);

  async function answer(body: ApprovalAnswer) {
    if (answering.current || (body.decision === 'deny' && reasonTooLong)) return;
    answering.current = true;
    setBusy(true);
    setFailure(null);
    const failed = await runCommand(() => request({ type: 'ctlApprove', sessionId: approval.sessionId, approvalId: approval.id, answer: body }), t);
    // On success stay disabled: the ctl update removes this card. A failed reply or a timeout re-enables it.
    if (failed) { answering.current = false; setFailure(failed); setBusy(false); }
  }

  const reasonTooLong = reason.trim().length > maxText;
  const deny = () => answer(reason.trim() ? { decision: 'deny', message: reason.trim() } : { decision: 'deny' });
  const title = kind === 'spawn' ? t('role.approval.title') : kind === 'plan'
    ? t('approval.plan')
    : kind === 'question'
      ? (provider ? t('approval.question', { provider: providerName[provider] }) : t('approval.questionGeneric'))
      : t('approval.tool', { tool: approval.tool });

  return (
    <div className={`approval ${kind}`} role="group" aria-label={title}>
      <div className="atitle">{title}</div>
      {kind !== 'plan' && !spawn && approval.summary && !shell && <div className="asummary">{approval.summary}</div>}
      {spawn && <>
        <dl className="spawn-details">
          <div><dt>{t('role.pick')}</dt><dd>{spawn.role}</dd></div>
          <div><dt>{t('new.provider')}</dt><dd>{providerName[spawn.provider]}</dd></div>
          <div><dt>{t('composer.model')}</dt><dd>{spawn.model ?? t('chat.default')}</dd></div>
          <div><dt>{t('composer.effort')}</dt><dd>{spawn.effort ?? t('chat.default')}</dd></div>
        </dl>
        <p className="asummary">{spawn.taskPreview}</p>
        <p className="cmuted">{spawn.reason.map(reason => t(`role.approval.${reason}`)).join(' · ')}</p>
        {spawn.bypass && <p className="cerr">{t('bypass.warning', { provider: providerName[spawn.provider] })}</p>}
      </>}
      {shell && (
        <div className="ashell">
          {shell.command && <pre className="ashell-cmd">{shell.command}</pre>}
          {shell.cwd && <div className="ashell-meta"><span className="ashell-lbl">{t('approval.cwd')}</span> <code>{shell.cwd}</code></div>}
          {shell.reason && <div className="ashell-meta"><span className="ashell-lbl">{t('approval.reasonLabel')}</span> <span>{shell.reason}</span></div>}
        </div>
      )}
      {edit && (
        <>
          {edit.reason && <div className="ashell-meta"><span className="ashell-lbl">{t('approval.reasonLabel')}</span> <span>{edit.reason}</span></div>}
          {edit.diff && <DiffBlock text={edit.diff} />}
        </>
      )}
      {kind === 'tool' && !edit && (!shell || !shell.parsed) && approval.detail && (
        <details><summary>{t('approval.details')}</summary><Detail text={approval.detail} /></details>
      )}
      {kind === 'plan' && <Detail text={approval.detail} />}
      {kind === 'question' && (questions.length
        ? <QuestionForm approvalId={approval.id} questions={questions} disabled={busy} onSubmit={answers => void answer({ decision: 'answer', answers })} />
        : <div className="cline">{t('approval.noQuestions')}</div>)}
      {reasonTooLong && <div className="cerr" role="alert">{t('approval.tooLong', { max: maxText })}</div>}
      {failure && <div className="cerr" role="alert">{failure.text}</div>}
      <div className="cbar">
        {kind === 'tool' && <button type="button" className="btn primary" disabled={busy} onClick={() => void answer({ decision: 'allow' })}>{t('approval.allow')}</button>}
        {spawn && <button type="button" className="btn primary" disabled={busy}
          onClick={() => { if (spawn.bypass) setConfirmBypass(true); else void answer({ decision: 'allow' }); }}>{t('role.approval.approve')}</button>}
        {kind === 'tool' && approval.canAllowSession && <button type="button" className="btn" disabled={busy} onClick={() => void answer({ decision: 'allowSession' })}>{t('approval.allowSession')}</button>}
        {kind === 'plan' && <button type="button" className="btn primary" disabled={busy} onClick={() => void answer({ decision: 'allow' })}>{t('approval.approvePlan')}</button>}
        {kind !== 'question' || !questions.length ? null : <span className="cspace" />}
        <input type="text" className="num wide reason" aria-label={t('approval.reason')} placeholder={t('approval.reason')} value={reason} disabled={busy}
          onChange={event => setReason(event.currentTarget.value)} />
        <button type="button" className="btn btn-danger" disabled={busy || reasonTooLong} onClick={() => void deny()}>{kind === 'plan' ? t('approval.keepPlanning') : t('approval.deny')}</button>
      </div>
      {spawn?.bypass && confirmBypass && <BypassConfirm provider={spawn.provider} onCancel={() => setConfirmBypass(false)}
        onConfirm={() => { setConfirmBypass(false); void answer({ decision: 'allow' }); }} />}
    </div>
  );
}
