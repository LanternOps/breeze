/**
 * A BIOS update that staged, restarted, and did not change the version (#14541).
 *
 * The lab OptiPlex 7060, with no monitor attached, staged BIOS 1.32.0 through Dell
 * Command | Update, restarted, and came back on 1.17.0, while the run read as a
 * success. Dell's x060 desktops skip a staged BIOS update when no display is
 * attached, and Dell Command | Update cannot pass the package the switch that
 * avoids it, so for those models the reason says a display must be attached.
 * Breeze does not run the BIOS package outside the vendor tool (owner decision,
 * 2026-12-20): it reports the failure.
 */
import type { OemBiosUnchangedErrorCode, OemLane, OemUpdateRunResult } from '@breeze/shared';

/**
 * The models whose firmware skips a staged BIOS update with no display attached,
 * matched on the model string the device reports. Small on purpose: a model goes in
 * when it is known to need it.
 */
const DISPLAY_REQUIRED_BIOS_MODELS: readonly RegExp[] = [/^optiplex 3060\b/, /^optiplex 5060\b/, /^optiplex 7060\b/];

export function needsDisplayForBiosFlash(model: string | null | undefined): boolean {
  if (!model) return false;
  const normalized = model.trim().replace(/\s+/g, ' ').toLowerCase();
  return DISPLAY_REQUIRED_BIOS_MODELS.some((pattern) => pattern.test(normalized));
}

/** Both versions known, and the same once trimmed and case folded. */
export function biosUnchanged(before: string | null | undefined, after: string | null | undefined): boolean {
  const b = before?.trim().toLowerCase();
  const a = after?.trim().toLowerCase();
  return Boolean(b) && b === a;
}

export function biosUnchangedErrorCode(lane: OemLane | string | null | undefined, model: string | null | undefined): OemBiosUnchangedErrorCode {
  return lane === 'dell' && needsDisplayForBiosFlash(model) ? 'bios_unchanged_needs_display' : 'bios_unchanged_after_restart';
}

const FAILURE_IS_NEWS: ReadonlySet<string> = new Set(['success', 'success_reboot_required', 'partial', 'no_updates']);

/**
 * The run result with its installed BIOS items marked failed, or null when it
 * reported none. A run whose every item then failed is failed; one with something
 * else installed is partial. An outcome that already says it failed stays.
 */
export function failBiosItems(result: OemUpdateRunResult, code: OemBiosUnchangedErrorCode): OemUpdateRunResult | null {
  if (!result.items.some((item) => item.category === 'bios' && item.result === 'installed')) return null;
  const items = result.items.map((item) =>
    item.category === 'bios' && item.result === 'installed' ? { ...item, result: 'failed' as const } : item,
  );
  const anyInstalled = items.some((item) => item.result === 'installed');
  const outcome = FAILURE_IS_NEWS.has(result.outcome) ? (anyInstalled ? 'partial' : 'failed') : result.outcome;
  return { ...result, items, outcome, errorCode: code };
}
