import { i18n } from '../../../lib/i18n';
import { formatNumber } from '../../../lib/i18n/format';
import type { ObjectAction } from './types';

/** "Reboot takes up to 500; 5,000 are eligible. Narrow the filter." */
export function overCapText<Row, Q>(action: ObjectAction<Row, Q>, eligible: number): string {
  return i18n.t('common:list.bulk.overCap', { action: action.label, max: formatNumber(action.maxTargets ?? eligible), eligible: formatNumber(eligible) });
}

/** A line of the overflow menu that is off, and why. */
export interface OffLine {
  id: string;
  reason: string;
  /** Set when the reason is the limit in its common words, which differ from line to line only in the action's name. */
  cap?: { max: number; eligible: number };
}

/**
 * The reason several lines of the overflow menu have in common, said once above
 * them, and the lines it holds for. Null when no reason is shared. When other
 * lines are off for a reason of their own, or some of all `lines` are on, the
 * note says which it speaks of.
 */
export function bulkMenuNote(off: readonly OffLine[], lines: number): { text: string; ids: ReadonlySet<string> } | null {
  if (off.length < 2) return null;
  const all = new Set(off.map((line) => line.id));
  if (off.every((line) => line.reason === off[0]!.reason)) {
    const { reason } = off[0]!;
    return { text: off.length === lines ? reason : i18n.t('common:list.bulk.offReason', { reason }), ids: all };
  }

  const groups = new Map<string, { max: number; eligible: number; ids: Set<string> }>();
  for (const { id, cap } of off) {
    if (!cap) continue;
    const key = `${cap.max}/${cap.eligible}`;
    const group = groups.get(key) ?? { ...cap, ids: new Set<string>() };
    group.ids.add(id);
    groups.set(key, group);
  }
  const [largest] = [...groups.values()].sort((a, b) => b.ids.size - a.ids.size);
  if (!largest || largest.ids.size < 2) return null;
  const values = { max: formatNumber(largest.max), eligible: formatNumber(largest.eligible) };
  return {
    text: largest.ids.size === off.length ? i18n.t('common:list.bulk.overCapAll', values) : i18n.t('common:list.bulk.overCapRest', values),
    ids: largest.ids,
  };
}
