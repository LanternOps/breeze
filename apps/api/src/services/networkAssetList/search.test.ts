import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../db', () => ({ db: {} }));

import { networkAssetSearch } from './search';

const render = (search: string) => new PgDialect().sqlToQuery(networkAssetSearch(search));

describe('networkAssetSearch', () => {
  it('is one OR over the six columns, in brackets, so the scope beside it still holds', () => {
    const { sql, params } = render('core');
    expect(sql.match(/ILIKE/g)).toHaveLength(6);
    expect(sql).toMatch(/^\(.*\)$/s);
    for (const column of ['label', 'hostname', 'ip_address', 'mac_address', 'manufacturer', 'model']) {
      expect(sql).toContain(`"discovered_assets"."${column}"`);
    }
    expect(params.filter((param) => param === '%core%')).toHaveLength(6);
  });

  it('takes % _ and \\ as typed, as a parameter', () => {
    const { sql, params } = render('50%_\\');
    expect(params).toContain('%50\\%\\_\\\\%');
    expect(sql).not.toContain('50');
  });
});
