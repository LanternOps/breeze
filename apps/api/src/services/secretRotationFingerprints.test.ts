import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../db', () => ({
  db: {},
  withSystemDbAccessContext: vi.fn(),
}));

import { countPsaConnectionsNeedingReconfirmation, psaReconfirmationLine } from './secretRotationFingerprints';

const dialect = new PgDialect();

describe('service desk connections that need confirming again after a key switch', () => {
  it('counts enabled alert-ticketing connections confirmed under another key generation, in SQL, count only', async () => {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const executor = {
      execute: vi.fn(async (query: any) => {
        const compiled = dialect.sqlToQuery(query);
        seen.push(compiled);
        if (compiled.sql.includes('to_regclass')) return [{ present: true }];
        return [{ n: 3 }];
      }),
    };
    await expect(countPsaConnectionsNeedingReconfirmation(executor, 'k2')).resolves.toBe(3);
    const count = seen.find((q) => q.sql.includes('psa_connections'))!;
    expect(count.sql).toMatch(/count\(\*\)/i);
    expect(count.sql).toContain("'enabled'");
    expect(count.sql).toContain("'companyLinksConfirmedFor'");
    expect(count.params).toContain('k2');
  });

  it('is zero when the table is not present', async () => {
    const executor = { execute: vi.fn(async () => [{ present: false }]) };
    await expect(countPsaConnectionsNeedingReconfirmation(executor, 'k2')).resolves.toBe(0);
  });

  it('says what pauses and what brings it back', () => {
    expect(psaReconfirmationLine(2)).toMatch(/2 service desk connection\(s\).*no new alert tickets.*administrator confirms/i);
    expect(psaReconfirmationLine(0)).toMatch(/0 service desk connection\(s\)/);
  });
});
