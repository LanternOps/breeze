import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {} }));

import { patchScanEvidenceSql } from './patchScanEvidence';

describe('patchScanEvidenceSql', () => {
  it('tests the device row first, then the patch rows, then the commands', () => {
    const { sql } = new PgDialect().sqlToQuery(patchScanEvidenceSql());
    expect(sql).toMatch(/^\("devices"\."last_patch_scan_at" IS NOT NULL\s+OR EXISTS \(.*"device_patches".*\)\s+OR EXISTS \(.*"device_commands"/s);
  });
});
