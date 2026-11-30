import path from 'node:path';

export function toWorkspace(cwd: string, home: string): { project: string; workspace: string } {
  const w = path.win32;
  const strip = (x: string) => { const n = w.normalize(x); return w.parse(n).root === n ? n : n.replace(/[\\/]+$/, ''); };
  const c = strip(cwd);
  const h = strip(home);
  const project = w.basename(c) || c;
  let dir = w.dirname(c);
  const dl = dir.toLowerCase(), hl = h.toLowerCase();
  if (dl === hl) dir = '~';
  else if (dl.startsWith(hl + '\\')) dir = '~' + dir.slice(h.length);
  return { project, workspace: dir };
}
