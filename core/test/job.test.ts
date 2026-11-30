import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, it } from 'vitest';
import { createProcessJob, type ProcessJob } from '../src/process/job';

const win = process.platform === 'win32';
const children: ChildProcess[] = [];
const grandchildren: number[] = [];
const jobs: ProcessJob[] = [];

function track(child: ChildProcess) { children.push(child); return child; }
function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
function sleeper() {
  return track(spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)'], { stdio: 'ignore' }));
}
async function exits(child: ChildProcess, ms = 3000) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return Promise.race([once(child, 'exit').then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), ms))]);
}
async function ready(child: ChildProcess) {
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => resolve());
  });
}

afterEach(() => {
  for (const job of jobs.splice(0)) { try { job.close(); } catch { /* already closed */ } }
  for (const pid of grandchildren.splice(0)) { try { process.kill(pid); } catch { /* gone */ } }
  for (const child of children.splice(0)) { try { child.kill(); } catch { /* gone */ } }
});

function newJob() { const job = createProcessJob(); jobs.push(job); return job; }

it.runIf(win)('closing the job kills an assigned child', async () => {
  const child = sleeper();
  await ready(child);
  const job = newJob();
  job.assign(child.pid!);
  job.close();
  expect(await exits(child)).toBe(true);
});

it.runIf(win)('grandchildren spawned after assignment die too', async () => {
  const script = `process.stdin.once('data',()=>{const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1e3)})`;
  const child = track(spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] }));
  await ready(child);
  const job = newJob();
  job.assign(child.pid!);
  const pid = await new Promise<number>(resolve => {
    child.stdout!.once('data', chunk => resolve(Number(String(chunk).trim())));
    child.stdin!.write('go\n');
  });
  grandchildren.push(pid);
  expect(alive(pid)).toBe(true);
  job.close();
  expect(await exits(child)).toBe(true);
  const deadline = Date.now() + 3000;
  while (alive(pid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  expect(alive(pid)).toBe(false);
});

it.runIf(win)('terminate kills members', async () => {
  const child = sleeper();
  await ready(child);
  const job = newJob();
  job.assign(child.pid!);
  job.terminate();
  expect(await exits(child)).toBe(true);
});

it.runIf(win)('assign to a dead pid throws with an error code', async () => {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  track(child);
  await once(child, 'exit');
  const job = newJob();
  expect(() => job.assign(child.pid!)).toThrow(/error [1-9]\d*/i);
});

it.runIf(!win)('non-win32 returns a no-op job', () => {
  const job = createProcessJob();
  expect(() => { job.assign(1); job.terminate(); job.close(); }).not.toThrow();
});

it.runIf(win)('many jobs can be created (bindings are reused)', () => {
  for (let i = 0; i < 3; i++) newJob().close();
});
