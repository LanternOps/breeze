/**
 * #12956 W02 (R9): the acknowledgement's refusals that come before any
 * database work, and the reason bound. The database behaviour (adverse rule,
 * lock, "not as shown", paging) is in
 * __tests__/integration/wispSuspension.integration.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

const touched = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../db', () => {
  const executor = new Proxy({}, {
    get() {
      touched.count += 1;
      throw new Error('the database was touched');
    },
  });
  return {
    db: executor,
    assertInTransaction: () => {
      touched.count += 1;
      throw new Error('the database was touched');
    },
    getCurrentDbAccessContext: () => undefined,
    // Imported (not called here) by the guardrails module behind canonicalPolicyKey.
    runOutsideDbContext: <T>(fn: () => T): T => fn(),
    withDbAccessContext: vi.fn(),
    withSystemDbAccessContext: vi.fn(),
  };
});

import {
  acknowledgeWispAttempts,
  normalizeWispAckReason,
  pageWispSuspensions,
  WISP_ACK_REASON_MAX_LENGTH,
  WISP_ADVERSE_AT_PATTERN,
} from './operationSuspension';
import { db, type Database } from '../../db';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const AT = '2026-12-01T10:00:00.123456Z';
const attempt = (intentId: string) => ({ intentId, kind: 'failed' as const, adverseAt: AT });

function ack(attempts: ReturnType<typeof attempt>[], reason = 'seen it') {
  return acknowledgeWispAttempts({ orgId: ORG, opKey: 'manage_services:restart', attempts, userId: USER, reason }, db as Database);
}

describe('normalizeWispAckReason', () => {
  it('trims, and accepts 1..500 characters counted in code points', () => {
    expect(normalizeWispAckReason('  seen it \n')).toBe('seen it');
    expect(normalizeWispAckReason('   ')).toBeNull();
    expect(normalizeWispAckReason('r'.repeat(WISP_ACK_REASON_MAX_LENGTH))).toHaveLength(WISP_ACK_REASON_MAX_LENGTH);
    expect(normalizeWispAckReason('r'.repeat(WISP_ACK_REASON_MAX_LENGTH + 1))).toBeNull();
    // 500 astral characters are 1000 UTF-16 units but 500 for Postgres char_length.
    expect(normalizeWispAckReason('\u{1F600}'.repeat(WISP_ACK_REASON_MAX_LENGTH))).not.toBeNull();
  });
});

describe('acknowledgeWispAttempts refuses before touching the database', () => {
  it('more than 50 attempts → too_many', async () => {
    touched.count = 0;
    const many = Array.from({ length: 51 }, (_, i) => attempt(`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`));
    expect(await ack(many)).toEqual({ refused: 'too_many' });
    expect(touched.count).toBe(0);
  });

  it('no attempts, or one attempt listed twice → not_as_shown', async () => {
    touched.count = 0;
    expect(await ack([])).toEqual({ refused: 'not_as_shown' });
    const id = '33333333-3333-4333-8333-333333333333';
    expect(await ack([attempt(id), attempt(id.toUpperCase())])).toEqual({ refused: 'not_as_shown' });
    expect(touched.count).toBe(0);
  });

  it('an id that is not a uuid → wrong_operation', async () => {
    touched.count = 0;
    expect(await ack([attempt('not-an-intent')])).toEqual({ refused: 'wrong_operation' });
    expect(touched.count).toBe(0);
  });

  it('a reason that does not fit is a fault, not a refusal', async () => {
    touched.count = 0;
    await expect(ack([attempt('33333333-3333-4333-8333-333333333333')], '  ')).rejects.toThrow(RangeError);
    expect(touched.count).toBe(0);
  });
});

describe('pageWispSuspensions', () => {
  it('a malformed cursor is a TypeError before any read', async () => {
    touched.count = 0;
    await expect(pageWispSuspensions(ORG, { adverseAt: '2026-12-01T10:00:00.123Z', intentId: ORG })).rejects.toThrow(TypeError);
    await expect(pageWispSuspensions(ORG, { adverseAt: AT, intentId: 'nope' })).rejects.toThrow(TypeError);
    expect(touched.count).toBe(0);
  });

  it('the wire time is UTC with microseconds', () => {
    expect(WISP_ADVERSE_AT_PATTERN.test(AT)).toBe(true);
    expect(WISP_ADVERSE_AT_PATTERN.test('2026-12-01T10:00:00.123Z')).toBe(false);
    expect(WISP_ADVERSE_AT_PATTERN.test('2026-12-01T10:00:00.123456+00:00')).toBe(false);
  });
});
