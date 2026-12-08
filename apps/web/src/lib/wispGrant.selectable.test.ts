import { describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));

import { wispStateFromThread } from './wispGrant';

const body = (grant: Record<string, unknown> = {}) => ({
  data: {
    thread: { id: 't1', summary: 'All quiet.', focusOrgId: null },
    grant: { id: 'g1', status: 'active', orgId: null, expiresAt: '2027-01-17T00:00:00.000Z', budgetCentsPerDay: 200, floorTickMinutes: 30, ...grant },
  },
});

describe('wispStateFromThread assessmentAutonomySelectable (W03b)', () => {
  const selectable = (value: unknown) => wispStateFromThread(body({ assessmentAutonomySelectable: value }))!.assessmentAutonomySelectable;

  it('keeps the levels the server offers, acting included when it lists it', () => {
    expect(selectable(['record_only', 'ask', 'act_within_policy'])).toEqual(['record_only', 'ask', 'act_within_policy']);
    expect(selectable(['record_only', 'ask'])).toEqual(['record_only', 'ask']);
  });

  it('an older API that sends none offers only the levels that need no step-up', () => {
    expect(wispStateFromThread(body({}))!.assessmentAutonomySelectable).toEqual(['record_only', 'ask']);
    expect(selectable(null)).toEqual(['record_only', 'ask']);
    expect(selectable('act_within_policy')).toEqual(['record_only', 'ask']);
  });

  it('drops a level this build does not know, so nothing unknown is ever offered', () => {
    expect(selectable(['ask', 'warp', 7, null])).toEqual(['ask']);
  });

  it('keeps the committed acting level next to its list (the choice survives a thread reload)', () => {
    const state = wispStateFromThread(body({ assessmentAutonomy: 'act_within_policy', assessmentAutonomySelectable: ['record_only', 'ask', 'act_within_policy'] }))!;
    expect(state.assessmentAutonomy).toBe('act_within_policy');
    expect(state.assessmentAutonomySelectable).toContain('act_within_policy');
  });
});
