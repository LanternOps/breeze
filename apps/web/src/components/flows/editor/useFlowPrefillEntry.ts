/**
 * The run dialog's choice that the address names (`/flows/new#from=@<key>`, #15671).
 *
 * The page is rendered on the server without the hash, so the key is read after
 * mount. The entry is read only once the signed-in person is known, because it
 * belongs to one person. The editor is mounted when everything is there (owner,
 * target, last edit, time zone), so that each of its initial states is set once.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { canonicalizeTimezone } from '@breeze/shared';
import { useJwtClaims } from '@/lib/authScope';
import { browserTimezone, getPartnerTimezone } from '@/lib/defaultTimezone';
import { flowPrefillKeyOf, readFlowPrefill, updateFlowPrefill, type FlowPrefill, type FlowPrefillDraft } from '@/lib/flowPrefill';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { replaceUrl } from '@/lib/replaceUrl';
import { confirmLeave } from '@/lib/unsavedWork';
import { fetchWithAuth, useAuthStore } from '../../../stores/auth';

/** The form waits for each of these reads, so it does not wait long. */
const ZONE_READ_TIMEOUT_MS = 8000;

export interface OpenedFlowPrefill {
  key: string;
  userId: string;
  prefill: FlowPrefill;
  /** What the person had changed before a reload. */
  draft: FlowPrefillDraft | null;
  timezone: string;
}

export type FlowPrefillView =
  | { status: 'none' }
  | { status: 'reading' }
  /** No entry of this person has the key. */
  | { status: 'gone'; key: string }
  /** The flow made from the entry has the address now, and another person has signed in. */
  | { status: 'stored'; flowId: string; userId: string }
  | { status: 'open'; entry: OpenedFlowPrefill };

/** `saving`: the create is on its way. `stored`: there is a flow, and the page is about that one. */
export type NewFlowPhase = 'open' | 'saving' | 'stored';

/** The zone of a new schedule when no site says one (#15049): the partner's, else the browser's. */
async function defaultTimezone(): Promise<string> {
  const late = new Promise<null>((resolve) => { setTimeout(() => resolve(null), ZONE_READ_TIMEOUT_MS); });
  return (await Promise.race([getPartnerTimezone(), late])) ?? browserTimezone();
}

async function siteTimezone(siteId: string, orgId: string | undefined): Promise<string | null> {
  try {
    const res = await fetchWithAuth(`/orgs/sites/${encodeURIComponent(siteId)}`, {
      orgIdOverride: orgId,
      signal: AbortSignal.timeout(ZONE_READ_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`the site answered ${res.status}`);
    return canonicalizeTimezone(((await res.json()) as { timezone?: unknown } | null)?.timezone);
  } catch (err) {
    console.warn('[flowPrefill] could not read the time zone of the site; the default one is filled in', err);
    return null;
  }
}

// `useLayoutEffect` warns on the server.
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * What the editor of a new flow opens with. The editor tells its phase: once the
 * flow is stored, neither the address nor the entry decides what the page shows,
 * and while it is being stored nothing opens the entry a second time. It gives
 * the id of the flow once that has the address. In every phase the page shows
 * only what belongs to the signed-in person.
 */
export function useFlowPrefillEntry(isNew: boolean): {
  view: FlowPrefillView;
  onPhase: (phase: NewFlowPhase, addressOf?: string) => void;
} {
  const userId = useAuthStore((s) => s.user?.id) ?? '';
  const signedIn = useJwtClaims().status === 'resolved';
  const [key, setKey] = useState<string | null>(null);
  const [opened, setOpened] = useState<{ key: string; userId: string; entry: OpenedFlowPrefill | null } | null>(null);
  const phase = useRef<NewFlowPhase>('open');
  /** The flow in the address. It stays there, whoever signs in. */
  const addressOf = useRef<string | null>(null);
  const onPhase = useCallback((next: NewFlowPhase, flowId?: string) => {
    phase.current = next;
    if (flowId !== undefined) addressOf.current = flowId;
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!isNew) return;
    let hash = window.location.hash;
    let shown = flowPrefillKeyOf(hash);
    setKey(shown);
    // The page shows what its address names, and nothing of another entry.
    const onHashChange = () => {
      if (phase.current === 'stored' || addressOf.current !== null) return;
      const next = flowPrefillKeyOf(window.location.hash);
      if (next !== shown) {
        if (phase.current === 'saving' || !confirmLeave()) {
          replaceUrl(window.location.pathname + window.location.search + hash);
          window.dispatchEvent(new HashChangeEvent('hashchange')); // the tab follows the address
          return;
        }
        shown = next;
        setKey(next);
        setOpened(null); // a key that comes back is read again: the entry holds the changes, and its age
      }
      hash = window.location.hash;
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [isNew]);

  // What was read for one person is not kept for when they come back.
  if (opened !== null && opened.userId !== userId) setOpened(null);
  const settled = opened !== null && opened.key === key && opened.userId === userId;
  useEffect(() => {
    if (key === null || !userId || !signedIn || settled || addressOf.current !== null) return;
    const stored = readFlowPrefill(key, userId);
    if (!stored) {
      setOpened({ key, userId, entry: null });
      return;
    }
    const { prefill, draft } = stored;
    const open = (timezone: string) => setOpened({ key, userId, entry: { key, userId, prefill, draft, timezone } });
    if (stored.timezone !== null || draft) {
      open(stored.timezone ?? browserTimezone()); // a draft holds its own
      return;
    }
    let current = true;
    const orgId = prefill.owner.scope === 'organization' ? prefill.owner.orgId : undefined;
    void (prefill.siteId ? siteTimezone(prefill.siteId, orgId) : Promise.resolve(null)).then(async (found) => {
      const timezone = found ?? await defaultTimezone();
      if (!current) return;
      // A reload shows the same one; a site that could not be read is asked again.
      if (found !== null || !prefill.siteId) updateFlowPrefill(key, userId, { timezone });
      open(timezone);
    });
    return () => { current = false; };
  }, [key, userId, signedIn, settled]);

  // The flow has its own organization, whatever the header shows.
  useEffect(() => {
    if (key === null) return;
    return keepHashAcrossOrgSwitch(() => (phase.current === 'open' && addressOf.current === null ? window.location.hash : null));
  }, [key]);

  let view: FlowPrefillView;
  if (key === null) view = { status: 'none' };
  else if (!opened || !settled) {
    view = addressOf.current !== null && userId ? { status: 'stored', flowId: addressOf.current, userId } : { status: 'reading' };
  } else view = opened.entry ? { status: 'open', entry: opened.entry } : { status: 'gone', key };
  return { view, onPhase };
}
