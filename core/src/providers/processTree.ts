import { execFile, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { createProcessJob, type ProcessJob } from '../process/job'

const windowsJobs = new WeakMap<ChildProcess, ProcessJob>()
const TASKKILL_TIMEOUT_MS = 1000

/** Clean up descendants once the CLI exits, including after a graceful EOF. */
export function trackProcessTree(child: ChildProcess): void {
  const { pid } = child
  if (pid === undefined) return
  if (process.platform !== 'win32') {
    // POSIX descendants survive if the core process itself crashes.
    child.once('exit', () => killProcessGroup(pid))
    return
  }
  let job: ProcessJob | undefined
  try {
    job = createProcessJob()
    job.assign(pid)
    windowsJobs.set(child, job)
  } catch {
    job?.close()
    job = undefined
  }
  const release = () => {
    child.off('exit', release)
    child.off('close', release)
    windowsJobs.delete(child)
    if (job) job.close()
    else taskkillTree(pid, () => {})
  }
  child.once('exit', release)
  child.once('close', release)
}

function taskkillTree(pid: number, done: (error: Error | null) => void): void {
  const systemRoot = process.env.SystemRoot
  const taskkill = systemRoot ? join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe'
  try {
    execFile(taskkill, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, shell: false, timeout: TASKKILL_TIMEOUT_MS }, done)
  } catch (error) {
    done(error as Error)
  }
}

/** Once the leader has exited only its POSIX process group may be signalled. */
export async function killPidTree(pid: number, leaderLive = true): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid terminal PID');
  if (process.platform === 'win32') {
    if (leaderLive) await new Promise<void>((resolve, reject) => taskkillTree(pid, error => error ? reject(error) : resolve()));
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  if (leaderLive) {
    try { process.kill(pid, 'SIGKILL'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }
}

/** Also works after the group leader has exited, if descendants are still running. */
function killProcessGroup(pid: number): boolean {
  try { return process.kill(-pid, 'SIGKILL') } catch { return false }
}

export function killProcessTree(child: ChildProcess, done: (error: Error | null, delivered: boolean) => void): void {
  const killChild = () => {
    let delivered: boolean
    try { delivered = child.kill('SIGKILL') }
    catch (error) { done(error as Error, false); return }
    done(null, delivered)
  }

  const { pid } = child
  if (pid !== undefined && process.platform === 'win32') {
    const fallback = () => {
      const job = windowsJobs.get(child)
      if (!job) return killChild()
      windowsJobs.delete(child)
      try { job.terminate() } catch { killChild(); return }
      done(null, true)
    }
    taskkillTree(pid, error => {
      if (error) fallback()
      else done(null, true)
    })
  } else if (pid !== undefined && killProcessGroup(pid)) {
    done(null, true)
  } else {
    killChild()
  }
}
