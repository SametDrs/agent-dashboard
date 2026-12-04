import { z } from 'zod';
import type { ModelOption, ModelSource, Provider } from '../../../shared/types';
import type { AppDb } from '../db';
import { modelSchema, providerSchema } from '../roles/schema';

const CACHE_KEY = 'models.cache';
const LIVE_TTL_MS = 10 * 60 * 1000;
const MAX_MODELS = 200;
const modelOption = z.object({
  value: modelSchema, label: z.string(), efforts: z.array(z.string()).optional(), isDefault: z.boolean().optional(),
});
const cacheEntry = z.object({ models: z.array(z.unknown()), at: z.number().nonnegative() });

interface CacheEntry { models: ModelOption[]; at: number }
interface ModelListing { models: ModelOption[]; source: ModelSource; at: number | null }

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
    valid.push(result.data);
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

export function createModelCatalog({ db, probe, now }: {
  db: AppDb;
  probe: (provider: Provider, signal: AbortSignal) => Promise<ModelOption[] | null>;
  now(): number;
}): ModelCatalog {
  const shutdown = new AbortController();
  const live = new Map<Provider, CacheEntry>();
  const inFlight = new Map<Provider, Promise<CacheEntry | null>>();

  function persist(provider: Provider, entry: CacheEntry) {
    const cache = readCache(db);
    cache[provider] = entry;
    db.setSetting(CACHE_KEY, JSON.stringify(cache));
  }

  function startProbe(provider: Provider): Promise<CacheEntry | null> {
    // Register the shared promise before invoking the probe.
    const pending = Promise.resolve().then(async () => {
      if (shutdown.signal.aborted) return null;
      let result: ModelOption[] | null;
      try { result = await probe(provider, shutdown.signal); } catch { return null; }
      if (shutdown.signal.aborted || !result) return null;
      const models = validModels(result);
      if (!models.length) return null;
      const entry = { models, at: now() };
      persist(provider, entry);
      live.set(provider, entry);
      return entry;
    }).finally(() => inFlight.delete(provider));
    inFlight.set(provider, pending);
    return pending;
  }

  return {
    async list(provider, refresh) {
      if (shutdown.signal.aborted) return { models: [], source: 'none', at: null };
      const entry = live.get(provider);
      if (!refresh && entry && now() - entry.at < LIVE_TTL_MS) return { ...entry, source: 'live' };
      if (provider !== 'agy') {
        const probed = await (inFlight.get(provider) ?? startProbe(provider));
        if (shutdown.signal.aborted) return { models: [], source: 'none', at: null };
        if (probed) return { ...probed, source: 'live' };
      }
      const cached = readCache(db)[provider];
      if (cached) return { ...cached, source: 'cache' };
      if (provider === 'claude') return { source: 'static', at: null, models: [
        { value: 'opus', label: 'Opus' }, { value: 'sonnet', label: 'Sonnet' }, { value: 'haiku', label: 'Haiku' },
      ] };
      return { models: [], source: 'none', at: null };
    },
    remember(provider, models) {
      if (shutdown.signal.aborted) return;
      const valid = validModels(models);
      if (valid.length) persist(provider, { models: valid, at: now() });
    },
    async closeAll() {
      shutdown.abort();
      await Promise.allSettled(inFlight.values());
    },
  };
}
