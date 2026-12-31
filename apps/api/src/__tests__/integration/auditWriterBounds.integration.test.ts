/**
 * The audit writer against real Postgres: a row whose values exceed their
 * columns (or carry characters Postgres refuses) is cut and cleaned and then
 * inserts; a row that fails for a reason a retry cannot change is dropped and
 * counted; a row whose organization is not there yet is queued for retry.
 *
 * The unit suite (services/auditService.bounds.test.ts) mocks the database, so
 * only this suite shows that the cut values actually fit the columns and the
 * cleaned details are accepted by jsonb.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { auditLogs } from '../../db/schema';
import {
  _resetRetryQueueForTest,
  createAuditLog,
  createAuditLogAsync,
  getAuditRetryQueueStats,
} from '../../services/auditService';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

describe('audit writer bounds against the database', () => {
  let orgId: string;

  beforeEach(async () => {
    _resetRetryQueueForTest();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    orgId = org.id;
  });

  afterEach(() => {
    _resetRetryQueueForTest();
  });

  it('cuts overlong values to their columns and cleans refused characters, and the row inserts', async () => {
    const resourceId = randomUUID();
    await createAuditLog({
      orgId,
      actorType: 'system',
      actorId: randomUUID(),
      actorEmail: `${'e'.repeat(400)}@example.test`,
      action: 'a'.repeat(300),
      resourceType: 'r'.repeat(80),
      resourceId,
      resourceName: `host\u0000${'h'.repeat(1000)}`,
      ipAddress: '1'.repeat(100),
      userAgent: 'u'.repeat(64 * 1024),
      errorMessage: 'm'.repeat(64 * 1024),
      details: { note: 'nul\u0000inside', lone: 'x\uD800y' },
      result: 'denied',
    });

    const rows = await getTestDb().select().from(auditLogs).where(eq(auditLogs.resourceId, resourceId));
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    const limits: Array<[keyof typeof row, number]> = [
      ['actorEmail', 255], ['action', 100], ['resourceType', 50], ['resourceName', 255],
      ['ipAddress', 45], ['userAgent', 1024], ['errorMessage', 4096],
    ];
    for (const [field, max] of limits) {
      const value = row[field] as string;
      expect(value.length, String(field)).toBeLessThanOrEqual(max);
      expect(value.endsWith('…[truncated]'), String(field)).toBe(true);
    }
    expect(row.resourceName).not.toContain('\u0000');
    expect(row.details).toEqual({ note: 'nul�inside', lone: 'x�y' });
  });

  it('drops a row that fails for a reason a retry cannot change, and counts it', async () => {
    const before = getAuditRetryQueueStats();
    await createAuditLogAsync({
      // Not a UUID: the org_id column refuses it (22P02) on every attempt.
      orgId: 'not-a-uuid',
      actorType: 'system',
      actorId: randomUUID(),
      action: 'audit.bounds.permanent',
      resourceType: 'test',
      result: 'denied',
    });
    const after = getAuditRetryQueueStats();
    expect(after.droppedPermanent).toBe(before.droppedPermanent + 1);
    expect(after.depth).toBe(before.depth);
  });

  it('queues a row whose organization does not exist yet for retry instead of dropping it', async () => {
    const before = getAuditRetryQueueStats();
    await createAuditLogAsync({
      orgId: randomUUID(),
      actorType: 'system',
      actorId: randomUUID(),
      action: 'audit.bounds.missing-org',
      resourceType: 'test',
      result: 'denied',
    });
    const after = getAuditRetryQueueStats();
    expect(after.depth).toBe(before.depth + 1);
    expect(after.droppedPermanent).toBe(before.droppedPermanent);
  });
});
