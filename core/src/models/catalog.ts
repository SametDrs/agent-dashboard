import { z } from 'zod';
import type { ModelOption, ModelSource, Provider } from '../../../shared/types';
import type { AppDb } from '../db';
import { effortSchema, modelSchema, noNul, providerSchema } from '../roles/schema';
import { isMissingBinaryError, type ProbeCommand } from './probe';

const CACHE_KEY = 'models.cache';
const LIVE_TTL_MS = 10 * 60 * 1000;
const MAX_MODELS = 200;
const MAX_EFFORTS = 16;
const modelLabel = z.string().min(1).max(256).refine(noNul).catch('');
const modelOption = z.object({
  value: modelSchema, label: modelLabel, efforts: z.array(z.unknown()).optional().catch(undefined),
  isDefault: z.boolean().optional().catch(undefined),
});
const cacheEntry = z.object({ models: z.array(z.unknown()), at: z.number().nonnegative() });

interface CacheEntry { models: ModelOption[]; at: number }
interface ModelListing { models: ModelOption[]; source: ModelSource; at: number | null; binaryMissing?: true }
type ProbeResult = CacheEntry | 'binary-missing' | null;

export interface ModelCatalog {
  list(provider: Provider, refresh: boolean): Promise<ModelListing>;
  remember(provider: Provider, models: ModelOption[]): void;
  closeAll(): Promise<void>;
}

function validModels(models: unknown[]): ModelOption[] {
  const valid: ModelOption[] = [];
  for (const model of models) {
    const result = modelOption.safeParse(model);
    if (!result.success) continue;
    const { value, label, efforts, isDefault } = result.data;
    const option: ModelOption = { value, label: label || value };
    if (efforts) {
      option.efforts = [];
      for (const effort of efforts) {
        const parsed = effortSchema.safeParse(effort);
        if (!parsed.success) continue;
        option.efforts.push(parsed.data);
        if (option.efforts.length === MAX_EFFORTS) break;
      }
    }
    if (isDefault !== undefined) option.isDefault = isDefault;
    valid.push(option);
    if (valid.length === MAX_MODELS) break;
  }
  return valid;
}

function readCache(db: AppDb): Partial<Record<Provider, CacheEntry>> {
  const raw = db.getSetting(CACHE_KEY);
  if (raw === undefined) return {};
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { return {}; }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return {};
  const entries = decoded as Partial<Record<Provider, unknown>>;
  const cache: Partial<Record<Provider, CacheEntry>> = {};
  for (const provider of providerSchema.options) {
    const parsed = cacheEntry.safeParse(entries[provider]);
    if (!parsed.success) continue;
    const models = validModels(parsed.data.models);
    if (models.length) cache[provider] = { models, at: parsed.data.at };
  }
  return cache;
}

export function createModelCatalog({ db, probe, now, resolveCommand }: {
  db: AppDb;
  probe: (provider: Provider, signal: AbortSignal, command?: ProbeCommand) => Promise<ModelOption[] | null>;
  resolveCommand?(provider: Provider): ProbeCommand | null;
  now(): number;
}): ModelCatalog {
  const shutdown = new AbortController();
  const live = new Map<Provider, { binary: string | undefined; entry: CacheEntry }>();
  const inFlight = new Map<Provider, { binary: string | undefined; pending: Promise<ProbeResult> }>();

  function persist(provider: Provider, entry: CacheEntry, preserveMetadata = false) {
    try {
      const cache = readCache(db);
      if (preserveMetadata) {
        const previous = new Map(cache[provider]?.models.map(model => [model.value, model]));
        entry = { ...entry, models: entry.models.map(model => ({ ...previous.get(model.value), ...model })) };
      }
      cache[provider] = entry;
      db.setSetting(CACHE_KEY, JSON.stringify(cache));
    } catch (error) {
      console.error('Model catalog cache write failed', error);
    }
  }

  function startProbe(provider: Provider, command: ProbeCommand | undefined) {
    const binary = command?.command;
    // Register the shared promise before invoking the probe.
    const pending = Promise.resolve().then(async (): Promise<ProbeResult> => {
      if (shutdown.signal.aborted || resolveCommand?.(provider)?.command !== binary) return null;
      let result: ModelOption[] | null;
      try {
        result = await probe(provider, shutdown.signal, command);
      } catch (error) {
        if (!isMissingBinaryError(error)) return null;
        const previous = live.get(provider);
        if (previous?.binary === binary) live.delete(provider);
        return 'binary-missing';
      }
      if (shutdown.signal.aborted || !result || resolveCommand?.(provider)?.command !== binary) return null;
      const models = validModels(result);
      if (!models.length) return null;
      const entry = { models, at: now() };
      live.set(provider, { binary, entry });
      persist(provider, entry);
      return entry;
    }).finally(() => inFlight.delete(provider));
    const active = { binary, pending };
    inFlight.set(provider, active);
    return active;
  }

  return {
    async list(provider, refresh) {
      let binaryMissing: true | undefined;
      for (;;) {
        if (shutdown.signal.aborted) return { models: [], source: 'none', at: null };
        const command = resolveCommand?.(provider);
        if (provider === 'agy' || command === null) break;
        const binary = command?.command;
        const latest = live.get(provider);
        if (!refresh && latest && latest.binary === binary && now() - latest.entry.at < LIVE_TTL_MS) {
          return { ...latest.entry, source: 'live' };
        }
        const active = inFlight.get(provider) ?? startProbe(provider, command);
        const probed = await active.pending;
        if (shutdown.signal.aborted) return { models: [], source: 'none', at: null };
        // A different binary gets its own probe after the previous child is cleaned up.
        if (active.binary !== binary || resolveCommand?.(provider)?.command !== binary) continue;
        if (probed && probed !== 'binary-missing') return { ...probed, source: 'live' };
        if (probed === 'binary-missing') binaryMissing = true;
        break;
      }
      let cached: CacheEntry | undefined;
      try { cached = readCache(db)[provider]; } catch (error) { console.error('Model catalog cache read failed', error); }
      const status = binaryMissing ? { binaryMissing } : {};
      if (cached) return { ...cached, ...status, source: 'cache' };
      if (provider === 'claude') return { ...status, source: 'static', at: null, models: [
        { value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }, { value: 'haiku', label: 'Haiku' },
      ] };
      return { ...status, models: [], source: 'none', at: null };
    },
    remember(provider, models) {
      if (shutdown.signal.aborted) return;
      const valid = validModels(models);
      if (valid.length) persist(provider, { models: valid, at: now() }, true);
    },
    async closeAll() {
      shutdown.abort();
      await Promise.allSettled([...inFlight.values()].map(active => active.pending));
    },
  };
}
