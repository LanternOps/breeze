// sso_providers.redirect_uri_mode keeps the database default 'shared': a
// writer that does not know the column (the previous release, during a rolling
// deploy or after a rollback) tells the administrator to register the shared
// callback, so a row it creates must use that address. The current create route
// sets 'per_provider' explicitly.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { ssoProviders } from './schema/sso';

const FILE = '2027-02-14-100500-sso-provider-callback-address.sql';
const SQL = readFileSync(new URL(`../../migrations/${FILE}`, import.meta.url), 'utf8');
const statements = SQL.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe(FILE, () => {
  it('leaves the redirect_uri_mode default at shared', () => {
    expect(statements).toMatch(/ADD COLUMN IF NOT EXISTS redirect_uri_mode varchar\(16\) NOT NULL DEFAULT 'shared'/);
    expect(statements).not.toMatch(/SET DEFAULT 'per_provider'/);
  });

  it('keeps the Drizzle default in step with the migration', () => {
    const column = getTableConfig(ssoProviders).columns.find((c) => c.name === 'redirect_uri_mode');
    expect(column?.default).toBe('shared');
  });
});
