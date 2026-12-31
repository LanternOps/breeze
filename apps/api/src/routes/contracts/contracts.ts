import { Hono } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { requireScope, requirePermission, type AuthContext } from '../../middleware/auth';
import { PERMISSIONS, hasPermission, type UserPermissions } from '../../services/permissions';
import {
  createContractSchema, updateContractSchema, listContractsQuerySchema, billingListTotalsQuerySchema, changeContractCurrencySchema
} from '@breeze/shared';
import {
  createContract, getContract, listContracts, updateContract, deleteDraftContract,
  computeContractEstimate, changeContractCurrency
} from '../../services/contractService';
import { countContracts, getContractTotals } from '../../services/contractListQuery';
import { ContractServiceError, type ContractActor } from '../../services/contractTypes';
import { contractActorPermissionEvidence } from '../../services/contractActor';
import { auditBillingDocument } from '../../services/billingDocumentAudit';
import { describeCurrencyBlockers, withContractRecordNames, type RecordNameReader } from '../../services/contractRecordNames';
import { withDbTransaction } from '../../db';

export const contractCrudRoutes = new Hono();
const scopes = requireScope('partner', 'system');
const readPerm = requirePermission(PERMISSIONS.CONTRACTS_READ.resource, PERMISSIONS.CONTRACTS_READ.action);
const writePerm = requirePermission(PERMISSIONS.CONTRACTS_WRITE.resource, PERMISSIONS.CONTRACTS_WRITE.action);
const idParam = z.object({ id: z.string().guid() });

/**
 * Contract permissions surfaced to the service layer as verified evidence
 * (#3778). Evaluated through hasPermission so wildcard grants resolve exactly
 * as the middleware resolves them — a raw string match on the grant list would
 * miss `contracts:*`. A request whose permissions were never resolved yields an
 * EMPTY set, which the service treats as DENY (fail-closed by construction:
 * system/background callers pass no permissions and can never reach the
 * ACTIVE-contract restamp).
 */
export function contractActorFrom(c: { get: (k: string) => unknown }): ContractActor {
  const auth = c.get('auth') as AuthContext;
  const userPerms = c.get('permissions') as UserPermissions | undefined;
  return {
    userId: auth.user.id,
    partnerId: auth.partnerId ?? null,
    accessibleOrgIds: auth.accessibleOrgIds,
    permissions: contractActorPermissionEvidence(userPerms),
    // Site axis (app-layer only — RLS does not defend it). Same leak over HTTP as
    // through the AI door: without this a site-restricted technician reaches every
    // contract in the org. See contractLineSiteDenied in contractService.ts.
    allowedSiteIds: auth.allowedSiteIds,
  };
}
/** Who reads the names beside a contract's ids: only records this caller may open are named. */
export function recordNameReaderFrom(c: { get: (k: string) => unknown }): RecordNameReader {
  const perms = c.get('permissions') as UserPermissions | undefined;
  const may = (p: { resource: string; action: string }) => !!perms && hasPermission(perms, p.resource, p.action);
  return {
    actor: contractActorFrom(c),
    canReadInvoices: may(PERMISSIONS.INVOICES_READ),
    canReadOrganizations: may(PERMISSIONS.ORGS_READ),
  };
}
export function handleContractError(c: { json: (b: unknown, s: number) => Response }, err: unknown): Response {
  // `details` names the exact blocking rows (#3778) — dropping it left the
  // operator with a bare 409 and nothing to act on.
  if (err instanceof ContractServiceError) {
    return c.json({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) }, err.status);
  }
  throw err;
}

contractCrudRoutes.get('/', scopes, readPerm, zValidator('query', listContractsQuerySchema), async (c) => {
  try {
    const { includeTotal, ...query } = c.req.valid('query');
    const actor = contractActorFrom(c);
    const data = await listContracts(query, actor);
    return c.json(includeTotal ? { data, total: await countContracts(query, actor) } : { data });
  }
  catch (err) { return handleContractError(c, err); }
});
// Before /:id. Totals of the whole book in the organization in view: same scope,
// permission and row access as the list, but none of the list's filters.
contractCrudRoutes.get('/totals', scopes, readPerm, zValidator('query', billingListTotalsQuerySchema), async (c) => {
  try { return c.json({ data: await getContractTotals(c.req.valid('query'), contractActorFrom(c)) }); }
  catch (err) { return handleContractError(c, err); }
});
contractCrudRoutes.post('/', scopes, writePerm, zValidator('json', createContractSchema), async (c) => {
  try {
    const contract = await createContract(c.req.valid('json'), contractActorFrom(c));
    auditBillingDocument(c, 'contract', 'create', contract);
    return c.json({ data: contract });
  } catch (err) { return handleContractError(c, err); }
});
contractCrudRoutes.get('/:id/estimate', scopes, readPerm, zValidator('param', idParam), async (c) => {
  try { return c.json({ data: await computeContractEstimate(c.req.valid('param').id, contractActorFrom(c)) }); }
  catch (err) { return handleContractError(c, err); }
});
contractCrudRoutes.get('/:id', scopes, readPerm, zValidator('param', idParam), async (c) => {
  // #9303: the contract page needs the org's other live contracts for its
  // double-billing notice and activate confirm.
  try {
    const data = await getContract(c.req.valid('param').id, contractActorFrom(c), { includeRelated: true });
    return c.json({ data: await withContractRecordNames(data, recordNameReaderFrom(c)) });
  }
  catch (err) { return handleContractError(c, err); }
});
contractCrudRoutes.patch('/:id', scopes, writePerm, zValidator('param', idParam), zValidator('json', updateContractSchema), async (c) => {
  try {
    const patch = c.req.valid('json');
    const contract = await updateContract(c.req.valid('param').id, patch, contractActorFrom(c));
    // Field names only, never values: the row says what changed, the contract says to what.
    auditBillingDocument(c, 'contract', 'update', contract, { changedFields: Object.keys(patch).sort() });
    return c.json({ data: contract });
  } catch (err) { return handleContractError(c, err); }
});
contractCrudRoutes.delete('/:id', scopes, writePerm, zValidator('param', idParam), async (c) => {
  try {
    const deleted = await deleteDraftContract(c.req.valid('param').id, contractActorFrom(c));
    auditBillingDocument(c, 'contract', 'delete', deleted);
    return c.json({ data: { ok: true } });
  }
  catch (err) { return handleContractError(c, err); }
});
// Atomic change-currency op (#3774) — the ONLY mutation path for a document's
// stamped currency. CURRENCY_LOCKED (409) when contract lines exist and
// clearLines wasn't passed; clearLines deletes lines + restamps atomically.
// Wave 6 (#3778): an ACTIVE contract may also be restamped through the
// owner-approved escape hatch. The ROUTE keeps CONTRACTS_WRITE so the draft path
// is unchanged for existing callers; the SERVICE enforces CONTRACTS_MANAGE (and
// confirmActiveChange, and eligibility under the row lock) on the ACTIVE branch.
contractCrudRoutes.post('/:id/currency', scopes, writePerm, zValidator('param', idParam), zValidator('json', changeContractCurrencySchema), async (c) => {
  const { id } = c.req.valid('param');
  try { return c.json({ data: await changeContractCurrency(id, c.req.valid('json'), contractActorFrom(c)) }); }
  catch (err) {
    if (!(err instanceof ContractServiceError) || err.status !== 409 || !err.details) return handleContractError(c, err);
    // The ids name the blocking rows for a program; `rows` describes them for a
    // person. Only a description, so the refusal never waits on it.
    try {
      const rows = await withDbTransaction(() => describeCurrencyBlockers(id, err.details, recordNameReaderFrom(c)));
      if (rows.length > 0) return c.json({ error: err.message, code: err.code, details: { ...err.details, rows } }, 409);
    } catch (readErr) {
      console.error('[contracts/currency] could not describe the blocking rows', `contractId=${id}`, readErr instanceof Error ? readErr.message : readErr);
    }
    return handleContractError(c, err);
  }
});
