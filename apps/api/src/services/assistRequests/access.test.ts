import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { ownedRequestConditions } from './access';

describe('Assist request ownership', () => {
  it('binds each authenticated value to its own request column', () => {
    const device = { id: 'device-a', agentId: 'installed-agent-a', ownershipEpoch: 17, orgId: 'org-a' };
    const query = new PgDialect().sqlToQuery(ownedRequestConditions(device, { principalKey: 'win:S-1-5-21-101' }));
    expect(query.sql).toBe('("assist_requests"."origin_device_id" = $1 and "assist_requests"."origin_agent_id" = $2 and "assist_requests"."origin_ownership_epoch" = $3 and "assist_requests"."org_id" = $4 and "assist_requests"."owner_key" = $5)');
    expect(query.params).toEqual([device.id, device.agentId, 17, device.orgId, 'win:S-1-5-21-101']);
  });
});
