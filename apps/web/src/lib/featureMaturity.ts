// Web side of the feature maturity registry (`@breeze/shared` FEATURE_MATURITY).
//
// Beta and GA visibility is compile-time: it never reads /config. A hidden
// feature is available only when it is in the store's `previewFeatures`: the
// server lists it (BREEZE_PREVIEW_FEATURES, from /config), or a platform
// administrator switched it on for the signed-in partner (from
// /config/preview-features). It stays unavailable while /config is loading,
// after it failed, or when an older API omits the field.
//
// UX only. The API answers 404 for a hidden feature's routes; these helpers
// keep the web from linking to or mounting a surface that would 404.
import { useEffect } from 'react';
import {
  PARTNER_PREVIEWABLE_FEATURE_KEYS,
  isFeatureAvailable,
  isHiddenFeatureKey,
  type FeatureKey,
  type HiddenFeatureKey,
} from '@breeze/shared';
import { AI_TOOL_FEATURE, hiddenFeatureForWebPath } from '@breeze/shared/featureOwnership';
import { useFeaturesStore } from '../stores/featuresStore';

const NONE: readonly string[] = [];

/** True when `key` is registry hidden and not in `previewed`. `previewed` undefined counts as []. */
export function isFeatureHiddenForViewer(
  key: FeatureKey,
  previewed: readonly string[] | undefined,
): boolean {
  return !isFeatureAvailable(key, previewed ?? NONE);
}

/** True when `href` falls under a hidden, un-previewed feature's web paths. Hash and query are ignored. */
export function isHrefHidden(href: string, previewed: readonly string[] | undefined): boolean {
  const key = hiddenFeatureForWebPath(href);
  return key !== undefined && isFeatureHiddenForViewer(key, previewed);
}

/**
 * True when the AI tool belongs to a hidden, un-previewed feature. Accepts the
 * AI governance catalogue's `tool_name (action/action)` form; only the tool
 * name before the first space is looked up.
 */
export function isToolHiddenForViewer(toolName: string, previewed: readonly string[] | undefined): boolean {
  const key = AI_TOOL_FEATURE.get(toolName.trim().split(/\s/, 1)[0] ?? '');
  return key !== undefined && isFeatureHiddenForViewer(key, previewed);
}

/** The previewed hidden keys, read from the store without requesting /config (safe for the palette). */
export function usePreviewFeatures(): readonly HiddenFeatureKey[] {
  return useFeaturesStore((s) => s.previewFeatures);
}

/** True for a hidden key a platform administrator can switch on for one partner (this build's list). */
export function isWebPartnerPreviewable(key: FeatureKey): key is HiddenFeatureKey {
  return isHiddenFeatureKey(key) && PARTNER_PREVIEWABLE_FEATURE_KEYS.includes(key);
}

/**
 * GA and beta: `{ available: true, settled: true }` with no /config read.
 * Hidden: requests /config once; available only when /config answered and the
 * key is previewed. For a partner-previewable key while signed in, it also reads
 * the partner's previews (once per identity) and settles only once that answers.
 * Signed out, it never requests the partner read.
 */
export function useFeatureAvailable(key: FeatureKey): { available: boolean; settled: boolean } {
  const hiddenInRegistry = isFeatureHiddenForViewer(key, NONE);
  const waitsForPartner = isWebPartnerPreviewable(key);
  const previewFeatures = useFeaturesStore((s) => s.previewFeatures);
  const configOk = useFeaturesStore((s) => s.configOk);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  const signedIn = useFeaturesStore((s) => s.partnerPreviewsSignedIn);
  const partnerSettled = useFeaturesStore((s) => s.partnerPreviewsSettled);
  const loadPartnerPreviews = useFeaturesStore((s) => s.loadPartnerPreviews);
  const partnerGeneration = useFeaturesStore((s) => s.partnerPreviewsGeneration);
  useEffect(() => {
    if (hiddenInRegistry) void load();
  }, [hiddenInRegistry, load]);
  // `partnerGeneration` is a dependency so a new identity reads again while this
  // component stays mounted, even if the previous read never answered.
  useEffect(() => {
    if (waitsForPartner && signedIn) void loadPartnerPreviews();
  }, [waitsForPartner, signedIn, partnerGeneration, loadPartnerPreviews]);
  if (!hiddenInRegistry) return { available: true, settled: true };
  const settled = loaded && (!(waitsForPartner && signedIn) || partnerSettled);
  return {
    available: settled && configOk && previewFeatures.includes(key as HiddenFeatureKey),
    settled,
  };
}
