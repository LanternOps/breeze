import { getTableColumns } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ticketEmailInbound, ticketEmailIntake } from '../db/schema';
import { getOrgCascadeDeleteOrder } from './tenantCascade';
import { getTenantExportPolicyRegistry } from './tenantExportPolicyRegistry';
import { isTicketMailStep, TICKET_MAIL_STEPS } from './ticketMailErasure';

describe('ticket mail in the org erasure and the tenant export', () => {
  it.each([['ticket_email_inbound', ticketEmailInbound], ['ticket_email_intake', ticketEmailIntake]] as const)(
    '%s has no org_id, so it is in no list that is keyed on one', (name, table) => {
      // The export reads the cascade tables by org_id. Like ticket_comments, a
      // message has none, so it is neither walked nor exported. If it ever gets an
      // org_id, it belongs in both lists and TICKET_MAIL_STEPS has to change.
      expect(Object.values(getTableColumns(table)).map((column) => column.name)).not.toContain('org_id');
      expect(getOrgCascadeDeleteOrder()).not.toContain(name);
      expect(getTenantExportPolicyRegistry()).not.toHaveProperty(name);
    });

  it('hangs its deletes on steps the walk really has', () => {
    const order = getOrgCascadeDeleteOrder();
    for (const step of TICKET_MAIL_STEPS) expect(order).toContain(step);
    expect(isTicketMailStep('ticket_comments')).toBe(false);
  });
});
