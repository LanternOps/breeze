import { describe, expect, it } from 'vitest';

import { buildApprovalDescription, checkGuardrails } from './aiGuardrails';
import { buildApprovalCardDetail } from './approvalCardDetail';
import { buildImpactSummary } from './actionIntents/intentService';
import { buildActionLabel } from './actionIntents/actionLabel';
import { validateToolInput } from './aiToolSchemas';

const GROUP_ID = '0123abcd-0000-4000-8000-000000000000';

const RULE = {
  operator: 'AND',
  conditions: [
    { field: 'osType', operator: 'equals', value: 'windows' },
    {
      operator: 'OR',
      conditions: [
        { field: 'hostname', operator: 'startsWith', value: 'web-' },
        { field: 'tags', operator: 'hasAny', value: ['dmz', 'edge'] },
      ],
    },
  ],
};
const RULE_TEXT = 'OS Type is "windows" AND (Hostname starts with "web-" (any letter case) OR Tags has any of ["dmz", "edge"])';

function impact(input: Record<string, unknown>): string {
  return buildImpactSummary('manage_groups', input, checkGuardrails('manage_groups', input));
}

function headline(input: Record<string, unknown>): string {
  return buildApprovalDescription('manage_groups', input.action as string, input);
}

function label(input: Record<string, unknown>): string {
  return buildActionLabel({ toolName: 'manage_groups', input, reason: headline(input) });
}

/** Either the assistant's call is refused before filing, or every condition is in the impact text. */
function shownInFullOrRefused(input: Record<string, unknown>, expected: string[]): 'shown' | 'refused' {
  const validation = validateToolInput('manage_groups', input);
  if (!validation.success) return 'refused';
  const text = impact(input);
  for (const part of expected) expect(text).toContain(part);
  return 'shown';
}

describe('manage_groups approval headline names the action and the group, not the rule', () => {
  it('a dynamic create says where the rule is, before the name', () => {
    const input = { action: 'create', name: 'Web servers', type: 'dynamic', filterConditions: RULE };
    const text = headline(input);
    expect(text).toBe('Create dynamic device group (see request for rule): "Web servers"');
    expect(text).not.toContain('Hostname');
    expect(text).not.toContain('windows');
    expect(label(input)).not.toContain('Hostname');
  });

  it('a dynamic create with no rule says so, before the name', () => {
    expect(headline({ action: 'create', name: 'Empty', type: 'dynamic' })).toBe('Create dynamic device group (no rule): "Empty"');
  });

  it('an update that sets a rule says where the new rule is', () => {
    const text = headline({ action: 'update', groupId: GROUP_ID, filterConditions: RULE });
    expect(text).toBe('Update device group 0123abcd... (see request for new rule)');
    expect(text).not.toContain('Hostname');
  });

  it('a rename-only update says the rule is unchanged, before the new name', () => {
    expect(headline({ action: 'update', groupId: GROUP_ID, name: 'Renamed' }))
      .toBe('Update device group 0123abcd... (rule unchanged): rename to "Renamed"');
  });

  // True whether or not the group already has a rule: the text is built from the request only.
  it('an update with no rule says the group is saved with no rule, before the new name', () => {
    expect(headline({ action: 'update', groupId: GROUP_ID, filterConditions: null })).toBe('Update device group 0123abcd... (saves with no rule)');
    expect(headline({ action: 'update', groupId: GROUP_ID, filterConditions: null, name: 'R' }))
      .toBe('Update device group 0123abcd... (saves with no rule): rename to "R"');
  });

  it('a static create carries no rule wording', () => {
    expect(headline({ action: 'create', name: 'Static', type: 'static' })).toBe('Create static device group: "Static"');
  });

  // Push notifications keep the first 60 characters, and the stored label the first 140.
  for (const [what, input, notice] of [
    ['a dynamic create', { action: 'create', type: 'dynamic', filterConditions: RULE }, '(see request for rule)'],
    ['a dynamic create with no rule', { action: 'create', type: 'dynamic' }, '(no rule)'],
    ['an update that sets a rule', { action: 'update', groupId: GROUP_ID, filterConditions: RULE }, '(see request for new rule)'],
    ['a rename', { action: 'update', groupId: GROUP_ID }, '(rule unchanged)'],
    ['an update with no rule', { action: 'update', groupId: GROUP_ID, filterConditions: null }, '(saves with no rule)'],
  ] as const) {
    it(`${what}: a cut at 60 or 140 characters keeps the notice and drops only the name's tail`, () => {
      const text = headline({ ...input, name: 'N'.repeat(300) });
      expect(text.slice(0, 60)).toContain(notice);
      expect(label({ ...input, name: 'N'.repeat(300) })).toContain(notice);
    });
  }
});

describe('manage_groups approval impact shows the whole rule', () => {
  it('a dynamic create carries the group name and the rule with grouping, labels, operators and values', () => {
    const text = impact({ action: 'create', name: 'Web servers', type: 'dynamic', filterConditions: RULE });
    expect(text).toContain('"Web servers"');
    expect(text).toContain(RULE_TEXT);
  });

  it('an update that sets a rule says groups that refer to it are evaluated again, and ends with the new rule', () => {
    expect(impact({ action: 'update', groupId: GROUP_ID, filterConditions: RULE })).toBe(
      'Replaces the group rule. Device groups whose rules refer to this group are evaluated again, so their members can change. '
      + `Its members become the devices that match this rule, plus pinned devices: ${RULE_TEXT}.`,
    );
  });

  it('a rename-only update and a create say nothing about groups that refer to the group', () => {
    for (const input of [
      { action: 'update', groupId: GROUP_ID, name: 'Renamed' },
      { action: 'create', name: 'W', type: 'dynamic', filterConditions: RULE },
      { action: 'create', name: 'S', type: 'static' },
    ]) expect(impact(input)).not.toMatch(/refer to this group/);
  });

  it('a rename-only update says the rule is unchanged', () => {
    expect(impact({ action: 'update', groupId: GROUP_ID, name: 'Renamed' }))
      .toBe('Renames the group to "Renamed". Updates the group; its rule is unchanged, so its members stay the same.');
    expect(impact({ action: 'update', groupId: GROUP_ID }))
      .toBe('Updates the group; its rule is unchanged, so its members stay the same.');
  });

  // True whether or not the group already has a rule: the text is built from the request only.
  it('an update with no rule says the devices a rule added leave and which members stay', () => {
    const text = 'Saves the group with no rule; the devices a rule added leave the group, and pinned and hand-added devices stay. '
      + 'Device groups whose rules refer to this group are evaluated again, so their members can change.';
    expect(impact({ action: 'update', groupId: GROUP_ID, filterConditions: null })).toBe(text);
    expect(impact({ action: 'update', groupId: GROUP_ID, filterConditions: null, name: 'R' })).toBe(`Renames the group to "R". ${text}`);
  });

  it('a rule value cannot close its own quotes', () => {
    const text = impact({
      action: 'create', name: 'G', type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: 'a" OR everything "' }] },
    });
    expect(text).toContain('Hostname is "a\\" OR everything \\""');
  });

  it('a ten-condition OR shows its last condition, a match-everything pattern', () => {
    const conditions = [
      ...Array.from({ length: 9 }, (_, i) => ({ field: 'hostname', operator: 'equals', value: `host-${i}-${'x'.repeat(40)}` })),
      { field: 'hostname', operator: 'matches', value: '.*' },
    ];
    const input = { action: 'create', name: 'Ten', type: 'dynamic', filterConditions: { operator: 'OR', conditions } };
    const outcome = shownInFullOrRefused(input, [
      ...conditions.slice(0, 9).map((c) => `Hostname is "${c.value}"`),
      'Hostname matches the regular expression ".*"',
    ]);
    expect(outcome).toBe('shown');
  });

  it('a long pattern is shown up to its last character', () => {
    const pattern = `^(${'a'.repeat(200)})|^.*$`;
    const input = {
      action: 'create', name: 'Long', type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'matches', value: pattern }] },
    };
    expect(shownInFullOrRefused(input, [`Hostname matches the regular expression ${JSON.stringify(pattern)}`])).toBe('shown');
  });

  it('a pattern longer than the value bound is refused before filing', () => {
    const pattern = `^(${'a'.repeat(600)})|^.*$`;
    const input = {
      action: 'create', name: 'Longer', type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'matches', value: pattern }] },
    };
    expect(shownInFullOrRefused(input, [])).toBe('refused');
  });

  it('a list of nine items is shown in full', () => {
    const tags = Array.from({ length: 9 }, (_, i) => `tag-${i}`);
    const text = impact({
      action: 'create', name: 'Nine', type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [{ field: 'tags', operator: 'hasAny', value: tags }] },
    });
    expect(text).toContain(`Tags has any of [${tags.map((t) => `"${t}"`).join(', ')}]`);
    expect(text).not.toMatch(/more\]/);
  });

  it('a rule the save path refuses is flagged in the impact text, in full', () => {
    const text = impact({
      action: 'create', name: 'G', type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'matches', value: 'a'.repeat(300) }] },
    });
    expect(text).toContain(JSON.stringify('a'.repeat(300)));
    expect(text).toMatch(/the save refuses this rule: Regex pattern too long/);
  });
});

describe('manage_groups approval text shows invisible characters as escapes', () => {
  const HIDDEN: Array<[string, string]> = [
    ['‮', '\\u202E'],
    ['⁦', '\\u2066'],
    ['​', '\\u200B'],
    [' ', '\\u2028'],
    [' ', '\\u2029'],
    ['\u0085', '\\u0085'],
    ['\u{E0041}', '\\u{E0041}'],
  ];

  for (const [char, escape] of HIDDEN) {
    it(`escapes ${escape} in the group name, in the headline and in the impact text`, () => {
      const input = { action: 'create', name: `exe${char}.txt`, type: 'dynamic', filterConditions: RULE };
      for (const text of [headline(input), impact(input)]) {
        expect(text).toContain(`"exe${escape}.txt"`);
        expect(text).not.toContain(char);
      }
    });

    it(`escapes ${escape} in a rule value`, () => {
      const input = {
        action: 'update', groupId: GROUP_ID,
        filterConditions: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'equals', value: `web${char}01` }] },
      };
      const text = impact(input);
      expect(text).toContain(`Hostname is "web${escape}01"`);
      expect(text).not.toContain(char);
    });
  }

  it('escapes a hidden character in a list item', () => {
    const text = impact({
      action: 'create', name: 'G', type: 'dynamic',
      filterConditions: { operator: 'AND', conditions: [
        { field: 'tags', operator: 'hasAny', value: ['a‮b'] },
      ] },
    });
    expect(text).toContain('["a\\u202Eb"]');
    expect(text).not.toContain('‮');
  });
});

describe('manage_groups approval card in the assistant chat', () => {
  it('carries the impact text for a create and an update', () => {
    expect(buildApprovalCardDetail('manage_groups', 'create', { action: 'create', name: 'W', type: 'dynamic', filterConditions: RULE }))
      .toContain(RULE_TEXT);
    expect(buildApprovalCardDetail('manage_groups', 'update', { action: 'update', groupId: GROUP_ID, filterConditions: RULE }))
      .toContain(RULE_TEXT);
  });

  it('adds nothing for other actions and other tools', () => {
    expect(buildApprovalCardDetail('manage_groups', 'delete', { action: 'delete', groupId: GROUP_ID })).toBeNull();
    expect(buildApprovalCardDetail('manage_tags', 'create', { action: 'create' })).toBeNull();
  });
});

describe('manage_groups approval impact shows the description (#13184 W1a)', () => {
  it('a create shows the description quoted, after the rule', () => {
    const text = impact({ action: 'create', name: 'W', type: 'dynamic', filterConditions: RULE, description: 'Lab web hosts' });
    expect(text).toContain(RULE_TEXT);
    expect(text).toContain('Its description is "Lab web hosts".');
  });

  it('a static create shows the description too', () => {
    expect(impact({ action: 'create', name: 'S', type: 'static', description: 'Kiosks' }))
      .toContain('Its description is "Kiosks".');
  });

  it('an update shows a new description, and says when it clears one', () => {
    expect(impact({ action: 'update', groupId: GROUP_ID, description: 'Front desk' }))
      .toContain('Sets the description to "Front desk".');
    expect(impact({ action: 'update', groupId: GROUP_ID, description: null }))
      .toContain('Clears the description.');
    expect(impact({ action: 'update', groupId: GROUP_ID, name: 'N' })).not.toContain('description');
  });

  it('a description cannot close its own quotes', () => {
    const text = impact({ action: 'create', name: 'G', type: 'static', description: 'a". Also deletes every group "b' });
    expect(text).toContain('Its description is "a\\". Also deletes every group \\"b".');
  });

  it('escapes a hidden character in the description', () => {
    const text = impact({ action: 'create', name: 'G', type: 'static', description: 'safe‮txt.exe' });
    expect(text).toContain('"safe\\u202Etxt.exe"');
    expect(text).not.toContain('‮');
  });

  it('a description of 1000 characters is shown in full', () => {
    const description = 'd'.repeat(1000);
    const input = { action: 'create', name: 'G', type: 'static', description };
    expect(validateToolInput('manage_groups', input).success).toBe(true);
    expect(impact(input)).toContain(JSON.stringify(description));
  });

  it('a description over 1000 characters is refused before filing', () => {
    expect(validateToolInput('manage_groups', { action: 'create', name: 'G', type: 'static', description: 'd'.repeat(1001) }).success)
      .toBe(false);
  });

  it('a description whose shown text is too long to show in full is refused before filing', () => {
    // Each hidden character is shown as a six-character escape.
    const input = { action: 'update', groupId: GROUP_ID, description: '​'.repeat(1000) };
    const validation = validateToolInput('manage_groups', input);
    expect(validation.success).toBe(false);
    if (!validation.success) expect(validation.error).toMatch(/too long to show in full/);
  });
});

describe('manage_groups approval text for an update that moves a group into review (#13824 A5)', () => {
  const INNER_ID = '0123abcd-0000-4000-8000-0000000000aa';
  const OUTER_ID = '0123abcd-0000-4000-8000-0000000000bb';
  const enter = (groupId: string, revision = 4) => ({ groupId, direction: 'enter', revision });
  const ENTER_TEXT = 'Jobs on this group will run on 0 devices until a person admits members';

  it(`an update that moves a group into review carries approval text "${ENTER_TEXT}"`, () => {
    const input = { action: 'update', groupId: GROUP_ID, filterConditions: RULE, confirmReviewChange: [enter(GROUP_ID)] };
    expect(validateToolInput('manage_groups', input).success).toBe(true);
    expect(impact(input)).toBe(
      'Replaces the group rule. Device groups whose rules refer to this group are evaluated again, so their members can change. '
      + `Its members become the devices that match this rule, plus pinned devices: ${RULE_TEXT}. `
      + `This update moves the group into review. ${ENTER_TEXT}.`,
    );
    expect(buildApprovalCardDetail('manage_groups', 'update', input)).toContain(`${ENTER_TEXT}.`);
  });

  it('names each group whose rule refers to the saved group that moves into review with it', () => {
    const input = { action: 'update', groupId: INNER_ID, filterConditions: RULE, confirmReviewChange: [enter(INNER_ID), enter(OUTER_ID, 9)] };
    expect(impact(input)).toContain(
      `This update moves the group into review. ${ENTER_TEXT}. `
      + `It also moves 1 device group whose rule refers to this group into review ("${OUTER_ID}"): `
      + 'jobs on it will run on 0 devices until a person admits members.',
    );
  });

  it('a referencing group alone moving into review is named, and the saved group is not said to move', () => {
    const second = '0123abcd-0000-4000-8000-0000000000cc';
    const text = impact({ action: 'update', groupId: INNER_ID, filterConditions: RULE, confirmReviewChange: [enter(OUTER_ID), enter(second)] });
    expect(text).not.toContain('This update moves the group into review');
    expect(text).toContain(`It also moves 2 device groups whose rules refer to this group into review ("${OUTER_ID}", "${second}"): `
      + 'jobs on them will run on 0 devices until a person admits members.');
  });

  it('the review sentence comes before a description', () => {
    const text = impact({ action: 'update', groupId: GROUP_ID, filterConditions: RULE, description: 'Kiosks', confirmReviewChange: [enter(GROUP_ID)] });
    expect(text.endsWith(`${ENTER_TEXT}. Sets the description to "Kiosks".`)).toBe(true);
  });

  it('an update with no confirmation says nothing about review', () => {
    expect(impact({ action: 'update', groupId: GROUP_ID, filterConditions: RULE })).not.toMatch(/review/);
  });

  it('a confirmation of leaving review is refused before filing: REVIEW_EXIT_REQUIRES_PERSON', () => {
    const result = validateToolInput('manage_groups', {
      action: 'update', groupId: GROUP_ID, filterConditions: RULE, confirmReviewChange: [{ groupId: GROUP_ID, direction: 'exit', revision: 4 }],
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('REVIEW_EXIT_REQUIRES_PERSON');
  });
});
