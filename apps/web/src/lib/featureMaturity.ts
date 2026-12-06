// Web side of the feature maturity registry (`@breeze/shared` FEATURE_MATURITY).
//
// Beta and GA visibility is compile-time: it never reads /config. A hidden
// feature is available only when the server lists it in `previewFeatures`
// (from BREEZE_PREVIEW_FEATURES), and it stays unavailable while /config is
// loading, after it failed, or when an older API omits the field.
//
// UX only. The API answers 404 for a hidden feature's routes; these helpers
// keep the web from linking to or mounting a surface that would 404.
import { useEffect } from 'react';
import { isFeatureAvailable, type FeatureKey, type HiddenFeatureKey } from '@breeze/shared';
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

/**
 * GA and beta: `{ available: true, settled: true }` with no /config read.
 * Hidden: requests /config once; available only when /config answered and lists the key.
 */
export function useFeatureAvailable(key: FeatureKey): { available: boolean; settled: boolean } {
  const hiddenInRegistry = isFeatureHiddenForViewer(key, NONE);
  const previewFeatures = useFeaturesStore((s) => s.previewFeatures);
  const configOk = useFeaturesStore((s) => s.configOk);
  const loaded = useFeaturesStore((s) => s.loaded);
  const load = useFeaturesStore((s) => s.load);
  useEffect(() => {
    if (hiddenInRegistry) void load();
  }, [hiddenInRegistry, load]);
  if (!hiddenInRegistry) return { available: true, settled: true };
  return { available: loaded && configOk && previewFeatures.includes(key as HiddenFeatureKey), settled: loaded };
}
