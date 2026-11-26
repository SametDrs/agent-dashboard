import path from 'node:path';

export function toWorkspace(cwd: string, home: string): { project: string; workspace: string } {
  const w = path.win32;
  const c = w.normalize(cwd).replace(/[\\/]+$/, '');
  const h = w.normalize(home).replace(/[\\/]+$/, '');
  const project = w.basename(c);
  let dir = w.dirname(c);
  const dl = dir.toLowerCase(), hl = h.toLowerCase();
  if (dl === hl) dir = '~';
  else if (dl.startsWith(hl + '\\')) dir = '~' + dir.slice(h.length);
  return { project, workspace: dir };
}
