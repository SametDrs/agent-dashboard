import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { version } from '../../../package.json';
import { APP_NAME } from '../../../shared/appInfo';
import type { ModelOption, Provider } from '../../../shared/types';
import { parseClaudeModels, spawnClaude } from '../providers/claude/adapter';
import { encodeControlRequest, parseClaudeLine } from '../providers/claude/protocol';
import { spawnCodex } from '../providers/codex/adapter';
import { createRpcPeer } from '../providers/jsonrpc';
import { createLineReader } from '../providers/ndjson';
import { killProcessTree } from '../providers/processTree';
import { modelSchema } from '../roles/schema';

const PROBE_TIMEOUT_MS = 10_000;
const MAX_MODELS = 200;
const MAX_CODEX_PAGES = 20;
const codexPage = z.object({ data: z.array(z.unknown()), nextCursor: z.string().nullish() });
const codexEffort = z.object({ reasoningEffort: z.string() }).optional().catch(undefined);
const codexModel = z.object({
  id: modelSchema.optional().catch(undefined), model: modelSchema.optional().catch(undefined),
  displayName: z.string().optional().catch(undefined), isDefault: z.boolean().optional().catch(undefined),
  supportedReasoningEfforts: z.array(codexEffort).optional().catch(undefined),
});

export type ProbeCommand = { command: string; prefixArgs: string[] };

export function isMissingBinaryError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function readOutput(child: ChildProcessWithoutNullStreams, line: (line: string) => void, close: () => void): () => void {
  const reader = createLineReader(line);
  function dispose() {
    child.stdout.off('data', reader.push);
    child.stdout.off('end', finish);
    child.stdout.off('close', finish);
    child.stdout.off('error', finish);
    child.off('close', finish);
    child.off('error', finish);
  }
  function finish() {
    dispose();
    reader.end();
    close();
  }
  child.stdout.on('data', reader.push);
  child.stdout.once('end', finish);
  child.stdout.once('close', finish);
  child.stdout.once('error', finish);
  child.once('close', finish);
  child.once('error', finish);
  return dispose;
}

async function listCodex(child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<ModelOption[]> {
  signal.throwIfAborted();
  const peer = createRpcPeer({ write: line => { child.stdin.write(line); } }, { jsonrpcField: false, log: () => {} });
  const closePeer = () => { void peer.close(new Error('Model list probe closed')); };
  signal.addEventListener('abort', closePeer, { once: true });
  const dispose = readOutput(child, peer.push, closePeer);
  try {
    await peer.request('initialize', {
      clientInfo: { name: APP_NAME, title: null, version },
      capabilities: { experimentalApi: false, requestAttestation: false },
    }, { timeoutMs: 0 });
    signal.throwIfAborted();
    peer.notify('initialized', undefined);

    const models: ModelOption[] = [];
    const cursors = new Set<string>();
    let cursor: string | null | undefined;
    for (let pageNumber = 0; pageNumber < MAX_CODEX_PAGES; pageNumber++) {
      const page = codexPage.parse(await peer.request('model/list', cursor ? { cursor } : {}, { timeoutMs: 0 }));
      signal.throwIfAborted();
      for (const entry of page.data) {
        const parsed = codexModel.safeParse(entry);
        if (!parsed.success) continue;
        const { id, model, displayName, supportedReasoningEfforts, isDefault } = parsed.data;
        const value = model ?? id;
        if (!value) continue;
        const option: ModelOption = { value, label: displayName || value };
        if (supportedReasoningEfforts) {
          option.efforts = supportedReasoningEfforts.flatMap(effort => effort ? [effort.reasoningEffort] : []);
        }
        if (isDefault !== undefined) option.isDefault = isDefault;
        models.push(option);
        if (models.length === MAX_MODELS) return models;
      }
      cursor = page.nextCursor;
      if (!cursor) break;
      if (cursors.has(cursor)) return [];
      cursors.add(cursor);
    }
    return models;
  } finally {
    signal.removeEventListener('abort', closePeer);
    dispose();
    closePeer();
  }
}

function listClaude(child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<ModelOption[] | null> {
  const requestId = 'model-list-init';
  return new Promise(resolve => {
    signal.throwIfAborted();
    const dispose = readOutput(child, line => {
      let parsed;
      try { parsed = parseClaudeLine(line); } catch { return; }
      if (!parsed.known || parsed.msg.type !== 'control_response') return;
      const response = parsed.msg.response;
      if (response.request_id !== requestId) return;
      finish(response.subtype === 'success' ? parseClaudeModels(response.response) : null);
    }, noReply);
    function noReply() { finish(null); }
    function finish(models: ModelOption[] | null) {
      signal.removeEventListener('abort', noReply);
      dispose();
      resolve(models);
    }
    signal.addEventListener('abort', noReply, { once: true });
    child.stdin.write(encodeControlRequest(requestId, { subtype: 'initialize' }));
  });
}

export async function probeModels(
  provider: Provider, binary: string | ProbeCommand, signal: AbortSignal,
): Promise<ModelOption[] | null> {
  if (provider === 'agy' || signal.aborted) return null;
  const command = typeof binary === 'string' ? { command: binary, prefixArgs: [] } : binary;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = provider === 'claude' ? spawnClaude(command, tmpdir()) : spawnCodex(command, tmpdir());
  } catch (error) {
    if (isMissingBinaryError(error)) throw error;
    return null;
  }

  const stop = new AbortController();
  const active = AbortSignal.any([signal, stop.signal]);
  const timer = setTimeout(() => stop.abort(), PROBE_TIMEOUT_MS);
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  let spawnError: Error | undefined;
  child.on('error', error => { if (child.pid === undefined) spawnError = error; });
  // A broken stdin or stderr can accompany the last reply on stdout.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {});
  child.stderr.resume();

  let models: ModelOption[] | null = null;
  try {
    const result = await (provider === 'claude' ? listClaude(child, active) : listCodex(child, active));
    if (!active.aborted) models = result;
  } catch {
    // A failed handshake or closed transport allows the catalog to fall back.
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => killProcessTree(child, (error, delivered) => {
        if ((error || !delivered) && child.exitCode === null && child.signalCode === null) {
          console.error('Model probe process tree kill failed', error ?? 'signal not delivered');
        }
        resolve();
      }));
      // Signal delivery alone does not confirm that the process is gone.
      await exited;
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
  if (isMissingBinaryError(spawnError)) throw spawnError;
  return signal.aborted ? null : models;
}
