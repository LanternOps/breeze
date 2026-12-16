import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { onedriveDeviceState } from './onedriveHelper';
import { ONEDRIVE_STATE_COUNT_SQL } from './onedriveStateBounds';

const MIGRATION = join(dirname(fileURLToPath(import.meta.url)), '../../../migrations/2027-02-19-230000-onedrive-device-state-counts.sql');
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

describe('onedrive_device_state stored counts', () => {
  it('the migration adds each count column with the expression the schema declares', () => {
    const migration = oneLine(readFileSync(MIGRATION, 'utf8'));
    for (const [column, expression] of Object.entries(ONEDRIVE_STATE_COUNT_SQL)) {
      expect(migration, column).toContain(oneLine(`ADD COLUMN IF NOT EXISTS ${column} integer GENERATED ALWAYS AS ( ${expression} ) STORED`));
    }
    expect(migration.match(/GENERATED ALWAYS AS/g)).toHaveLength(Object.keys(ONEDRIVE_STATE_COUNT_SQL).length);
  });

  it('each count is exact: no bound inside it, JSON null reads as NULL', () => {
    for (const [column, expression] of Object.entries(ONEDRIVE_STATE_COUNT_SQL)) {
      expect(expression, column).not.toMatch(/<=|<|>/);
      expect(expression, column).toContain("WHEN 'null' THEN NULL");
    }
  });

  it('the schema declares the counts as generated, so no write sets them', () => {
    const generated = getTableConfig(onedriveDeviceState).columns
      .filter((column) => column.generated !== undefined)
      .map((column) => column.name)
      .sort();
    expect(generated).toEqual(Object.keys(ONEDRIVE_STATE_COUNT_SQL).sort());
  });

  it('each generated column builds exactly its count expression, stored', () => {
    const dialect = new PgDialect();
    for (const column of getTableConfig(onedriveDeviceState).columns.filter((c) => c.generated !== undefined)) {
      const { as, type, mode } = column.generated!;
      expect({ type, mode }, column.name).toEqual({ type: 'always', mode: 'stored' });
      const built = typeof as === 'function' ? (as as () => SQL)() : as;
      expect(dialect.sqlToQuery(built as SQL).sql, column.name)
        .toBe(ONEDRIVE_STATE_COUNT_SQL[column.name as keyof typeof ONEDRIVE_STATE_COUNT_SQL]);
    }
  });
});
