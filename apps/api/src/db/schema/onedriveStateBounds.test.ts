import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { onedriveDeviceState } from './onedriveHelper';
import {
  ONEDRIVE_DRIFT_ENTRIES_MAX,
  ONEDRIVE_ENTITLED_LIBRARIES_MAX,
  ONEDRIVE_KFM_FOLDERS_MAX,
  ONEDRIVE_MOUNTED_LIBRARIES_MAX,
  ONEDRIVE_STATE_COUNT_SQL,
} from './onedriveStateBounds';

const MIGRATION = join(dirname(fileURLToPath(import.meta.url)), '../../../migrations/2027-02-19-170000-onedrive-device-state-counts.sql');
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

describe('onedrive_device_state stored counts', () => {
  it('the migration adds each count column with the expression the schema declares', () => {
    const migration = oneLine(readFileSync(MIGRATION, 'utf8'));
    for (const [column, expression] of Object.entries(ONEDRIVE_STATE_COUNT_SQL)) {
      expect(migration, column).toContain(oneLine(`ADD COLUMN IF NOT EXISTS ${column} integer GENERATED ALWAYS AS ( ${expression} ) STORED`));
    }
    expect(migration.match(/GENERATED ALWAYS AS/g)).toHaveLength(Object.keys(ONEDRIVE_STATE_COUNT_SQL).length);
  });

  it('each count is bounded by the entry bound the heartbeat applies', () => {
    expect(ONEDRIVE_STATE_COUNT_SQL.kfm_folder_count).toContain(`<= ${ONEDRIVE_KFM_FOLDERS_MAX} THEN`);
    expect(ONEDRIVE_STATE_COUNT_SQL.kfm_redirected_count).toContain(`<= ${ONEDRIVE_KFM_FOLDERS_MAX} THEN`);
    expect(ONEDRIVE_STATE_COUNT_SQL.mounted_library_count).toContain(`<= ${ONEDRIVE_MOUNTED_LIBRARIES_MAX} THEN`);
    expect(ONEDRIVE_STATE_COUNT_SQL.entitled_library_count).toContain(`<= ${ONEDRIVE_ENTITLED_LIBRARIES_MAX} THEN`);
    expect(ONEDRIVE_STATE_COUNT_SQL.drift_entry_count).toContain(`<= ${ONEDRIVE_DRIFT_ENTRIES_MAX} THEN`);
  });

  it('the schema declares the counts as generated, so no write sets them', () => {
    const generated = getTableConfig(onedriveDeviceState).columns
      .filter((column) => column.generated !== undefined)
      .map((column) => column.name)
      .sort();
    expect(generated).toEqual(Object.keys(ONEDRIVE_STATE_COUNT_SQL).sort());
  });
});
