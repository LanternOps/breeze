import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { requireScope, requirePermission, withAuthDbAccessContext } from '../../middleware/auth';
import { PERMISSIONS } from '../../services/permissions';
import { getContract } from '../../services/contractService';
import { generateDueInvoiceAndOweIssue, settleContractAutoIssue } from '../../services/contractAutoIssue';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { contractActorFrom, handleContractError } from './contracts';

export const contractGenerateRoutes = new Hono();
const scopes = requireScope('partner', 'system');
const managePerm = requirePermission(PERMISSIONS.CONTRACTS_MANAGE.resource, PERMISSIONS.CONTRACTS_MANAGE.action);
const idParam = z.object({ id: z.string().guid() });

contractGenerateRoutes.post('/:id/generate', scopes, managePerm, zValidator('param', idParam), async (c) => {
  try {
    const id = c.req.valid('param').id;
    // This route opts out of the request transaction (selfManagedDbContextRoutes.ts),
    // so that no connection is held while the invoice is mailed.
    // Authorize: verify the caller can see this contract (404/403 gate).
    await withAuthDbAccessContext(c.get('auth'), () => getContract(id, contractActorFrom(c)));
    // Execute generation under system scope (generateDueInvoice runs its own
    // DB writes that must bypass per-request RLS context). This is one
    // all-or-nothing transaction containing only fast DB writes.
    const result = await runOutsideDbContext(() =>
      withSystemDbAccessContext(() => generateDueInvoiceAndOweIssue(id))
    );

    // After the commit: issue and mail, outside the billing transaction (PDF
    // render + SMTP must not hold it or roll the bill back). The bill stands
    // whatever happens here; `emailSent: false` means that a later pass tries
    // again, that staff changed the invoice, or that there is nobody to email
    // (services/contractAutoIssue.ts).
    const emailSent = result.autoIssuePeriodId
      ? await settleContractAutoIssue(result.autoIssuePeriodId, { first: true }) === 'done'
      : undefined;
    // `result.priceBookGaps` (wave 3, #3775) rides along so the manual
    // "generate now" UI can show which catalog lines were billed at the contract
    // snapshot for want of a price in the contract's currency.
    // `actor` (userId / partnerId / accessibleOrgIds) is internal: it only
    // drives the issue/email calls above and must not reach the client.
    const { actor: _actor, autoIssuePeriodId: _periodId, ...publicResult } = result;
    return c.json({ data: emailSent === undefined ? publicResult : { ...publicResult, emailSent } });
  } catch (err) { return handleContractError(c, err); }
});
