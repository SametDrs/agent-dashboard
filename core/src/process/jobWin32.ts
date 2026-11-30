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
  // Anonymous structs and type-object signatures register no global koffi names, so a
  // failed bind() can simply be retried without "duplicate type" errors.
  const IO_COUNTERS = koffi.struct({
    ReadOperationCount: 'uint64', WriteOperationCount: 'uint64', OtherOperationCount: 'uint64',
    ReadTransferCount: 'uint64', WriteTransferCount: 'uint64', OtherTransferCount: 'uint64',
  });
  const BASIC = koffi.struct({
    PerProcessUserTimeLimit: 'int64', PerJobUserTimeLimit: 'int64', LimitFlags: 'uint32',
    MinimumWorkingSetSize: 'size_t', MaximumWorkingSetSize: 'size_t', ActiveProcessLimit: 'uint32',
    Affinity: 'uintptr_t', PriorityClass: 'uint32', SchedulingClass: 'uint32',
  });
  const EXTENDED = koffi.struct({
    BasicLimitInformation: BASIC, IoInfo: IO_COUNTERS,
    ProcessMemoryLimit: 'size_t', JobMemoryLimit: 'size_t', PeakProcessMemoryUsed: 'size_t', PeakJobMemoryUsed: 'size_t',
  });
  if (koffi.sizeof(EXTENDED) !== x64ExtendedInfoSize) {
    throw new Error(`Unexpected JOBOBJECT_EXTENDED_LIMIT_INFORMATION size ${koffi.sizeof(EXTENDED)}`);
  }
  // Win32 BOOL is a 32-bit int, not a 1-byte C bool.
  const CreateJobObjectW = kernel32.func('CreateJobObjectW', 'void *', ['void *', 'const char16_t *']);
  const SetInformationJobObject = kernel32.func('SetInformationJobObject', 'int32', ['void *', 'int32', koffi.pointer(EXTENDED), 'uint32']);
  const OpenProcess = kernel32.func('OpenProcess', 'void *', ['uint32', 'int32', 'uint32']);
  const AssignProcessToJobObject = kernel32.func('AssignProcessToJobObject', 'int32', ['void *', 'void *']);
  const TerminateJobObject = kernel32.func('TerminateJobObject', 'int32', ['void *', 'uint32']);
  const CloseHandle = kernel32.func('CloseHandle', 'int32', ['void *']);
  // koffi protects the thread's last-error value from Node/V8, so this must be the very next call.
  const GetLastError = kernel32.func('GetLastError', 'uint32', []);

  return { CreateJobObjectW, SetInformationJobObject, OpenProcess, AssignProcessToJobObject, TerminateJobObject, CloseHandle, GetLastError };
}

let api: ReturnType<typeof bind> | undefined;

export function createWin32Job(): ProcessJob {
  const { CreateJobObjectW, SetInformationJobObject, OpenProcess, AssignProcessToJobObject, TerminateJobObject, CloseHandle, GetLastError } = api ??= bind();
  const handle = CreateJobObjectW(null, null);
  if (!handle) throw new Error(`CreateJobObjectW failed: error ${GetLastError()}`);
  const info = { BasicLimitInformation: { LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } };
  if (!SetInformationJobObject(handle, JobObjectExtendedLimitInformation, info, x64ExtendedInfoSize)) {
    const code = GetLastError();
    CloseHandle(handle);
    throw new Error(`SetInformationJobObject failed: error ${code}`);
  }
  let open = true;

  return {
    assign(pid) {
      if (!open) throw new Error('Job is closed');
      const proc = OpenProcess(PROCESS_SET_QUOTA_AND_TERMINATE, 0, pid);
      if (!proc) throw new Error(`OpenProcess(${pid}) failed: error ${GetLastError()}`);
      try {
        if (!AssignProcessToJobObject(handle, proc)) throw new Error(`AssignProcessToJobObject(${pid}) failed: error ${GetLastError()}`);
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
