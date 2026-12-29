import { describe, expect, it } from 'vitest';
import { NO_RESTORE_POINT_ERROR, readBackupResultPayload } from './backupResultPayload';

describe('readBackupResultPayload', () => {
  it('accepts a completed result that names its snapshot', () => {
    expect(readBackupResultPayload('completed', { snapshotId: 's1' })).toEqual({ ok: true, data: { snapshotId: 's1' } });
    expect(readBackupResultPayload('completed', { snapshot: { id: 's1' } }).ok).toBe(true);
  });

  it.each([['nothing', undefined], ['null', null], ['an empty object', {}], ['details without a snapshot', { filesBackedUp: 3 }]])(
    'refuses a completed result with %s', (_name, payload) => {
      expect(readBackupResultPayload('completed', payload)).toEqual({ ok: false, error: NO_RESTORE_POINT_ERROR });
    });

  it('names what was wrong with details it could not read', () => {
    const read = readBackupResultPayload('completed', { snapshotId: 42 });
    expect(read.ok).toBe(false);
    expect(!read.ok && read.error).toMatch(/^The device reported success but .*\(Malformed backup result payload: snapshotId: /);
    expect(readBackupResultPayload('completed', 'done').ok).toBe(false);
  });

  it('accepts a run the device skipped: it reports that it protected nothing', () => {
    expect(readBackupResultPayload('completed', { status: 'skipped' }).ok).toBe(true);
  });

  it('never replaces the error of a failed result', () => {
    expect(readBackupResultPayload('failed', undefined, 'disk full')).toEqual({ ok: true, data: {}, error: 'disk full' });
    expect(readBackupResultPayload('failed', 'garbage', 'disk full')).toEqual({ ok: true, data: {}, error: 'disk full' });
    expect(readBackupResultPayload('failed', { filesBackedUp: 1 }, 'disk full')).toEqual({ ok: true, data: { filesBackedUp: 1 }, error: 'disk full' });
  });

  it('names the unreadable details of a failed result that gives no error', () => {
    expect(readBackupResultPayload('timeout', { snapshotId: 42 }).error).toMatch(/^Malformed backup result payload: snapshotId: /);
  });
});
