import { describe, expect, it } from 'vitest';
import {
  SOFTWARE_TITLE_BULK_MAX,
  SCRIPT_BULK_MAX,
  FLOW_BULK_MAX,
  MONITOR_BULK_MAX,
  BACKUP_JOB_BULK_MAX,
} from './bulkActionCaps';

describe('bulk action caps', () => {
  it('each cap equals its spec value', () => {
    expect([
      SOFTWARE_TITLE_BULK_MAX,
      SCRIPT_BULK_MAX,
      FLOW_BULK_MAX,
      MONITOR_BULK_MAX,
      BACKUP_JOB_BULK_MAX,
    ]).toEqual([1000, 200, 200, 200, 200]);
  });
});
