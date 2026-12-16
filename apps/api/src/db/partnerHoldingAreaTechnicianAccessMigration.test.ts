import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { partners } from './schema/orgs';

const FILE = path.resolve(
  __dirname, '../../migrations/2027-02-19-233000-partner-holding-area-technician-access.sql',
);

/**
 * The per-partner switch for holding-area triage by technicians (#8318 §9).
 * Default OFF: an upgrade must never widen who sees the parked devices.
 * The Drizzle column default and the migration default have to agree.
 */
describe('2027-02-19-233000-partner-holding-area-technician-access.sql', () => {
  const sql = readFileSync(FILE, 'utf8');

  it('adds the column idempotently, NOT NULL, default OFF', () => {
    expect(sql).toMatch(
      /ALTER TABLE partners ADD COLUMN IF NOT EXISTS holding_area_technician_access boolean NOT NULL DEFAULT false/,
    );
  });

  it('writes no rows', () => {
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|MERGE)\b/i);
  });

  it('carries no inner transaction block (autoMigrate wraps each file)', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });

  it('agrees with the Drizzle schema default', () => {
    const col = (partners as unknown as Record<string, { notNull: boolean; default: unknown }>)
      .holdingAreaTechnicianAccess;
    expect(col).toBeDefined();
    expect(col!.notNull).toBe(true);
    expect(col!.default).toBe(false);
  });
});
