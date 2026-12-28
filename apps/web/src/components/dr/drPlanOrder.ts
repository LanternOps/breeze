import type { DRGroupForm } from './DRPlanGroupCard';

type Ordered = Pick<DRGroupForm, 'localId' | 'sequence' | 'dependsOnGroupKey'>;

/**
 * Groups by order number. Of those with one number, a group stands after the one
 * it depends on, which is how they run; the server names no order among them.
 */
export function inRunOrder<T extends Ordered>(groups: readonly T[]): T[] {
  const waiting = [...groups].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
  const ordered: T[] = [];
  while (waiting.length > 0) {
    const sequence = waiting[0]!.sequence;
    const next = waiting.findIndex((group) => group.sequence === sequence
      && !waiting.some((other) => other !== group && other.localId === group.dependsOnGroupKey && other.sequence === sequence));
    ordered.push(...waiting.splice(Math.max(next, 0), 1));
  }
  return ordered;
}

/** The group that this one depends on although it stands behind it, if there is one. */
export function laterDependency<T extends Ordered>(groups: readonly T[], index: number): T | undefined {
  const key = groups[index]?.dependsOnGroupKey;
  return key ? groups.slice(index + 1).find((group) => group.localId === key) : undefined;
}

/** What the server has stored of a group's place at this moment. */
export type StoredOrder = { sequence: number; dependsOnGroupKey: string | null };

/**
 * The positions of `groups` in the order to write them. Each group is one
 * request, and the server refuses one that leaves a group before the group it
 * depends on, compared with what is stored at that moment. So of two that depend
 * on each other the one goes first that may; the rest keeps the order of the form.
 * `numbers`: the new order numbers.
 */
export function writeOrder(
  groups: readonly Ordered[],
  numbers: readonly number[],
  stored: ReadonlyMap<string, StoredOrder>,
): number[] {
  const after: number[][] = groups.map(() => []);
  groups.forEach((group, index) => {
    const predecessor = groups.findIndex((entry) => entry.localId === group.dependsOnGroupKey);
    if (predecessor === -1) return;
    const before = stored.get(group.localId);
    // Stored already and overtaken by its predecessor's new number: move out of the way first.
    const dependentFirst = before?.dependsOnGroupKey === group.dependsOnGroupKey && numbers[predecessor]! > before!.sequence;
    if (dependentFirst) after[predecessor]!.push(index);
    else after[index]!.push(predecessor);
  });
  const order: number[] = [];
  const visit = (index: number, path: readonly number[]) => {
    if (order.includes(index) || path.includes(index)) return;
    after[index]!.forEach((earlier) => visit(earlier, [...path, index]));
    order.push(index);
  };
  groups.forEach((_group, index) => visit(index, []));
  return order;
}

/**
 * The groups whose stored dependency has to go before anything else is written.
 * It is given up in the form and the group depended on moves behind the group; or
 * it was stored the wrong way round, and neither of the two can be moved first.
 */
export function dependenciesToClear(
  groups: readonly Ordered[],
  numbers: readonly number[],
  stored: ReadonlyMap<string, StoredOrder>,
): number[] {
  return groups.flatMap((group, index) => {
    const before = stored.get(group.localId);
    if (!before?.dependsOnGroupKey) return [];
    const predecessor = groups.findIndex((entry) => entry.localId === before.dependsOnGroupKey);
    if (predecessor === -1 || numbers[predecessor]! <= before.sequence) return [];
    const kept = before.dependsOnGroupKey === group.dependsOnGroupKey;
    return !kept || numbers[index]! < (stored.get(before.dependsOnGroupKey)?.sequence ?? 0) ? [index] : [];
  });
}
