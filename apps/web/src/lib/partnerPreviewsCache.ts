// The signed-in identity that the features store's partner previews belong to
// (#13604). Lives in its own module, free of store imports, as `entitlementsCache.ts`
// does, so `stores/auth.ts` can reset it on every identity change without an import
// cycle (`stores/featuresStore.ts` imports `fetchWithAuth` from the auth store).
//
// Every reset and every sign-out also clears the preview hint cookie here, not only
// in the features store: the cookie lives 30 days, and some sign-in pages (accept
// invite, verify email, SSO connect) never load the features store.
//
// `generation` binds every GET /config/preview-features read to the identity it
// started under. A reset bumps it, so a read started for partner A that answers
// after partner B signed in on the same document is dropped, never shown to B.
//
// `signedIn` mirrors the auth store's `isAuthenticated`. The features store and
// `useFeatureAvailable` read it here rather than from the auth store, so they
// never request the route while signed out and never import the auth store.

import { clearPreviewHintCookie } from './previewHintCookie';

export const partnerPreviewsCache:{ generation: number; signedIn: boolean } = {
  generation: 0,
  signedIn: false,
};

const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => {
    try {
      listener();
    } catch (err) {
      // A throwing subscriber must not abort the sign-out path or skip the rest.
      console.error('[partner previews] cache listener threw', err);
    }
  });
}

/** Called synchronously on every reset and on every sign-in or sign-out. Returns an unsubscribe function. */
export function subscribePartnerPreviewsCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Forget the current identity's previews and invalidate every read in flight. */
export function resetPartnerPreviewsCache(): void {
  partnerPreviewsCache.generation += 1;
  clearPreviewHintCookie();
  notify();
}

/**
 * Record whether a user is signed in. Signing out also starts a new generation,
 * so nothing read for the previous session can land afterwards. No-op when unchanged.
 */
export function setPartnerPreviewsSignedIn(signedIn: boolean): void {
  if (partnerPreviewsCache.signedIn === signedIn) return;
  partnerPreviewsCache.signedIn = signedIn;
  if (!signedIn) {
    partnerPreviewsCache.generation += 1;
    clearPreviewHintCookie();
  }
  notify();
}
