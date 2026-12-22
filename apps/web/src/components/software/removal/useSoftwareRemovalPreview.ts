/**
 * The removal preview of one Software Inventory title (feature #14640 W5):
 * `POST /software-inventory/remove/preview`, which says per organization which
 * devices a removal would reach and which it skips and why.
 *
 * The request is pinned to the organization the user saw when the dialog
 * opened (`orgIdOverride`; null = all organizations, no organization added),
 * so switching organizations while the dialog is open never swaps the set.
 * Under a site (`siteId`, #14786) it covers only that site's devices; with
 * `deviceIds` (#14757) it answers for exactly the ticked devices.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SoftwareRemovalPreview } from '@breeze/shared';
import { extractApiError } from '@/lib/apiError';
import { fetchWithAuth } from '../../../stores/auth';

export interface SoftwareRemovalPreviewRequest {
  open: boolean;
  name: string;
  vendor: string | null;
  /** The organization the user saw; null = all organizations. */
  orgId: string | null;
  /** The site in view (the inventory's site scope chip); absent or null = no site. */
  siteId?: string | null;
  /** The ticked devices; absent or null = every device in scope that has the title. */
  deviceIds?: readonly string[] | null;
}

// Every settled state names the request it answers, so the first render after
// the title or organization changes reads as loading, never the old answer.
export type SoftwareRemovalPreviewState =
  | { status: 'loading' }
  | { status: 'error'; key: string; reason: string | null }
  | { status: 'ready'; key: string; preview: SoftwareRemovalPreview };

function isPreview(value: unknown): value is SoftwareRemovalPreview {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Array.isArray(v.orgs) && typeof v.totalDevices === 'number' && typeof v.capped === 'boolean'
    && v.orgs.every((o) => !!o && typeof o === 'object' && Array.isArray((o as Record<string, unknown>).deviceIds));
}

const requestKey = (r: SoftwareRemovalPreviewRequest) =>
  JSON.stringify([r.orgId, r.name, r.vendor, r.siteId ?? null, r.deviceIds ?? null]);

export function useSoftwareRemovalPreview(request: SoftwareRemovalPreviewRequest): {
  state: SoftwareRemovalPreviewState;
  retry: () => void;
} {
  const { open, name, vendor, orgId } = request;
  const siteId = request.siteId ?? null;
  const key = requestKey(request);
  // The ids are in the key, so the read follows them; an equal selection in a new array never reads again.
  const deviceIdsRef = useRef<readonly string[] | null>(null);
  deviceIdsRef.current = request.deviceIds ?? null;
  const [state, setState] = useState<SoftwareRemovalPreviewState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open || !name) return;
    let cancelled = false;
    const deviceIds = deviceIdsRef.current;
    setState({ status: 'loading' });
    (async () => {
      try {
        const res = await fetchWithAuth('/software-inventory/remove/preview', {
          method: 'POST',
          orgIdOverride: orgId,
          body: JSON.stringify({
            name,
            ...(vendor ? { vendor } : {}),
            ...(orgId ? { orgId } : {}),
            ...(siteId ? { siteId } : {}),
            ...(deviceIds ? { deviceIds } : {}),
          }),
        });
        const data: unknown = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !isPreview(data)) {
          console.error('[SoftwareRemovalDialog] the removal preview failed', res.status, data);
          setState({ status: 'error', key, reason: res.ok ? null : extractApiError(data, '') || null });
          return;
        }
        setState({ status: 'ready', key, preview: data });
      } catch (err) {
        if (cancelled) return;
        console.error('[SoftwareRemovalDialog] the removal preview failed', err);
        setState({ status: 'error', key, reason: null });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, name, vendor, orgId, siteId, key, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const current: SoftwareRemovalPreviewState = state.status !== 'loading' && state.key !== key ? { status: 'loading' } : state;
  return { state: current, retry };
}
