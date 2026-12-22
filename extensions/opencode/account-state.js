import crypto from 'node:crypto';
import { createImageBlobCache } from '../../src/gateway/image-upload.mjs';
import { createOpenCodeAutoCleanup } from './fetch-cleanup.js';

export const MAX_ACCOUNT_TIER_ENTRIES = 64;
export const ACCOUNT_TIER_TTL_MS = 10 * 60 * 1000;
export const MAX_ACCOUNT_RUNTIMES = 32;

export function hashAccountIdentity(prefix, value) {
  if (typeof value !== 'string' || !value) return null;
  return `${prefix}:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

export function accountKeyFromRefresh(refresh) {
  return hashAccountIdentity('refresh', refresh);
}

export function accountKeyFromAuth(auth) {
  if (!auth || auth.type !== 'oauth') return null;
  if (typeof auth.refresh === 'string' && auth.refresh) {
    return accountKeyFromRefresh(auth.refresh);
  }
  if (typeof auth.access === 'string' && auth.access) {
    return hashAccountIdentity('access', auth.access);
  }
  return null;
}

function touchLru(map, key, value, maxEntries, onEvict = null) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    const oldestVal = map.get(oldestKey);
    map.delete(oldestKey);
    onEvict?.(oldestVal, oldestKey);
  }
  map.set(key, value);
}

export function createAccountStateRegistry({
  env = process.env,
  autoDeleteConversations = undefined,
  openTurn = undefined,
  deleteConversation = undefined,
  now = Date.now,
  tierTtlMs = ACCOUNT_TIER_TTL_MS,
  maxTierEntries = MAX_ACCOUNT_TIER_ENTRIES,
  maxRuntimes = MAX_ACCOUNT_RUNTIMES,
} = {}) {
  const tierCache = new Map();
  // Legacy fallback ONLY for no-context callers (older OpenCode calling provider.models(provider)
  // without passing { auth }). Never read when context supplies an auth property.
  let legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
  const runtimes = new Map();

  function getCachedTier(key) {
    if (!key) return null;
    const entry = tierCache.get(key);
    if (!entry) return null;
    if (now() - entry.updatedAt >= tierTtlMs) {
      tierCache.delete(key);
      return null;
    }
    tierCache.delete(key);
    tierCache.set(key, entry);
    return entry.tier;
  }

  function setAccountTier(key, tier, { updateLegacy = true } = {}) {
    if (!key || typeof tier !== 'string' || !tier || tier === 'unknown') return;
    const updatedAt = now();
    touchLru(tierCache, key, { tier, updatedAt }, maxTierEntries);
    if (updateLegacy) {
      legacyFallbackTier = { key, tier, updatedAt };
    }
  }

  function clearAccountTier(key) {
    if (!key) return;
    tierCache.delete(key);
    if (legacyFallbackTier.key === key) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
    }
  }

  function clearLegacyTierIfMatches(key = null) {
    if (key === null || legacyFallbackTier.key === key) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
    }
  }

  function getLegacyTier() {
    if (!legacyFallbackTier.key || legacyFallbackTier.tier === 'unknown') return 'unknown';
    if (now() - legacyFallbackTier.updatedAt >= tierTtlMs) {
      legacyFallbackTier = { key: null, tier: 'unknown', updatedAt: 0 };
      return 'unknown';
    }
    return legacyFallbackTier.tier;
  }

  function createRuntime(accountKey) {
    let continuationCache = null;
    const cleanup = createOpenCodeAutoCleanup({
      env,
      ...(autoDeleteConversations !== undefined ? { autoDeleteConversations } : {}),
      ...(openTurn ? { openTurn } : {}),
      ...(deleteConversation !== undefined ? { deleteConversation } : {}),
      getContinuationCache: () => continuationCache,
    });
    const blobCache = createImageBlobCache();
    return {
      accountKey,
      accountEpoch: 0,
      autoCleanup: cleanup.autoCleanup,
      blobCache,
      get continuationCache() {
        return continuationCache;
      },
      ensureContinuationCache() {
        if (!continuationCache) {
          continuationCache = cleanup.createContinuationCache();
        }
        return continuationCache;
      },
      clearPrefixCache: cleanup.clearPrefixCache,
      bumpEpoch() {
        const prev = this.accountEpoch;
        this.accountEpoch++;
        continuationCache?.evictByOwner(`oc:${prev}`);
        cleanup.autoCleanup.removeAccount(`oc:${prev}`);
      },
      dispose() {
        continuationCache?.clear();
        cleanup.clearPrefixCache();
      },
    };
  }

  function getOrCreateRuntime(key) {
    if (!key) return createRuntime('ephemeral');
    const existing = runtimes.get(key);
    if (existing) {
      runtimes.delete(key);
      runtimes.set(key, existing);
      return existing;
    }
    const created = createRuntime(key);
    touchLru(runtimes, key, created, maxRuntimes, (evicted) => {
      try { evicted?.dispose?.(); } catch {}
    });
    return created;
  }

  function rekeyRuntime(oldKey, newKey) {
    if (!oldKey || !newKey || oldKey === newKey) return;
    const existing = runtimes.get(oldKey);
    if (!existing) return;
    runtimes.delete(oldKey);
    existing.accountKey = newKey;
    const displaced = runtimes.get(newKey);
    if (displaced && displaced !== existing) {
      try { displaced.dispose(); } catch {}
    }
    touchLru(runtimes, newKey, existing, maxRuntimes, (evicted) => {
      try { evicted?.dispose?.(); } catch {}
    });
  }

  function evictRuntime(key) {
    if (!key) return;
    const existing = runtimes.get(key);
    if (!existing) return;
    runtimes.delete(key);
    try { existing.dispose(); } catch {}
  }

  return {
    getCachedTier,
    setAccountTier,
    clearAccountTier,
    clearLegacyTierIfMatches,
    getLegacyTier,
    getOrCreateRuntime,
    rekeyRuntime,
    evictRuntime,
  };
}
