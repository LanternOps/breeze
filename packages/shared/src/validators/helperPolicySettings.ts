import { z } from 'zod';

/**
 * Breeze Assist settings on the `helper` configuration-policy feature link
 * (#13240). Only the Assist fields are declared; every older field (enabled,
 * show*, portalUrl, lifecycleMode, endpointMessaging, branding) passes through
 * untouched, so a policy saved before these fields existed stays valid.
 * Defaults are applied by the resolver (apps/api/src/services/helperSettings.ts),
 * never written into the stored policy.
 */

/** Tabs Assist may open on. `files` is never a first tab. */
export const ASSIST_FIRST_TABS = ['home', 'assistant', 'requests', 'computer'] as const;
export type AssistFirstTab = (typeof ASSIST_FIRST_TABS)[number];

export const ASSIST_MAX_CUSTOM_LINKS = 8;
export const ASSIST_CUSTOM_LINK_LABEL_MAX = 40;
export const ASSIST_CUSTOM_LINK_URL_MAX = 500;

/**
 * Control, format (bidi overrides, zero-width, BOM), surrogate, private-use and
 * line/paragraph separator characters. A tray label shows exactly what it says.
 */
const LINK_LABEL_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}]/u;

/** A custom link label: no control, bidi-override or zero-width character. */
export function isAssistCustomLinkLabel(label: string): boolean {
  return !LINK_LABEL_FORBIDDEN.test(label);
}

/**
 * Characters a custom link URL may not hold: whitespace, control and format
 * characters (BOM, bidi, zero-width), the backslash and the characters a
 * browser would percent-encode (`"` `<` `>` `` ` `` `{` `}` `|` `^`).
 */
const LINK_URL_FORBIDDEN = /[\s\p{Cc}\p{Cf}\\"<>`{}|^]/u;
/** A `%` that does not start a two-hex-digit escape. */
const LINK_URL_STRAY_PERCENT = /%(?![0-9A-Fa-f]{2})/;

/**
 * A custom link opens only when it is `https://`, names a host, carries no
 * credentials (no `@` before the host), fits the length limit, holds none of
 * `LINK_URL_FORBIDDEN`, writes every `%` as a two-hex-digit escape and parses
 * as a URL. Assist applies the same rule
 * (`apps/helper/src-tauri/src/tray_menu.rs` `validate_custom_link_url`).
 */
export function isAssistCustomLinkUrl(url: string): boolean {
  const prefix = 'https://';
  if (
    [...url].length > ASSIST_CUSTOM_LINK_URL_MAX ||
    !url.startsWith(prefix) ||
    LINK_URL_FORBIDDEN.test(url) ||
    LINK_URL_STRAY_PERCENT.test(url)
  ) {
    return false;
  }
  const authority = url.slice(prefix.length).split(/[/?#]/, 1)[0] ?? '';
  if (authority === '' || authority.includes('@')) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.hostname !== '';
}

export const assistCustomLinkSchema = z.object({
  label: z
    .string()
    .trim()
    .min(1)
    .max(ASSIST_CUSTOM_LINK_LABEL_MAX)
    .refine(isAssistCustomLinkLabel, { message: 'Labels must not contain control or invisible characters' }),
  url: z
    .string()
    .max(ASSIST_CUSTOM_LINK_URL_MAX)
    .refine(isAssistCustomLinkUrl, { message: 'Links must be https:// with a host, no user name or password, and no quotes, spaces or brackets' }),
});
export type AssistCustomLink = z.infer<typeof assistCustomLinkSchema>;

export const helperInlineSettingsSchema = z
  .object({
    /** The assistant feature inside Assist (default on). Does not turn Assist itself off. */
    assistantEnabled: z.boolean().optional(),
    /** Tab Assist opens on (default `home`). */
    firstTab: z.enum(ASSIST_FIRST_TABS).optional(),
    /** One-time notice on first run (default off). */
    firstRunNotice: z.boolean().optional(),
    /** Extra tray links (default none). */
    customLinks: z.array(assistCustomLinkSchema).max(ASSIST_MAX_CUSTOM_LINKS).optional(),
  })
  .passthrough();
export type HelperInlineSettings = z.infer<typeof helperInlineSettingsSchema>;
