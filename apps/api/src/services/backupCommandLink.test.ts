import { describe, expect, it } from 'vitest';
import { backupJobIdFromCommandPayload } from './backupCommandLink';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('backupJobIdFromCommandPayload', () => {
  it('reads jobId, then backupJobId', () => {
    expect(backupJobIdFromCommandPayload({ jobId: A, backupJobId: B })).toBe(A);
    expect(backupJobIdFromCommandPayload({ backupJobId: B })).toBe(B);
    expect(backupJobIdFromCommandPayload({ jobId: 'mssql-1', backupJobId: B })).toBe(B);
  });

  it('names no job for anything else', () => {
    for (const payload of [null, undefined, 'x', [A], {}, { jobId: 7 }, { jobId: 'not-a-uuid' }]) {
      expect(backupJobIdFromCommandPayload(payload)).toBeNull();
    }
  });
});
