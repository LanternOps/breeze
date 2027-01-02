/**
 * Tenant-variable vocabulary for the `{{var.<key>}}` pickers (#3409 PR2).
 *
 * Turns the `GET /tenant-variables` payload into the flat entry list both
 * pickers render, and derives the warn-only "this key doesn't exist" notice.
 *
 * The token grammar itself lives in `@breeze/shared` (`variableTokens.ts`) and
 * is NEVER re-implemented here — the whole point of that module is that the
 * editor, the save-time check and the dispatch-time resolver agree on exactly
 * which substrings are tokens.
 */

import { findVariableTokens, type TenantVariable } from '@breeze/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { asList } from '@/lib/asList';
import { fetchWithAuth } from '@/stores/auth';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '@/components/shared/states/loadError';

/** One offerable variable. `value` is deliberately absent — pickers insert keys, never values. */
export interface TenantVariableEntry {
  key: string;
  description: string | null;
  isSecret: boolean;
}

/**
 * Flatten the API rows into picker entries, sorted by key.
 *
 * A key can be owned at both scopes (an org-owned row overriding a
 * partner-wide one). Resolution precedence is org-beats-partner, so the org
 * row is the one whose description/secret flag the picker must show — offering
 * both would present one token twice with contradictory hints.
 */
export function toTenantVariableEntries(rows: readonly TenantVariable[]): TenantVariableEntry[] {
  const byKey = new Map<string, TenantVariableEntry>();
  for (const row of rows) {
    if (typeof row?.key !== 'string' || row.key === '') continue;
    const existing = byKey.get(row.key);
    // First writer wins unless this row is the org-owned override.
    if (existing && row.ownerScope !== 'organization') continue;
    byKey.set(row.key, {
      key: row.key,
      description: row.description ?? null,
      isSecret: row.isSecret === true,
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Load the variables visible to the current scope. `fetchWithAuth` injects the
 * active orgId, so the caller must not append one.
 *
 * Degrades to an empty list on any failure: the pickers are an affordance, not
 * a gate, and an empty list also suppresses unknown-key warnings (see
 * `findUnknownVariableKeys`) so a dead fetch can never flag a valid token.
 */
export async function fetchTenantVariableEntries(): Promise<TenantVariableEntry[]> {
  try {
    return await readTenantVariableEntries();
  } catch {
    return [];
  }
}

/** The same read, for a caller that says when it failed. */
async function readTenantVariableEntries(): Promise<TenantVariableEntry[]> {
  const response = await fetchWithAuth('/tenant-variables?limit=200');
  if (!response.ok) throw loadErrorFromStatus(response.status);
  return toTenantVariableEntries(asList<TenantVariable>(await response.json()));
}

type VariablesRead = { entries: TenantVariableEntry[]; error: LoadError | null };
const NOTHING_READ: VariablesRead = { entries: [], error: null };
const MAY_NOT_READ: VariablesRead = { entries: [], error: { kind: 'forbidden', retryable: false } };

/**
 * The variables, and why they are not there when they could not be read.
 * `allowed` is the right `variables:read`, which the route demands: without it
 * nothing is asked and the error is the one of a refusal; undefined while it is
 * not known, which only waits.
 */
export function useTenantVariablesRead(allowed: boolean | undefined): VariablesRead & { loading: boolean; retry: () => Promise<void> } {
  const [read, setRead] = useState(NOTHING_READ);
  // The newest request, and none after the right or the page is gone: an older answer is dropped.
  const current = useRef<object | null>(null);
  const retry = useCallback(async () => {
    const request = {};
    current.current = request;
    let next: VariablesRead;
    try {
      next = { entries: await readTenantVariableEntries(), error: null };
    } catch (err) {
      next = { entries: [], error: loadErrorFromThrown(err) }; // null: the session ended
    }
    if (current.current === request) setRead(next);
  }, []);
  useEffect(() => {
    if (!allowed) return;
    void retry();
    return () => {
      current.current = null;
      setRead(NOTHING_READ);
    };
  }, [allowed, retry]);
  return { ...(allowed === false ? MAY_NOT_READ : read), loading: allowed !== false && read === NOTHING_READ, retry };
}

/**
 * `fetchTenantVariableEntries` as mount-time state; `[]` until it resolves (or
 * if it fails). Pass `enabled: false` to defer the request — e.g. a modal that
 * is mounted closed shouldn't fetch until it opens.
 */
export function useTenantVariables(enabled = true): TenantVariableEntry[] {
  const [entries, setEntries] = useState<TenantVariableEntry[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void fetchTenantVariableEntries().then((loaded) => {
      if (!cancelled) setEntries(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  return entries;
}

/**
 * Keys referenced by `content` that `knownKeys` doesn't contain, de-duplicated.
 *
 * `requireKnownKeys` defaults to false so the caller can pass
 * `knownKeys.size > 0` and accept every token on structure alone until the
 * async list arrives — the same convention `VariableInput` uses for
 * custom-field keys. An empty set must never mean "every token is unknown".
 *
 * Non-tokens (`${{var.x}}`, `{{ var.x }}`, `{{org.name}}`, Jinja, GitHub
 * Actions expressions) are invisible here because `findVariableTokens` never
 * matches them — one grammar, shared with the server.
 */
export function findUnknownVariableKeys(
  content: string,
  knownKeys: ReadonlySet<string>,
  { requireKnownKeys = false }: { requireKnownKeys?: boolean } = {},
): string[] {
  if (!requireKnownKeys) return [];
  return findVariableTokens(content).filter((key) => !knownKeys.has(key));
}
