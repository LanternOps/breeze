import { getTableColumns } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ticketComments } from '../db/schema';
import { getOrgCascadeDeleteOrder } from './tenantCascade';
import { getTenantExportPolicyRegistry } from './tenantExportPolicyRegistry';

describe('Assist reply nonces', () => {
  it('maps each optional ticket comment nonce to a nullable UUID', () => {
    expect(getTableColumns(ticketComments).clientNonce).toMatchObject({
      name: 'client_nonce', notNull: false, hasDefault: false, columnType: 'PgUUID',
    });
  });

  it('omits the entire ticket_comments table from tenant export selection and column policy', () => {
    expect(getOrgCascadeDeleteOrder()).not.toContain('ticket_comments');
    expect(getTenantExportPolicyRegistry()).not.toHaveProperty('ticket_comments');
  });
});
