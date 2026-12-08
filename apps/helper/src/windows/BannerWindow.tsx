// apps/helper/src/windows/BannerWindow.tsx
//
// The session banner window: a small always-on-top pill naming the technician
// while a remote session runs. The Rust side (src-tauri/src/ipc/desktop.rs
// `show_banner_window`) creates this window and emits `banner-show` in the
// same call, before this page has mounted and started listening, so the page
// pulls the label on mount (`get_banner_state`) and listens for later
// updates. Hiding closes the window and clears the pulled state (#13047).
import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { SessionBanner } from './SessionBanner';

export type BannerPayload = { label: string; startedAt: number };

export interface BannerWindowApi {
  /** The banner currently up (pulled on mount; the event may have fired before we listened). */
  getBanner(): Promise<BannerPayload | null>;
  /** Subscribe to banners pushed after mount. */
  listen(cb: (payload: BannerPayload) => void): Promise<() => void>;
}

export const tauriBannerApi: BannerWindowApi = {
  getBanner: () => invoke<BannerPayload | null>('get_banner_state'),
  listen: (cb) => listen<BannerPayload>('banner-show', (e) => cb(e.payload)),
};

/** Class on <html> that makes the banner window's page transparent (styles.css). */
export const BANNER_WINDOW_CLASS = 'banner-window';

/**
 * Mark this document as the banner window. The class goes on <html> because
 * the transparent background must reach html and body; a class on the mount
 * node could never select body, its parent.
 */
export function markBannerWindow(doc: Document = document) {
  doc.documentElement.classList.add(BANNER_WINDOW_CLASS);
}

export function BannerWindow({ api = tauriBannerApi }: { api?: BannerWindowApi }) {
  const [data, setData] = useState<BannerPayload | null>(null);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    api.listen((payload) => setData(payload)).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    }).catch((err) => console.warn('[banner] failed to listen for banner updates', err));
    api.getBanner().then((current) => {
      // An event that already arrived is newer than this pull; keep it.
      if (!cancelled && current) setData((prev) => prev ?? current);
    }).catch((err) => console.warn('[banner] failed to read the session banner', err));
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [api]);

  if (!data) return null;
  return <SessionBanner label={data.label} startedAt={data.startedAt} />;
}
