import { describe, expect, it } from 'vitest';
import { dependenciesToClear, inRunOrder, laterDependency, writeOrder, type StoredOrder } from './drPlanOrder';

type Group = { localId: string; sequence: number; dependsOnGroupKey: string | null };
const group = (localId: string, sequence: number, dependsOnGroupKey: string | null = null): Group => ({ localId, sequence, dependsOnGroupKey });

/** Every arrangement of `items`. */
const arrangements = <T,>(items: T[]): T[][] =>
  (items.length < 2 ? [items] : items.flatMap((item, index) => arrangements(items.filter((_, at) => at !== index)).map((rest) => [item, ...rest])));
/** Every choice of one earlier group, or none, for each group of a form. */
const dependencies = (keys: string[]): Array<Array<string | null>> =>
  keys.reduce<Array<Array<string | null>>>((made, _key, index) =>
    made.flatMap((chosen) => [null, ...keys.slice(0, index)].map((earlier) => [...chosen, earlier])), [[]]);

/** Writes the form as the editor does; the server refuses what leaves a group before the one it depends on. */
function save(before: Group[], keys: string[], wanted: Array<string | null>): Map<string, StoredOrder> {
  const stored = new Map(before.map(({ localId, ...order }) => [localId, { ...order }] as const));
  const form = keys.map((localId, index) => ({ localId, sequence: index, dependsOnGroupKey: wanted[index]! }));
  const numbers = keys.map((_key, index) => index);
  const write = (localId: string, change: Partial<StoredOrder>) => {
    const next = { ...stored.get(localId)!, ...change };
    const predecessor = next.dependsOnGroupKey ? stored.get(next.dependsOnGroupKey) : undefined;
    const refused = (predecessor && predecessor.sequence > next.sequence)
      || (change.sequence !== undefined && [...stored.values()].some((other) => other.dependsOnGroupKey === localId && other.sequence < next.sequence));
    if (refused) throw new Error(`refused: ${localId} ${JSON.stringify(change)} of ${JSON.stringify(before)} to ${JSON.stringify(form)}`);
    stored.set(localId, next);
  };
  for (const index of dependenciesToClear(form, numbers, stored)) write(keys[index]!, { dependsOnGroupKey: null });
  for (const index of writeOrder(form, numbers, stored)) write(keys[index]!, { sequence: index, dependsOnGroupKey: wanted[index]! });
  return stored;
}

describe('the order of the groups of a plan', () => {
  it('puts a group after the one it depends on when both have one number', () => {
    const [a, b, c] = [group('a', 1, 'c'), group('b', 0), group('c', 1)];
    expect(inRunOrder([a, b, c])).toEqual([b, c, a]);
    // A circle has no such order; it is shown as it is.
    expect(inRunOrder([group('a', 0, 'b'), group('b', 0, 'a')])).toHaveLength(2);
  });

  it('finds the group that runs later', () => {
    const groups = [group('a', 0, 'b'), group('b', 1, 'a')];
    expect(laterDependency(groups, 0)).toBe(groups[1]);
    expect(laterDependency(groups, 1)).toBeUndefined();
  });

  it('writes any rearrangement of four groups without a refusal on the way', () => {
    const keys = ['a', 'b', 'c', 'd'];
    let saves = 0;
    for (const was of dependencies(keys)) {
      const before = keys.map((key, index) => group(key, index, was[index]!));
      for (const now of arrangements(keys)) {
        for (const wanted of dependencies(now)) {
          const stored = save(before, now, wanted);
          expect(now.map((key) => stored.get(key))).toEqual(wanted.map((dependsOnGroupKey, sequence) => ({ sequence, dependsOnGroupKey })));
          saves += 1;
        }
      }
    }
    expect(saves).toBe(24 * 24 * 24);
  });

  it('puts plans right that were stored the wrong way round', () => {
    for (const later of [1, 2, 9]) {
      const before = [group('a', 0, 'b'), group('b', later), group('x', 1)];
      for (const now of arrangements(['a', 'b', 'x'])) {
        for (const wanted of dependencies(now)) save(before, now, wanted);
      }
    }
  });
});
