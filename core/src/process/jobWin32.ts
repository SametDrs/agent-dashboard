import { createRequire } from 'node:module';
import type { ProcessJob } from './job';

const JobObjectExtendedLimitInformation = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
const PROCESS_SET_QUOTA_AND_TERMINATE = 0x0101; // PROCESS_SET_QUOTA | PROCESS_TERMINATE
const x64ExtendedInfoSize = 144;

// koffi is loaded on first use so non-win32 platforms never touch kernel32.
const req = createRequire(import.meta.url);

function bind() {
  if (process.arch !== 'x64' && process.arch !== 'arm64') throw new Error(`Unsupported architecture: ${process.arch}`);
  const koffi = req('koffi') as typeof import('koffi');
  const kernel32 = koffi.load('kernel32.dll');
  const IO_COUNTERS = koffi.struct('IO_COUNTERS', {
    ReadOperationCount: 'uint64', WriteOperationCount: 'uint64', OtherOperationCount: 'uint64',
    ReadTransferCount: 'uint64', WriteTransferCount: 'uint64', OtherTransferCount: 'uint64',
  });
  const BASIC = koffi.struct('JOBOBJECT_BASIC_LIMIT_INFORMATION', {
    PerProcessUserTimeLimit: 'int64', PerJobUserTimeLimit: 'int64', LimitFlags: 'uint32',
    MinimumWorkingSetSize: 'size_t', MaximumWorkingSetSize: 'size_t', ActiveProcessLimit: 'uint32',
    Affinity: 'uintptr_t', PriorityClass: 'uint32', SchedulingClass: 'uint32',
  });
  const EXTENDED = koffi.struct('JOBOBJECT_EXTENDED_LIMIT_INFORMATION', {
    BasicLimitInformation: BASIC, IoInfo: IO_COUNTERS,
    ProcessMemoryLimit: 'size_t', JobMemoryLimit: 'size_t', PeakProcessMemoryUsed: 'size_t', PeakJobMemoryUsed: 'size_t',
  });
  if (koffi.sizeof(EXTENDED) !== x64ExtendedInfoSize) {
    throw new Error(`Unexpected JOBOBJECT_EXTENDED_LIMIT_INFORMATION size ${koffi.sizeof(EXTENDED)}`);
  }
  const CreateJobObjectW = kernel32.func('void *CreateJobObjectW(void *attrs, const char16_t *name)');
  const SetInformationJobObject = kernel32.func(
    'bool SetInformationJobObject(void *job, int cls, _In_ JOBOBJECT_EXTENDED_LIMIT_INFORMATION *info, uint32 size)');
  const OpenProcess = kernel32.func('void *OpenProcess(uint32 access, bool inherit, uint32 pid)');
  const AssignProcessToJobObject = kernel32.func('bool AssignProcessToJobObject(void *job, void *process)');
  const TerminateJobObject = kernel32.func('bool TerminateJobObject(void *job, uint32 code)');
  const CloseHandle = kernel32.func('bool CloseHandle(void *handle)');
  const GetLastError = kernel32.func('uint32 GetLastError()');

  return { koffi, CreateJobObjectW, SetInformationJobObject, OpenProcess, AssignProcessToJobObject, TerminateJobObject, CloseHandle, GetLastError };
}

let api: ReturnType<typeof bind> | undefined;

export function createWin32Job(): ProcessJob {
  const { koffi, CreateJobObjectW, SetInformationJobObject, OpenProcess, AssignProcessToJobObject, TerminateJobObject, CloseHandle, GetLastError } = api ??= bind();
  const handle = CreateJobObjectW(null, null);
  if (!handle) throw new Error(`CreateJobObjectW failed: error ${koffi.errno()}`);
  const info = { BasicLimitInformation: { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } };
  if (!SetInformationJobObject(handle, JobObjectExtendedLimitInformation, info, x64ExtendedInfoSize)) {
    const code = koffi.errno();
    CloseHandle(handle);
    throw new Error(`SetInformationJobObject failed: error ${code}`);
  }
  let open = true;
  const lastError = () => koffi.errno() || GetLastError();

  return {
    assign(pid) {
      if (!open) throw new Error('Job is closed');
      const proc = OpenProcess(PROCESS_SET_QUOTA_AND_TERMINATE, false, pid);
      if (!proc) throw new Error(`OpenProcess(${pid}) failed: error ${lastError()}`);
      try {
        if (!AssignProcessToJobObject(handle, proc)) throw new Error(`AssignProcessToJobObject(${pid}) failed: error ${lastError()}`);
      } finally { CloseHandle(proc); }
    },
    terminate() {
      if (!open) return;
      try { TerminateJobObject(handle, 1); } finally { this.close(); }
    },
    close() {
      if (!open) return;
      open = false;
      CloseHandle(handle);
    },
  };
}
