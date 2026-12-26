import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { hasPermission } from '@/lib/permissions';
import { replaceUrl, seedRouterHistoryState } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import type { Permission } from '@/stores/auth';
import type { RecordTab } from './types';
import { useRecordHistory } from './useRecordHistory';

/** The tabs the viewer has, in their own order. While permissions load, only those that need no grant. */
export function permittedTabs<Tab extends Pick<RecordTab<never>, 'permission'>>(
  tabs: readonly Tab[],
  permissions: Permission[] | undefined,
): Tab[] {
  return tabs.filter(
    ({ permission }) =>
      !permission || permission.length === 0 || permission.some((g) => hasPermission(permissions, g.resource, g.action)),
  );
}

const bare = (hash: string): string => hash.replace(/^#/, '');

/**
 * The tab a hash names, right or wrong: what stands before the first "/" or "&".
 * Null when that is a key. Behind the "/" a selection may hold a "=" (`#scripts/view=all`).
 */
function namedTab(hash: string): string | null {
  const name = /^[^/&]*/.exec(bare(hash))![0];
  if (name.includes('=') || /^(&|$)/.test(bare(hash))) return null;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** The tab of `ids` a hash selects. A list's `&key=value` and a nested `/selection` stay with their tab. */
export function recordTabInHash<Id extends string>(hash: string, ids: readonly Id[]): Id | undefined {
  const name = namedTab(hash);
  return ids.find((id) => id === name);
}

/**
 * `hash` on another tab: the leading segment changes, with the selection inside
 * it, and `ownKeys` of the tab it leaves go. Every other key stays: a hosted
 * list's prefixed ones, and those this page does not know.
 */
export function withRecordTab(hash: string, tab: string, ownKeys: readonly string[] = []): string {
  const parts = bare(hash).split('&').filter(Boolean);
  const keys = (namedTab(hash) === null ? parts : parts.slice(1)).filter((part) => !ownKeys.includes(part.split('=')[0]!));
  return `#${[tab, ...keys].join('&')}`;
}

interface Resolved {
  tab: string | undefined;
  /** False when the hash names a tab that is not there: it is then rewritten. */
  valid: boolean;
}

function resolve(
  hash: string,
  visibleIds: readonly string[],
  allIds: readonly string[],
  resolveTab?: (hash: string) => string | undefined,
): Resolved {
  const named = recordTabInHash(hash, visibleIds);
  if (named) return { tab: named, valid: true };
  const fallback = visibleIds[0];
  if (namedTab(hash) === null) return { tab: fallback, valid: true };
  // A tab the viewer has no grant for is nobody's to claim.
  if (!recordTabInHash(hash, allIds)) {
    const claimed = resolveTab?.(bare(hash));
    if (claimed && visibleIds.includes(claimed)) return { tab: claimed, valid: true };
    // Claimed for a tab that is still to come (an extension's): the hash waits for it.
    if (claimed && !allIds.includes(claimed)) return { tab: fallback, valid: true };
  }
  return { tab: fallback, valid: false };
}

export interface RecordTabHashOptions {
  /** False while there is no record, or when the page owns the selected tab. */
  enabled: boolean;
  /** The viewer's permissions are known, so a tab that is absent now stays absent. */
  settled: boolean;
  /** The tabs the viewer has, in order; the first is the fallback. */
  visibleIds: readonly string[];
  /** Every tab of the record, the ones without a grant included. */
  allIds: readonly string[];
  resolveTab?: (hash: string) => string | undefined;
  ownKeys?: OwnKeys;
}

/** The keys (`RecordTab.hashKeys`) that go with the tab a hash has open when `next` opens. */
export type OwnKeys = (hash: string, next: string) => readonly string[];

export interface RecordHash {
  /** The hash as it was last read, without `#`. */
  hash: string;
  setHash(hash: string): void;
  /**
   * The change to another tab: a history entry. With `clearSelection` the tab that
   * is open already loses its selection and what `ownKeys` names.
   */
  openTab(id: string, ownKeys?: OwnKeys, options?: { clearSelection?: boolean }): void;
  /** The last hash that lost its tab, and what it became. */
  rewritten: MutableRefObject<{ from: string; to: string } | null>;
}

export function useRecordHash(): RecordHash {
  const [hash, setHash] = useHashState<string>('', (raw) => raw);
  useRecordHistory();
  const rewritten: RecordHash['rewritten'] = useRef(null);
  const openTab = useCallback(
    (id: string, ownKeys?: OwnKeys, { clearSelection = false }: { clearSelection?: boolean } = {}) => {
      rewritten.current = null; // the viewer chose: nothing to put back
      // The live hash, not the state: a hosted list rewrites its keys in place, without an event.
      const live = window.location.hash;
      const next = !clearSelection && recordTabInHash(live, [id]) ? live : withRecordTab(live, id, ownKeys?.(live, id));
      if (next !== live) {
        window.location.hash = next;
        seedRouterHistoryState();
      }
      setHash(bare(next));
    },
    [setHash],
  );
  return { hash, setHash, openTab, rewritten };
}

/**
 * The selected tab. A tab that is not there becomes the first one, in place, once
 * `settled`. The grants at hand may be those of the last session: when newer ones
 * bring the tab after all, the hash that was opened is put back.
 */
export function useActiveRecordTab(
  { hash, setHash, rewritten }: RecordHash,
  { enabled, settled, visibleIds, allIds, resolveTab, ownKeys }: RecordTabHashOptions,
): string | undefined {
  const { tab, valid } = resolve(hash, visibleIds, allIds, resolveTab);
  const ownKeysRef = useRef(ownKeys);
  ownKeysRef.current = ownKeys;
  const rewrite = enabled && settled && !valid && tab !== undefined;
  const lost = rewritten.current;
  const restore =
    enabled && lost !== null && lost.to === hash && resolve(lost.from, visibleIds, allIds, resolveTab).valid ? lost.from : null;
  useEffect(() => {
    if (restore === null || bare(window.location.hash) !== hash) return;
    rewritten.current = null;
    replaceUrl(`${window.location.pathname}${window.location.search}#${restore}`);
    setHash(restore);
  }, [restore, hash, setHash, rewritten]);
  useEffect(() => {
    if (!rewrite) return;
    const live = window.location.hash;
    // The hash moved on since this render: its own event brings it here.
    if (bare(live) !== hash) return;
    const next = withRecordTab(live, tab, ownKeysRef.current?.(live, tab));
    replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
    rewritten.current = { from: hash, to: bare(next) };
    setHash(bare(next));
  }, [rewrite, tab, hash, setHash, rewritten]);
  return tab;
}
