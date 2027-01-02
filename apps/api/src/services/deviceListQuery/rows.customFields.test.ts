import { describe, expect, it } from 'vitest';
import { deviceListQuerySchema } from '@breeze/shared';
import { toAgentSummary, toManualSummary } from './rows';

const QUERY = { scope: {}, class: 'agent', page: 1, pageSize: 50 };
const agentRow = {
  id: '00000000-0000-4000-8000-000000000001', org_id: '00000000-0000-4000-8000-0000000000a1', hostname: 'h', status: 'online',
  custom_fields: { qa_tag: 'TAG-001', seats: 4, retired: false },
};

describe('custom-field values on list rows (#14305)', () => {
  it('the query accepts fields: ["customFields"]', () => {
    expect(deviceListQuerySchema.safeParse({ ...QUERY, fields: ['customFields'] }).success).toBe(true);
  });

  it('an agent row carries customFields only when asked for', () => {
    expect(toAgentSummary(agentRow, new Set()).customFields).toBeUndefined();
    expect(toAgentSummary(agentRow, new Set(['customFields'])).customFields).toEqual({ qa_tag: 'TAG-001', seats: 4, retired: false });
  });

  it('an agent with no values carries an empty object', () => {
    expect(toAgentSummary({ ...agentRow, custom_fields: null }, new Set(['customFields'])).customFields).toEqual({});
  });

  it('an asset row carries an empty object when asked (custom fields belong to agents)', () => {
    const manual = toManualSummary({ id: '00000000-0000-4000-8000-000000000002', org_id: 'o', name: 'n' }, new Set(['customFields']));
    expect(manual.customFields).toEqual({});
  });
});
