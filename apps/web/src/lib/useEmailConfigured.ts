import { useEffect, useState } from 'react';
import { getPartnerMe } from './api/sharedRead';

/**
 * Whether the server has an email transport (#9256), from the partner bootstrap
 * payload (`GET /partner/me`). `undefined` = unknown (not loaded yet, or the
 * lookup failed) — callers keep their default copy then, and only an explicit
 * `false` switches to the "not emailed" wording.
 */
let cached: boolean | undefined;

async function load(): Promise<boolean | undefined> {
  if (cached !== undefined) return cached;
  try {
    const { ok, status, data } = await getPartnerMe();
    if (!ok) {
      console.warn('[useEmailConfigured] /partner/me failed', status);
      return undefined;
    }
    const value = (data as { emailConfigured?: unknown } | null)?.emailConfigured;
    if (typeof value === 'boolean') cached = value;
    return cached;
  } catch (err) {
    console.warn('[useEmailConfigured] could not read email capability', err);
    return undefined;
  }
}

export function useEmailConfigured(): boolean | undefined {
  const [value, setValue] = useState<boolean | undefined>(cached);
  useEffect(() => {
    if (cached !== undefined) { setValue(cached); return; }
    let cancelled = false;
    void load().then((v) => { if (!cancelled) setValue(v); });
    return () => { cancelled = true; };
  }, []);
  return value;
}

/** Test helper: clears the module cache. */
export function resetEmailConfiguredCache(): void {
  cached = undefined;
}
