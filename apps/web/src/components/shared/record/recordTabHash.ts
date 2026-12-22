import { useCallback, useEffect } from 'react';
import { parseHashGrammar } from '@/lib/hashParams';
import { hasPermission } from '@/lib/permissions';
import { replaceUrl, seedRouterHistoryState } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import type { Permission } from '@/stores/auth';
import type { RecordTab } from './types';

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

/** The leading segment that names a tab, right or wrong; null when the hash starts with a key. */
function leadingSegment(hash: string): string | null {
  const first = bare(hash).split('&')[0] ?? '';
  return first === '' || first.includes('=') ? null : first;
}

/** The tab of `ids` a hash selects. A list's `&key=value` and a nested `/selection` stay with their tab. */
export function recordTabInHash<Id extends string>(hash: string, ids: readonly Id[]): Id | undefined {
  return (parseHashGrammar(hash, ids).tab as Id | null) ?? undefined;
}

/** `hash` on another tab: only the leading segment changes, with the selection inside it. Every key stays. */
export function withRecordTab(hash: string, tab: string): string {
  const parts = bare(hash).split('&').filter(Boolean);
  return `#${[tab, ...(leadingSegment(hash) === null ? parts : parts.slice(1))].join('&')}`;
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
  if (leadingSegment(hash) === null) return { tab: fallback, valid: true };
  // A tab the viewer has no grant for is nobody's to claim.
  if (!recordTabInHash(hash, allIds)) {
    const claimed = resolveTab?.(bare(hash));
    if (claimed && visibleIds.includes(claimed)) return { tab: claimed, valid: true };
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
}

/** The hash as it was last read, and the change to another tab: a history entry. */
export function useRecordHash(): { hash: string; setHash(hash: string): void; openTab(id: string): void } {
  const [hash, setHash] = useHashState<string>('', (raw) => raw);
  const openTab = useCallback(
    (id: string) => {
      // The live hash, not the state: a hosted list rewrites its keys in place, without an event.
      const live = window.location.hash;
      const next = recordTabInHash(live, [id]) ? live : withRecordTab(live, id);
      if (next !== live) {
        window.location.hash = next;
        seedRouterHistoryState();
      }
      setHash(bare(next));
    },
    [setHash],
  );
  return { hash, setHash, openTab };
}

/** The selected tab. A tab that is not there becomes the first one, in place, once `settled`. */
export function useActiveRecordTab(
  { hash, setHash }: { hash: string; setHash(hash: string): void },
  { enabled, settled, visibleIds, allIds, resolveTab }: RecordTabHashOptions,
): string | undefined {
  const { tab, valid } = resolve(hash, visibleIds, allIds, resolveTab);
  const rewrite = enabled && settled && !valid && tab !== undefined;
  useEffect(() => {
    if (!rewrite) return;
    const live = window.location.hash;
    // The hash moved on since this render: its own event brings it here.
    if (bare(live) !== hash) return;
    const next = withRecordTab(live, tab);
    replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
    setHash(bare(next));
  }, [rewrite, tab, hash, setHash]);
  return tab;
}
