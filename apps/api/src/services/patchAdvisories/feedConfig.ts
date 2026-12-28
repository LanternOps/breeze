import { splitKeyList } from '../signedFeed/keys';

/**
 * Settings of the signed patch advisory feed (#14129 W5a, spec §10.3). Pure: no database import, so
 * the System → Connections report can read it too.
 *
 * Off until an operator configures it: the default URL and the default key list are both empty,
 * and with no URL or no keys the sync job makes no request at all.
 */

export const PATCH_ADVISORY_FEED_NAMESPACE = 'patch-advisories';
/** Empty: there is no default feed location until one is published (operator step O5). */
export const DEFAULT_PATCH_ADVISORY_FEED_URL = '';
/** Empty: the feed's own signing keys, never the release-signing keys. Set with O5. */
export const DEFAULT_PATCH_ADVISORY_FEED_PUBLIC_KEYS: readonly string[] = [];

export type PatchAdvisoryFeedConfig = {
  enabled: boolean;
  url: string;
  publicKeys: string[];
  /** A URL and at least one key, from the environment or the defaults. */
  configured: boolean;
};

/** A read-only env snapshot; `process.env` satisfies it. */
export type FeedEnv = Readonly<Record<string, string | undefined>>;

const warnedFlags = new Set<string>();

/** `PATCH_ADVISORY_FEED_ENABLED`: unset, true, 1, yes or on = on; any other value turns it off. */
export function patchAdvisoryFeedEnabled(env: FeedEnv = process.env): boolean {
  const raw = env.PATCH_ADVISORY_FEED_ENABLED?.trim();
  if (!raw) return true;
  const v = raw.toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
  if (!(v === 'false' || v === '0' || v === 'no' || v === 'off') && !warnedFlags.has(raw)) {
    warnedFlags.add(raw);
    console.warn(`[patchAdvisoryFeed] PATCH_ADVISORY_FEED_ENABLED=${JSON.stringify(raw)} is not recognised; treating it as off`);
  }
  return false;
}

/**
 * The feed's settings. Keys come only from `PATCH_ADVISORY_FEED_PUBLIC_KEYS` (or the default list):
 * the release-signing key variables are never read here.
 */
export function readPatchAdvisoryFeedConfig(env: FeedEnv = process.env): PatchAdvisoryFeedConfig {
  const url = env.PATCH_ADVISORY_FEED_URL?.trim() || DEFAULT_PATCH_ADVISORY_FEED_URL;
  const fromEnv = splitKeyList([env.PATCH_ADVISORY_FEED_PUBLIC_KEYS]);
  const publicKeys = fromEnv.length > 0 ? fromEnv : [...DEFAULT_PATCH_ADVISORY_FEED_PUBLIC_KEYS];
  return {
    enabled: patchAdvisoryFeedEnabled(env),
    url,
    publicKeys,
    configured: url.length > 0 && publicKeys.length > 0,
  };
}

export function __resetPatchAdvisoryFeedWarningsForTests(): void {
  warnedFlags.clear();
}
