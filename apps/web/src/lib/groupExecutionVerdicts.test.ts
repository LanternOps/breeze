import { describe, expect, it, vi } from 'vitest';

import { parseGroupVerdicts } from './groupExecutionVerdicts';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

describe('parseGroupVerdicts', () => {
  it('keeps every field of a summary and the policy effect', () => {
    const verdict = {
      groupId: 'g-1',
      execution: {
        source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: 'g-2',
        memberCount: 4, admitted: 1, proposed: 2, removalProposed: 3,
      },
      policyEffect: { skips: ['patch'], applies: ['monitoring'] },
    };
    expect(parseGroupVerdicts({ data: [verdict] })).toEqual([verdict]);
  });

  it('drops anything malformed', () => {
    expect(parseGroupVerdicts(null)).toEqual([]);
    expect(parseGroupVerdicts({ data: 'no' })).toEqual([]);
    expect(parseGroupVerdicts({
      data: [
        null,
        { groupId: 'g', execution: { source: 'other', memberCount: 1 } },
        { groupId: 'g', execution: { source: 'members' } },
        { execution: { source: 'members', memberCount: 1 } },
      ],
    })).toEqual([]);
  });

  it('keeps a refusal whose reason it does not know, without the reason', () => {
    expect(parseGroupVerdicts({ data: [{ groupId: 'g', execution: { source: 'refused', reason: 'new', memberCount: 0 } }] }))
      .toEqual([{ groupId: 'g', execution: { source: 'refused', memberCount: 0 } }]);
  });
});
