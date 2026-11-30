import { createWin32Job } from './jobWin32';

export interface ProcessJob {
  /** Throws on failure with the Win32 error code in the message. */
  assign(pid: number): void;
  /** Kills every process in the job, then closes the handle (the job is unusable afterwards). */
  terminate(): void;
  /** Closing the last handle kills all members (KILL_ON_JOB_CLOSE). */
  close(): void;
}

export function createProcessJob(): ProcessJob {
  if (process.platform === 'win32') return createWin32Job();
  return { assign() {}, terminate() {}, close() {} };
}
