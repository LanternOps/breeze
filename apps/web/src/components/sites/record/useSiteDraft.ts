import { useCallback, useEffect, useRef, useState } from 'react';
import type { SiteRecordSite } from './SiteDevicesTab';

/** The Details form's flat fields; the API's nested address/contact shape is mapped at save time. */
export type SiteDraft = {
  name: string;
  timezone: string;
  line1: string;
  line2: string;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
};

export function draftFromSite(s: SiteRecordSite): SiteDraft {
  return {
    name: s.name ?? '',
    // `||` not `??`: an empty-string timezone must land on UTC too, or the
    // picker renders a blank control with no value to save.
    timezone: s.timezone || 'UTC',
    line1: s.address?.line1 ?? '',
    line2: s.address?.line2 ?? '',
    city: s.address?.city ?? '',
    state: s.address?.state ?? '',
    postalCode: s.address?.postalCode ?? '',
    country: s.address?.country ?? '',
    contactName: s.contact?.name ?? '',
    contactEmail: s.contact?.email ?? '',
    contactPhone: s.contact?.phone ?? '',
  };
}

export interface SiteDraftState {
  draft: SiteDraft;
  hasUnsavedChanges: boolean;
  lastSavedAt: string | null;
  setField: <K extends keyof SiteDraft>(key: K, value: SiteDraft[K]) => void;
  /** After a successful save: the PATCH answer becomes the draft and the status flips to saved. */
  markSaved: (saved: SiteRecordSite, savedAt: string) => void;
}

/**
 * The Details draft and its save status, owned by the record page so they
 * outlive the tab (ui-coherence rule 14: leave and return without losing a
 * draft). Like the old page, the draft is re-seeded only when a different site
 * loads and after a save, never by a later render.
 */
export function useSiteDraft(site: SiteRecordSite | null): SiteDraftState {
  const [draft, setDraft] = useState<SiteDraft>(() => draftFromSite(site ?? ({ name: '', timezone: 'UTC' } as SiteRecordSite)));
  // What is saved; a field put back to it is no unsaved change.
  const [saved, setSaved] = useState(draft);
  const hasUnsavedChanges = (Object.keys(draft) as (keyof SiteDraft)[]).some((key) => draft[key] !== saved[key]);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);

  // Re-seed per loaded site id only; a save re-seeds through markSaved. The
  // latest site is read through a ref so the effect depends on the id alone.
  const siteRef = useRef(site);
  siteRef.current = site;
  const siteId = site?.id;
  useEffect(() => {
    const current = siteRef.current;
    if (!current) return;
    const loaded = draftFromSite(current);
    setDraft(loaded);
    setSaved(loaded);
    setLastSavedAt(null);
  }, [siteId]);

  const setField = useCallback<SiteDraftState['setField']>((key, value) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  }, []);

  const markSaved = useCallback((site: SiteRecordSite, savedAt: string) => {
    const next = draftFromSite(site);
    setDraft(next);
    setSaved(next);
    setLastSavedAt(savedAt);
  }, []);

  return { draft, hasUnsavedChanges, lastSavedAt, setField, markSaved };
}
