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

export const assistCustomLinkSchema = z.object({
  label: z.string().trim().min(1).max(ASSIST_CUSTOM_LINK_LABEL_MAX),
  url: z
    .string()
    .url()
    .max(ASSIST_CUSTOM_LINK_URL_MAX)
    .refine((u) => u.startsWith('https://'), { message: 'Links must start with https://' }),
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
