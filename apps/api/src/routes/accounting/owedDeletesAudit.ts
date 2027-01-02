import { writeRouteAudit, type AuthContext } from '../../services/auditEvents';
import type { OwedInvoiceVoids, OwedPaymentDeletes } from '../../services/accounting/accountingConnectionService';
import type { AccountingProviderId } from '../../services/accounting/types';

/**
 * The audit half of the owed-delete contract (review wave 2, finding 3): a
 * connection delete is never blocked, but the payment deletes and the invoice
 * voids (#15344) its mappings still owed die with it (ON DELETE CASCADE), and the
 * ids are the only thing that lets a human find those documents afterwards. The
 * service layer already warned and raised Sentry. Written only when something was
 * owed, so a plain delete makes no noise.
 *
 * `resourceId` is the CONNECTION id on every path, so the trail can be joined.
 */
export function auditOwedDeletesDiscarded(c: AuthContext, input: {
  provider: AccountingProviderId;
  connectionId: string;
  reason: 'disconnect' | 'tenant_selection_cancelled' | 'realm_changed';
  owed: OwedPaymentDeletes;
  owedInvoiceVoids: OwedInvoiceVoids;
}): void {
  if (input.owed.count === 0 && input.owedInvoiceVoids.count === 0) return;
  writeRouteAudit(c, {
    orgId: null,
    action: 'accounting.connection.owed_deletes_discarded',
    resourceType: 'accounting_connection',
    resourceId: input.connectionId,
    result: 'failure',
    details: {
      provider: input.provider,
      reason: input.reason,
      count: input.owed.count,
      remoteEntityIds: input.owed.remoteEntityIds,
      ...(input.owedInvoiceVoids.count > 0 ? { invoiceVoids: input.owedInvoiceVoids } : {}),
    },
  });
}
