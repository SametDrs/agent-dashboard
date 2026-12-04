import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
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

const PROBE_TIMEOUT_MS = 10_000;
const EXIT_GRACE_MS = 1000;
const codexPage = z.object({ data: z.array(z.unknown()), nextCursor: z.string().nullish() });
const codexModel = z.object({
  id: z.string().min(1), displayName: z.string().optional(), isDefault: z.boolean().optional(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })).optional(),
});

async function listCodex(child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<ModelOption[]> {
  signal.throwIfAborted();
  const peer = createRpcPeer({ write: line => { child.stdin.write(line); } }, { jsonrpcField: false, log: () => {} });
  const reader = createLineReader(peer.push);
  const closePeer = () => { void peer.close(new Error('Model list probe closed')); };
  signal.addEventListener('abort', closePeer, { once: true });
  child.stdout.on('data', reader.push);
  child.stdout.once('end', reader.end);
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
    do {
      const page = codexPage.parse(await peer.request('model/list', cursor ? { cursor } : {}, { timeoutMs: 0 }));
      signal.throwIfAborted();
      for (const entry of page.data) {
        const parsed = codexModel.safeParse(entry);
        if (!parsed.success) continue;
        const { id, displayName, supportedReasoningEfforts, isDefault } = parsed.data;
        const option: ModelOption = { value: id, label: displayName || id };
        if (supportedReasoningEfforts) option.efforts = supportedReasoningEfforts.map(effort => effort.reasoningEffort);
        if (isDefault !== undefined) option.isDefault = isDefault;
        models.push(option);
      }
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) return [];
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return models;
  } finally {
    signal.removeEventListener('abort', closePeer);
    child.stdout.off('data', reader.push);
    child.stdout.off('end', reader.end);
    closePeer();
  }
}

function listClaude(child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<ModelOption[] | null> {
  const requestId = 'model-list-init';
  return new Promise(resolve => {
    signal.throwIfAborted();
    const reader = createLineReader(line => {
      let parsed;
      try { parsed = parseClaudeLine(line); } catch { return; }
      if (!parsed.known || parsed.msg.type !== 'control_response') return;
      const response = parsed.msg.response;
      if (response.request_id !== requestId) return;
      finish(response.subtype === 'success' ? parseClaudeModels(response.response) : null);
    });
    const onAbort = () => finish(null);
    function finish(models: ModelOption[] | null) {
      signal.removeEventListener('abort', onAbort);
      child.stdout.off('data', reader.push);
      child.stdout.off('end', reader.end);
      resolve(models);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', reader.push);
    child.stdout.once('end', reader.end);
    child.stdin.write(encodeControlRequest(requestId, { subtype: 'initialize' }), error => {
      if (error) finish(null);
    });
  });
}

export async function probeModels(
  provider: Provider, binary: string | { command: string; prefixArgs: string[] }, signal: AbortSignal,
): Promise<ModelOption[] | null> {
  if (provider === 'agy' || signal.aborted) return null;
  const command = typeof binary === 'string' ? { command: binary, prefixArgs: [] } : binary;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = provider === 'claude' ? spawnClaude(command, tmpdir()) : spawnCodex(command, tmpdir());
  } catch { return null; }

  const stop = new AbortController();
  const cancel = () => stop.abort();
  const active = AbortSignal.any([signal, stop.signal]);
  const timer = setTimeout(cancel, PROBE_TIMEOUT_MS);
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  child.once('close', cancel);
  child.on('error', cancel);
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', cancel);
  child.stderr.resume();

  let models: ModelOption[] | null = null;
  try {
    const result = await (provider === 'claude' ? listClaude(child, active) : listCodex(child, active));
    if (!active.aborted) models = result;
  } catch {
    // A failed handshake or closed transport allows the catalog to fall back.
  } finally {
    clearTimeout(timer);
    if (models) child.stdin.end();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => killProcessTree(child, () => resolve()));
      await Promise.race([exited, delay(EXIT_GRACE_MS, undefined, { ref: false })]);
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
  return signal.aborted ? null : models;
}
