import { useState } from 'react';
import type { ApprovalAnswer, PendingApproval } from '@shared/types';
import { request } from '../coreStore';
import { useT } from '../i18n';
import { runCommand } from './ctlError';
import type { Failure } from './ctlError';
import { diffLineClass } from './DiffView';

interface Question { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] }

/** The question list of AskUserQuestion (detail is its pretty-printed JSON); anything unexpected is skipped. */
export function parseQuestions(detail: string): Question[] {
  try {
    const value: unknown = JSON.parse(detail);
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry: unknown) => {
      if (!entry || typeof entry !== 'object') return [];
      const { question, header, multiSelect, options } = entry as Record<string, unknown>;
      if (typeof question !== 'string' || !question) return [];
      const list = Array.isArray(options) ? options : [];
      return [{
        question, header: typeof header === 'string' ? header : '', multiSelect: multiSelect === true,
        options: list.flatMap((option: unknown) => {
          if (!option || typeof option !== 'object') return [];
          const { label, description } = option as Record<string, unknown>;
          return typeof label === 'string' ? [{ label, description: typeof description === 'string' ? description : '' }] : [];
        }),
      }];
    });
  } catch {
    return [];
  }
}

function Detail({ text }: { text: string }) {
  if (!text) return null;
  const isDiff = /^@@/m.test(text);
  return isDiff
    ? <div className="diff approval-detail">{text.split(/\r?\n/).map((line, index) => <div className={diffLineClass(line)} key={index}>{line || ' '}</div>)}</div>
    : <pre className="approval-detail">{text}</pre>;
}

/** Core limits (clientMsg.ts): reason/answer texts 4000, at most 32 answers. */
const maxText = 4000;
const maxAnswers = 32;

function QuestionForm({ approvalId, questions, onSubmit, disabled }: { approvalId: string; questions: Question[]; onSubmit: (answers: Record<string, string>) => void; disabled: boolean }) {
  const t = useT();
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const answerFor = (q: Question) => other[q.question]?.trim() || (picked[q.question] ?? []).join(', ');
  const complete = questions.every(q => answerFor(q) !== '');
  const valid = questions.length <= maxAnswers && questions.every(q => q.question.length <= maxText && answerFor(q).length <= maxText);

  function toggle(q: Question, label: string) {
    setPicked(current => {
      const now = current[q.question] ?? [];
      const next = !q.multiSelect ? [label] : now.includes(label) ? now.filter(l => l !== label) : [...now, label];
      return { ...current, [q.question]: next };
    });
    // A picked option replaces a typed "Other" answer, for single and multi select alike.
    setOther(current => ({ ...current, [q.question]: '' }));
  }

  return (
    <>
      {questions.map((q, index) => (
        <fieldset className="aq" key={q.question} disabled={disabled}>
          <legend>{q.header ? `${q.header}: ` : ''}{q.question}</legend>
          {q.options.map(option => (
            <label key={option.label} className="aopt" title={option.description}>
              <input type={q.multiSelect ? 'checkbox' : 'radio'} name={`${approvalId}-q${index}`} checked={(picked[q.question] ?? []).includes(option.label) && !other[q.question]?.trim()}
                onChange={() => toggle(q, option.label)} />
              {option.label}
            </label>
          ))}
          <input type="text" className="num wide" aria-label={t('approval.other')} placeholder={t('approval.other')} value={other[q.question] ?? ''}
            onChange={event => { const text = event.currentTarget.value; setOther(current => ({ ...current, [q.question]: text })); }} />
        </fieldset>
      ))}
      {!valid && <div className="cerr" role="alert">{t('approval.invalid')}</div>}
      <button type="button" className="btn primary" disabled={disabled || !complete || !valid}
        onClick={() => onSubmit(Object.fromEntries(questions.map(q => [q.question, answerFor(q)])))}>{t('approval.sendAnswer')}</button>
    </>
  );
}

/** One pending approval. The card disappears when core's ctl update drops it from `pending`. */
export function ApprovalCard({ approval }: { approval: PendingApproval }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState<Failure | null>(null);
  const { kind } = approval;
  const questions = kind === 'question' ? parseQuestions(approval.detail) : [];

  async function answer(body: ApprovalAnswer) {
    if (busy || reasonTooLong) return;
    setBusy(true);
    setFailure(null);
    const failed = await runCommand(() => request({ type: 'ctlApprove', sessionId: approval.sessionId, approvalId: approval.id, answer: body }), t);
    // On success stay disabled: the ctl update removes this card. A failed reply or a timeout re-enables it.
    if (failed) { setFailure(failed); setBusy(false); }
  }

  const reasonTooLong = reason.trim().length > maxText;
  const deny = () => answer(reason.trim() ? { decision: 'deny', message: reason.trim() } : { decision: 'deny' });
  const title = kind === 'plan' ? t('approval.plan') : kind === 'question' ? t('approval.question') : t('approval.tool', { tool: approval.tool });

  return (
    <div className={`approval ${kind}`} role="group" aria-label={title}>
      <div className="atitle">{title}</div>
      {kind !== 'plan' && approval.summary && <div className="asummary">{approval.summary}</div>}
      {kind === 'tool' && approval.detail && <details><summary>{t('approval.details')}</summary><Detail text={approval.detail} /></details>}
      {kind === 'plan' && <Detail text={approval.detail} />}
      {kind === 'question' && (questions.length
        ? <QuestionForm approvalId={approval.id} questions={questions} disabled={busy} onSubmit={answers => void answer({ decision: 'answer', answers })} />
        : <div className="cline">{t('approval.noQuestions')}</div>)}
      {reasonTooLong && <div className="cerr" role="alert">{t('approval.tooLong', { max: maxText })}</div>}
      {failure && <div className="cerr" role="alert">{failure.text}</div>}
      <div className="cbar">
        {kind === 'tool' && <button type="button" className="btn primary" disabled={busy} onClick={() => void answer({ decision: 'allow' })}>{t('approval.allow')}</button>}
        {kind === 'tool' && approval.canAllowSession && <button type="button" className="btn" disabled={busy} onClick={() => void answer({ decision: 'allowSession' })}>{t('approval.allowSession')}</button>}
        {kind === 'plan' && <button type="button" className="btn primary" disabled={busy} onClick={() => void answer({ decision: 'allow' })}>{t('approval.approvePlan')}</button>}
        {kind !== 'question' || !questions.length ? null : <span className="cspace" />}
        <input type="text" className="num wide reason" aria-label={t('approval.reason')} placeholder={t('approval.reason')} value={reason} disabled={busy}
          onChange={event => setReason(event.currentTarget.value)} />
        <button type="button" className="btn btn-danger" disabled={busy || reasonTooLong} onClick={() => void deny()}>{kind === 'plan' ? t('approval.keepPlanning') : t('approval.deny')}</button>
      </div>
    </div>
  );
}
