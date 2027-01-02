import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ERROR_CODES } from '@breeze/shared';

vi.mock('../../db', () => ({ db: {} }));

import { networkAssetOrder } from './sort';

const order = (key: string, dir: 'asc' | 'desc' = 'asc') => {
  const { orderBy, needs } = networkAssetOrder(key, dir);
  return { ...new PgDialect().sqlToQuery(orderBy), needs: [...needs].sort() };
};

/** The sort keys of the contract and what each one reads beyond the asset. */
const KEYS: Array<[string, string[]]> = [
  ['name', []], ['organization', ['organization']], ['site', ['site']], ['manufacturer', []], ['model', []],
  ['linkedDevice', ['linkedDevice']], ['profile', ['profile']], ['type', []], ['mac', []], ['ip', []], ['approval', []],
  ['monitoring', ['checks', 'snmp']], ['collection', ['snmp']], ['snmp', ['snmp']], ['checks', ['checks']], ['lastSeen', []],
];

describe('networkAssetOrder', () => {
  it.each(KEYS)('%s: reads only its own joins, empty values last both ways, the id last of all', (key, needs) => {
    for (const [dir, word] of [['asc', 'ASC'], ['desc', 'DESC']] as const) {
      const { sql, needs: read } = order(key, dir);
      expect(read).toEqual(needs);
      expect(sql.endsWith(`"discovered_assets"."id" ${word} NULLS LAST`)).toBe(true);
      expect(sql).not.toContain(`${dir === 'asc' ? 'DESC' : 'ASC'} NULLS`);
    }
  });

  it('checks orders by the active ones, then by all', () => {
    expect(order('checks', 'desc').sql).toMatch(/active DESC NULLS LAST, .*total DESC NULLS LAST, /);
  });

  it.each(['supplies', 'lowest', 'runsOut', 'pages', 'lastReading', 'reachability', 'tags', 'colour', '', 'toString', '__proto__'])(
    'refuses "%s" and names it', (key) => {
      expect(() => networkAssetOrder(key, 'asc')).toThrow(expect.objectContaining({
        status: 400, errorCode: ERROR_CODES.INVALID_LIST_QUERY, message: expect.stringContaining(`"${key}"`),
      }));
    });
});
