import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ERROR_CODES, type FilterConditionGroup } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { compileNetworkAssetFilter } from './filter';

const ctx = { scope: { orgCondition: () => undefined, orgId: null, siteId: null, allowedSiteIds: undefined }, siteId: null, ranges: null };
const refusal = (filter: FilterConditionGroup) => {
  try {
    compileNetworkAssetFilter(filter, ctx);
  } catch (error) {
    return error;
  }
  return null;
};

describe('compileNetworkAssetFilter', () => {
  it('takes no filter: every row, no join', () => {
    const { where, needs } = compileNetworkAssetFilter(null, ctx);
    expect(new PgDialect().sqlToQuery(where).sql).toBe('true');
    expect([...needs]).toEqual([]);
  });

  it('refuses a field the contract does not know, with its name', () => {
    expect(refusal({ operator: 'AND', conditions: [{ field: 'colour', operator: 'equals', value: 'red' }] })).toMatchObject({
      status: 400, errorCode: ERROR_CODES.INVALID_LIST_QUERY, message: expect.stringContaining('"colour"'),
    });
  });

  it('refuses every condition so far, also inside a group, with its name', () => {
    expect(refusal({
      operator: 'OR',
      conditions: [{ operator: 'AND', conditions: [{ field: 'approval', operator: 'equals', value: 'pending' }] }],
    })).toMatchObject({
      status: 400, errorCode: ERROR_CODES.INVALID_LIST_QUERY, message: expect.stringContaining('"approval"'),
    });
  });
});
