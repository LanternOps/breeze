import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { deviceReattachments } from './schema/deviceReattachments';

const FILE = path.resolve(
  __dirname, '../../migrations/2027-02-23-110000-device-reattachments-park-provenance.sql',
);

/**
 * The reattach ledger records how its source was parked (#8318 §9.3, #14051
 * follow-up). Nullable: rows confirmed before the migration have no value,
 * and the ledger is append-only, so nothing is backfilled.
 */
describe('2027-02-23-110000-device-reattachments-park-provenance.sql', () => {
  const sql = readFileSync(FILE, 'utf8');

  it('adds both columns idempotently and nullable', () => {
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS source_key_parked boolean;/);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS source_deploy_key_id uuid;/);
  });

  it('keeps a named key on key-parked rows only, added once', () => {
    expect(sql).toMatch(/CHECK \(source_deploy_key_id IS NULL OR source_key_parked IS TRUE\)/);
    expect(sql).toMatch(/IF NOT EXISTS \([\s\S]*device_reattachments_deploy_key_provenance_chk/);
  });

  it('writes no rows and carries no inner transaction block', () => {
    const code = sql.replace(/--.*$/gm, '');
    expect(code).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
    // No FK: the key id is a snapshot that outlives the key.
    expect(sql).not.toMatch(/REFERENCES/i);
  });

  it('agrees with the Drizzle schema', () => {
    const config = getTableConfig(deviceReattachments);
    const cols = Object.fromEntries(config.columns.map((c) => [c.name, c]));
    expect(cols.source_key_parked?.notNull).toBe(false);
    expect(cols.source_deploy_key_id?.notNull).toBe(false);
    expect(config.foreignKeys.some((fk) => fk.reference().columns.some((c) => c.name === 'source_deploy_key_id'))).toBe(false);
    expect(config.checks.map((c) => c.name)).toContain('device_reattachments_deploy_key_provenance_chk');
  });
});
