import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

import { sanitizePromptPartnerName } from '@prompt-catalog/sanitize';
import { chromeString } from './chrome';

/*
 * The MSP identity shown in the prompt header (#10190, W03, spec section 3.6).
 * It comes only from the agent's `prompt_branding_sync` (Rust keeps it in
 * memory: `prompt.rs` `PromptIdentityView`); a prompt payload can never set it.
 *
 * Defence in depth: Rust already length-checks the name, and the server and
 * agent sanitize it, but Assist sanitizes it again with the same shared
 * function. The logo is only ever the base64 bytes the agent sent, drawn from
 * a local Blob object URL; Assist never fetches a remote URL for it.
 */

/**
 * What `get_prompt_identity` returns (Rust `PromptIdentityView`; a Rust test
 * checks these key sets against this file).
 */
export interface PromptIdentityWire {
  /** Rust's change counter: a window keeps the highest one it has seen. */
  version: number;
  /**
   * `cleared`: the agent synced that it has no identity for this device (for
   * example after a re-enrolment). `none`: never synced on this session, or
   * the connection ended.
   */
  state: 'set' | 'cleared' | 'none';
  partnerName: string | null;
  primaryColor: string | null;
  logo: PromptIdentityWireLogo | null;
  /** The partner's support contact (#13240 W02), or null. */
  support: PromptIdentityWireSupport | null;
  /** The negotiated locale of the last branding sync (tray and list chrome). */
  locale: string | null;
}

/** Rust `PromptSupport`: absent fields are omitted. */
export interface PromptIdentityWireSupport {
  phone?: string;
  email?: string;
  hours?: SupportHours;
}

/** Support hours in an IANA timezone; ISO weekday (Monday = 1), `HH:MM`, a close may be `24:00`. */
export interface SupportHours {
  timezone: string;
  days: Array<{ day: number; open: string; close: string }>;
}

/** The partner's support contact as the contact card renders it. */
export interface SupportContact {
  phone: string | null;
  email: string | null;
  hours: SupportHours | null;
}

export interface PromptIdentityWireLogo {
  sha256: string;
  mime: string;
  bytes: number;
  data: string;
}

/**
 * The `prompt-identity-updated` event: a version notice only. A JS listener
 * with no target hears every emit of its event name in any window, so the
 * identity itself is read through the label-checked `get_prompt_identity`.
 */
export interface PromptIdentityNotice {
  version: number;
}

export type LogoMime = 'image/png' | 'image/jpeg' | 'image/webp';

export interface PromptLogo {
  sha256: string;
  mime: LogoMime;
  data: string;
}

/** A set identity, after Assist's own checks. */
export interface PromptIdentity {
  /** Sanitized; null shows the localized generic name. */
  partnerName: string | null;
  /** Strict `#RRGGBB`, not yet contrast-checked (IdentityHeader does that). */
  primaryColor: string | null;
  logo: PromptLogo | null;
  /** The partner's support contact, or null when the partner has none. */
  support: SupportContact | null;
}

const LOGO_MIMES: ReadonlySet<string> = new Set<LogoMime>(['image/png', 'image/jpeg', 'image/webp']);
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** The server's logo cap (spec Global Constraints: 256 KB). */
export const MAX_LOGO_BYTES = 262_144;

// Plain single-line text: no control, bidi or zero-width characters (as Rust checks).
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const TIMEZONE = /^[A-Za-z0-9/_+-]{1,64}$/;

function textOrNull(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && [...t].length <= max && !UNSAFE_TEXT.test(t) ? t : null;
}

function hoursOrNull(raw: unknown): SupportHours | null {
  const h = raw as { timezone?: unknown; days?: unknown } | null | undefined;
  if (!h || typeof h.timezone !== 'string' || !TIMEZONE.test(h.timezone) || !Array.isArray(h.days)) return null;
  if (h.days.length > 14) return null;
  const days: SupportHours['days'] = [];
  for (const d of h.days as Array<{ day?: unknown; open?: unknown; close?: unknown }>) {
    const ok =
      Number.isInteger(d?.day) &&
      (d.day as number) >= 1 &&
      (d.day as number) <= 7 &&
      typeof d.open === 'string' &&
      HHMM.test(d.open) &&
      typeof d.close === 'string' &&
      (d.close === '24:00' || HHMM.test(d.close));
    if (!ok) return null;
    days.push({ day: d.day as number, open: d.open as string, close: d.close as string });
  }
  return { timezone: h.timezone, days };
}

/** The support block after Assist's own checks; null when nothing usable is left. */
export function supportFromWire(raw: PromptIdentityWireSupport | null | undefined): SupportContact | null {
  if (!raw || typeof raw !== 'object') return null;
  const phone = textOrNull(raw.phone, 50);
  const emailText = textOrNull(raw.email, 255);
  const email = emailText && /^[^\s@]+@[^\s@]+$/.test(emailText) ? emailText : null;
  const hours = hoursOrNull(raw.hours);
  return phone || email ? { phone, email, hours } : null;
}

export function identityFromWire(wire: PromptIdentityWire | null | undefined): PromptIdentity | null {
  if (!wire || wire.state !== 'set') return null;
  const logo =
    wire.logo && LOGO_MIMES.has(wire.logo.mime) && typeof wire.logo.data === 'string'
      ? { sha256: wire.logo.sha256, mime: wire.logo.mime as LogoMime, data: wire.logo.data }
      : null;
  return {
    partnerName: sanitizePromptPartnerName(wire.partnerName ?? ''),
    primaryColor: wire.primaryColor && HEX_COLOR.test(wire.primaryColor) ? wire.primaryColor : null,
    logo,
    support: supportFromWire(wire.support),
  };
}

/** Who is asking: the sanitized MSP name, else the localized generic name. */
export function identityDisplayName(identity: PromptIdentity | null, locale: string | null | undefined): string {
  return identity?.partnerName ?? chromeString('identity.generic', locale);
}

/**
 * A Blob object URL for the logo bytes, or null when they are not strict
 * base64 or exceed the cap. The caller owns the URL and must revoke it.
 */
export function logoObjectUrl(
  logo: PromptLogo,
  create: (blob: Blob) => string = (b) => URL.createObjectURL(b),
): string | null {
  const refuse = (why: string) => {
    console.warn(`[prompt] MSP logo not shown: ${why}`);
    return null;
  };
  if (!LOGO_MIMES.has(logo.mime)) return refuse('type is not PNG, JPEG or WebP');
  if (!BASE64.test(logo.data)) return refuse('data is not base64');
  if (logo.data.length > Math.ceil(MAX_LOGO_BYTES / 3) * 4) return refuse('too large');
  let binary: string;
  try {
    binary = atob(logo.data);
  } catch {
    return refuse('data is not base64');
  }
  if (binary.length === 0) return refuse('empty');
  if (binary.length > MAX_LOGO_BYTES) return refuse('too large');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return create(new Blob([bytes], { type: logo.mime }));
}

/** The commands and event behind the identity (main window and prompt cards). */
export interface PromptIdentityApi {
  get(): Promise<PromptIdentityWire>;
  subscribe(onNotice: (notice: PromptIdentityNotice) => void): Promise<() => void>;
}

const tauriIdentityApi: PromptIdentityApi = {
  get: () => invoke<PromptIdentityWire>('get_prompt_identity'),
  subscribe: (onNotice) => listen<PromptIdentityNotice>('prompt-identity-updated', (e) => onNotice(e.payload)),
};

export interface ObjectUrls {
  create: (blob: Blob) => string;
  revoke: (url: string) => void;
}

const browserUrls: ObjectUrls = {
  create: (b) => URL.createObjectURL(b),
  revoke: (u) => URL.revokeObjectURL(u),
};

const inTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * The identity, kept current from Rust: subscribes FIRST, then pulls; every
 * notice pulls again, and the pull with the higher `version` wins. The logo's
 * object URL is created once per logo and revoked when the logo changes, is
 * cleared, or the window unmounts (`decodeLogo: false` skips it entirely, for
 * a window that only needs the locale). Outside Tauri it stays empty and
 * calls nothing.
 */
export function usePromptIdentity(
  api: PromptIdentityApi = tauriIdentityApi,
  enabled: boolean = inTauri(),
  urls: ObjectUrls = browserUrls,
  { decodeLogo = true }: { decodeLogo?: boolean } = {},
) {
  const [wire, setWire] = useState<PromptIdentityWire | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let unlisten: (() => void) | undefined;
    const apply = (next: PromptIdentityWire) => {
      if (live) setWire((cur) => (cur && cur.version > next.version ? cur : next));
    };
    const pull = () =>
      api
        .get()
        .then(apply)
        .catch((err) => console.warn('[prompt] could not load the MSP identity', err));
    api
      .subscribe(() => void pull())
      .then((fn) => {
        if (!live) {
          fn();
          return;
        }
        unlisten = fn;
        void pull();
      })
      .catch((err) => {
        if (!live) return;
        console.warn('[prompt] could not subscribe to MSP identity updates', err);
        void pull();
      });
    return () => {
      live = false;
      unlisten?.();
    };
  }, [api, enabled]);

  const identity = useMemo(() => identityFromWire(wire), [wire]);
  const logo = decodeLogo ? (identity?.logo ?? null) : null;
  const logoKey = logo ? `${logo.sha256}:${logo.mime}:${logo.data.length}` : null;

  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  useEffect(() => {
    const url = logo ? logoObjectUrl(logo, urls.create) : null;
    setLogoUrl(url);
    return () => {
      if (url) urls.revoke(url);
    };
    // Re-created only when the logo itself changes (logoKey), not on every
    // sync that hands back an equal logo object.
  }, [logoKey, urls]);

  return {
    identity,
    logoUrl: identity ? logoUrl : null,
    locale: wire?.locale ?? null,
    cleared: wire?.state === 'cleared',
  };
}
