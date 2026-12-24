import { describe, expect, it } from 'vitest';
import { automationItemName, matchLiveAutomationItems } from './configPolicyAutomationTriggers';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FOREIGN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const live = [{ itemKey: A, name: 'a' }, { itemKey: B, name: 'b' }];

describe('matchLiveAutomationItems (#13824)', () => {
  it.each<[string, Array<{ itemKey?: unknown; name: string }>, typeof live, Array<string | null>]>([
    ['by key, in any letter case, whatever the name', [{ itemKey: B.toUpperCase(), name: 'renamed' }], live, [B]],
    ['by name without a usable key', [{ name: 'a' }, { itemKey: FOREIGN, name: 'b' }], live, [A, B]],
    ['a key that is no live item\'s, and an unknown name, is a new item', [{ itemKey: FOREIGN, name: 'c' }], live, [null]],
    ['the second use of a key is a new item', [{ itemKey: A, name: 'x' }, { itemKey: A, name: 'y' }], live, [A, null]],
    ['a name sent twice matches neither', [{ name: 'a' }, { name: 'a' }], live, [null, null]],
    ['a name two live items have matches neither', [{ name: 'a' }], [...live, { itemKey: FOREIGN, name: 'a' }], [null]],
    ['a live item taken by key is not taken again by name, whichever comes first',
      [{ name: 'a' }, { itemKey: A, name: 'renamed' }], live, [null, A]],
    ['nothing live', [{ itemKey: A, name: 'a' }], [], [null]],
  ])('%s', (_name, items, stored, expected) => {
    expect(matchLiveAutomationItems(items, stored)).toEqual(expected);
  });

  it('names an item without a name by its position, as the save does', () => {
    expect(automationItemName({}, 1)).toBe('Automation 2');
    expect(automationItemName({ name: 'x' }, 1)).toBe('x');
  });
});
