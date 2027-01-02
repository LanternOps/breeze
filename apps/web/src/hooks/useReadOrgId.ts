import { useOrgStore } from '../stores/orgStore';

/**
 * The organization in view, for READS only: the key, the address or the effect of a request. It is the stored
 * one on the first render already. `useOrgStore((s) => s.currentOrgId)` gives none there while React brings a
 * page alive that the server drew, and the stored one right after, so a read that depends on it goes out twice.
 *
 * Never draw by it: the server drew the page without an organization, and a text that differs makes React draw
 * that part again. What is shown takes the organization from the store or from `useOrgScope`.
 *
 * As in the store, null is no organization: all of them, or none chosen yet. `useOrgScope` tells these apart.
 */
export function useReadOrgId(): string | null {
  // zustand hands the selector the state from before the storage was read on that render, so it is not used.
  // A stand-in store of a test may have no getState: then what it hands the selector counts.
  return useOrgStore((state) => (useOrgStore.getState?.() ?? state).currentOrgId);
}
