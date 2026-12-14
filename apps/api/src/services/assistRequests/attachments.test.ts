import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { visibleAttachmentCondition } from './attachments';

const device = { id: 'device-a', agentId: 'install-a', orgId: 'org-a', ownershipEpoch: 17 };
const principal = { principalKey: 'owner-a', principalKind: 'windows_sid' as const, displayUsername: null };

describe('request attachment download scope', () => {
  it('bounds the request family by depth and visits each request once per path', () => {
    const { sql, params } = new PgDialect().sqlToQuery(visibleAttachmentCondition(device, principal, 'head-id', 'file-id'));
    expect(sql).toMatch(/family\.depth < \$\d+/);
    expect(params).toContain(64);
    expect(sql).toContain('ANY(family.path)');
  });

  it('requires a current head ticket in the same snapshot that selects attachment bytes', () => {
    const { sql } = new PgDialect().sqlToQuery(visibleAttachmentCondition(device, principal, 'head-id', 'file-id'));
    const anchor = sql.split('WITH RECURSIVE family AS (')[1]!.split('UNION')[0]!;
    expect(anchor).toContain('t.id = assist_requests.ticket_id');
    expect(anchor).toContain('t.deleted_at IS NULL');
    expect(anchor).toContain('t.merged_into_ticket_id IS NULL');
    expect(anchor).toContain('t.org_id = assist_requests.org_id');
  });

  it('binds the request and each folded ticket to the authenticated ownership columns', () => {
    const { sql, params } = new PgDialect().sqlToQuery(visibleAttachmentCondition(device, principal, 'head-id', 'file-id'));
    for (const [column, value] of [
      ['origin_device_id', device.id], ['origin_agent_id', device.agentId],
      ['org_id', device.orgId], ['origin_ownership_epoch', device.ownershipEpoch], ['owner_key', principal.principalKey],
    ] as const) {
      const bindings = [...sql.matchAll(new RegExp('"assist_requests"\\."' + column + '" = \\$(\\d+)', 'g'))];
      expect(bindings.length, column).toBeGreaterThanOrEqual(2);
      for (const binding of bindings) expect(params[Number(binding[1]) - 1]).toEqual(value);
    }
    expect(params).toContain('file-id');
    expect(params).toContain('head-id');
  });
});
