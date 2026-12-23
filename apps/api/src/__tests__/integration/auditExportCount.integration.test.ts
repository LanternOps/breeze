/**
 * Integration: the count of a cut audit export has its own time limit.
 *
 * A cut export counts every matching line after its rows were read. That count
 * runs under a short statement limit in a savepoint. Proven here against real
 * Postgres as `breeze_app`: when the limit ends the count, the request still
 * commits and gives the whole file, whose last line says that more match.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUDIT_EXPORT_MAX_ROWS } from '@breeze/shared';

const limit = vi.hoisted(() => ({ asked: [] as number[], useMs: null as number | null }));

// The real helper, with a bound the count of the rows below cannot meet.
vi.mock('../../db/lockTimeout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/lockTimeout')>();
  return {
    ...actual,
    tightenStatementTimeout: (tx: Parameters<typeof actual.tightenStatementTimeout>[0], boundMs: number) => {
      limit.asked.push(boundMs);
      return actual.tightenStatementTimeout(tx, limit.useMs ?? boundMs);
    },
  };
});

import { auditLogRoutes } from '../../routes/auditLogs';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const app = new Hono().route('/audit-logs', auditLogRoutes);
const STORED = AUDIT_EXPORT_MAX_ROWS + 3;

async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `audit-count-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, org.id, role.id);
  await getTestDb().execute(sql`
    INSERT INTO audit_logs (org_id, actor_type, actor_id, action, resource_type, resource_name, result)
    SELECT ${org.id}::uuid, 'user', ${user.id}::uuid, 'count.test', 'device', 'row-' || i, 'success'
    FROM generate_series(1, ${STORED}::int) AS i
  `);
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: org.id, partnerId: partner.id,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return () => app.request('/audit-logs/export?action=count.test', { headers: { Authorization: `Bearer ${token}` } });
}

describe('the count of a cut audit export', () => {
  beforeEach(() => {
    limit.asked = [];
    limit.useMs = null;
  });

  it('names the total within the limit; past it the file is given and says that more match', async () => {
    const get = await fixture();

    const counted = await get();
    expect(counted.status).toBe(200);
    expect(limit.asked).toEqual([5_000]);
    expect((await counted.text()).split('\n').at(-1)).toContain(`newest ${AUDIT_EXPORT_MAX_ROWS} of ${STORED} matching lines`);

    limit.useMs = 1;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cut = await get();
    expect(cut.status).toBe(200);
    const lines = (await cut.text()).split('\n');
    expect(lines).toHaveLength(1 + AUDIT_EXPORT_MAX_ROWS + 1);
    expect(lines.at(-1)).toContain(`newest ${AUDIT_EXPORT_MAX_ROWS} matching lines, and more match`);
    // It failed for the limit and for nothing else.
    const cause = errors.mock.calls.find(([text]) => String(text).startsWith('[audit-logs]'))?.[1] as { cause?: { code?: string }; code?: string };
    expect(cause?.cause?.code ?? cause?.code).toBe('57014');
    errors.mockRestore();
  }, 60_000);
});
