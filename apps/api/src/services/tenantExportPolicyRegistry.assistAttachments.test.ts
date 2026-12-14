import { getTableColumns } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { ticketAttachments } from '../db/schema/ticketAttachments';
import { getTenantExportPolicyRegistry } from './tenantExportPolicyRegistry';

it('stores the optional request link as a nullable UUID and includes it in tenant exports', () => {
  expect(getTableColumns(ticketAttachments)).toHaveProperty('assistRequestId', expect.objectContaining({
    name: 'assist_request_id', columnType: 'PgUUID', notNull: false, hasDefault: false,
  }));
  expect(getTenantExportPolicyRegistry().ticket_attachments?.columns.assist_request_id?.decision).toBe('include');
});
