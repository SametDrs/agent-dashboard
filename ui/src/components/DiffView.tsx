import { useState } from 'react';
import type { FileDiff } from '@shared/types';
import { activateOnKey } from './SessionGrid';
import { useT } from '../i18n';

export function diffLineClass(line: string) {
  if (/^(?:@@|diff --git |index |--- |\+\+\+ )/.test(line)) return 'h';
  if (line.startsWith('+')) return 'a';
  if (line.startsWith('-')) return 'd';
  return 'n';
}

export function DiffView({ files }: { files: FileDiff[] }) {
  const t = useT();
  const [selected, setSelected] = useState<string>();
  const file = files.find(candidate => candidate.path === selected) ?? files[0];
  if (!file) return <div className="diff-empty">{t('diff.empty')}</div>;

  return (
    <div className="diffwrap">
      <div className="files">
        {files.map(entry => {
          const pick = () => setSelected(entry.path);
          return (
            <div key={entry.path} className={entry === file ? 'on' : undefined} role="button" tabIndex={0}
              aria-pressed={entry === file} onClick={pick} onKeyDown={event => activateOnKey(event, pick)}>
              <span title={entry.path}>{entry.path.split(/[\\/]/).at(-1)}</span>
              <em><span className="a">+{entry.added}</span> <span className="d">-{entry.removed}</span></em>
            </div>
          );
        })}
      </div>
      <div className="diff" key={file.path}>
        {file.unified.split(/\r?\n/).map((line, index) => (
          <div className={diffLineClass(line)} key={index}>{line || '\u00a0'}</div>
        ))}
      </div>
    </div>
  );
}
