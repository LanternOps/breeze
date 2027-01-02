import type { ContractLineType, HOUR_BLOCK_LINE_TYPE } from '@breeze/shared';

export type ContractStatus = 'draft' | 'active' | 'paused' | 'cancelled' | 'expired';
export type BillingTiming = 'advance' | 'arrears';

export interface ContractActor {
  /** The user who initiated the action, or null for a machine principal. */
  userId: string | null;
  partnerId: string | null;
  accessibleOrgIds: string[] | null;
  /**
   * Verified permission evidence from the authenticated context, as
   * `"<resource>:<action>"` strings (e.g. `"contracts:manage"`). Populated by
   * `contractActorFrom()` from the request's resolved permissions.
   *
   * FAIL-CLOSED BY CONSTRUCTION: a caller that cannot prove a permission passes
   * nothing and is DENIED — never defaulted to allow. System/background callers
   * (contractWorker, generateDueInvoice) therefore can never reach the
   * ACTIVE-contract currency restamp (#3778).
   */
  permissions?: ReadonlySet<string>;
  /**
   * Site-axis allowlist (sub-org restriction), mirroring `AuthContext.allowedSiteIds`
   * and the `allowedSiteIds` already carried by `InvoiceActor` / `QuoteActor`.
   * `undefined` = unrestricted (partner/system scope, or an org user with no site
   * restriction) — behaves exactly as before this field existed.
   *
   * `contracts` has NO site column, so the site-attributable unit is the LINE
   * (`contract_lines.site_id`). See `contractLineSiteDenied` in contractService.ts
   * for the full rule: a null line site is org-level and DENIED to a restricted
   * actor (byte-for-byte the invoice/quote null-site rule), reads are filtered to
   * reachable lines, and every whole-document operation requires EVERY line to be
   * reachable.
   */
  allowedSiteIds?: string[];
}

/** True only when the actor carries verified evidence of `<resource>:<action>`. */
export const actorCan = (
  a: ContractActor,
  p: { resource: string; action: string }
): boolean => a.permissions?.has(`${p.resource}:${p.action}`) === true;

export interface Period {
  periodStart: string; // ISO YYYY-MM-DD (inclusive)
  periodEnd: string;   // ISO YYYY-MM-DD (exclusive)
}

export type ContractServiceErrorCode =
  | 'ORG_DENIED'
  // Site-axis (sub-org) denial, mirroring InvoiceServiceError/QuoteServiceError
  // 'SITE_DENIED'. Raised when a site-restricted actor reaches a contract line
  // (or a whole contract) outside its `allowedSiteIds`.
  | 'SITE_DENIED'
  // #3778 (finding 1): the organization is gone at the locking read that opens
  // every creation transaction. Distinct from CONTRACT_NOT_FOUND — the contract
  // was never created because its ORG does not exist / is invisible.
  | 'ORG_NOT_FOUND'
  // #3205: a line's siteId names a site owned by a different organization.
  | 'SITE_NOT_IN_ORG'
  // #3205 W02: a line's deviceGroupId names a group owned by a different organization.
  | 'GROUP_NOT_IN_ORG'
  // #3205 W02: a dynamic group's filter could not be evaluated (malformed, engine
  // error, 500 ms timeout). Never a zero count — generation aborts, list degrades.
  | 'GROUP_EVALUATION_FAILED'
  // #3205 W02: a per_device_group line whose group was deleted (device_group_id
  // NULL). Reads show it unresolved; generation refuses.
  | 'GROUP_DELETED'
  // #4693: a formerly site-scoped device line whose site was deleted.
  | 'SITE_DELETED'
  // #9664: a manual line with NULL manual_quantity. Reads show it unresolved;
  // generation refuses (never bills it as quantity 0).
  | 'MANUAL_QUANTITY_MISSING'
  | 'CONTRACT_NOT_FOUND'
  | 'PERIOD_NOT_FOUND'
  | 'CONTRACT_CREATE_FAILED'
  | 'CONTRACT_LINE_CREATE_FAILED'
  | 'NOT_A_DRAFT'
  // Draft currency immutability (#3774): changeContractCurrency refused because
  // contract lines exist and the caller didn't opt into clearLines.
  | 'CURRENCY_LOCKED'
  // Multi-currency wave 3 (#3775): addContractLineToContract found no price-book
  // row (and no org override) for the catalog item in the contract's currency.
  // Mapped 409 from CatalogServiceError — never converted; add a non-catalog
  // line or fill the price book.
  | 'NO_PRICE_FOR_CURRENCY'
  | 'PRICE_NOT_REPRESENTABLE'
  | 'NO_LINES'
  | 'INVALID_STATE'
  | 'LINE_NOT_FOUND'
  | 'ALREADY_BILLED'
  | 'NOTHING_DUE'
  // ---- Multi-currency wave 6 (#3778): ACTIVE-contract currency restamp ----
  // The caller did not pass confirmActiveChange on a non-draft contract.
  | 'ACTIVE_CHANGE_CONFIRMATION_REQUIRED'
  // The actor lacks contracts:manage (the same gate manual generation uses).
  | 'ACTIVE_CHANGE_FORBIDDEN'
  // The contract owns draft invoices / draft contract-source lines it would
  // strand in the old currency. `details` carries the offending ids.
  | 'UNBILLED_MONETARY_ROWS'
  // A contract_billing_periods row has no invoice, or points at a missing one.
  | 'ORPHANED_BILLING_PERIOD'
  // A source_type='contract' invoice line the service cannot attribute to any
  // contract (NULL source_contract_id AND a dangling source_id). Conservative
  // org-wide blocker — refuse rather than guess.
  | 'ORPHANED_CONTRACT_SOURCE'
  // A billing period's invoice fails the explicit lineage check (cross-tenant,
  // unattributable, or a cyclic/over-deep replaces_invoice_id ancestry).
  | 'BROKEN_CONTRACT_LINEAGE'
  // #3205 W03: the patch, merged onto the current row, violates a contract-line
  // invariant (roles on a non-role line, a site on a group line, an unlink with
  // no price, a refresh with no link). `details.issues` carries the failing
  // paths. Distinct from INVALID_STATE, which is about the CONTRACT's status.
  | 'INVALID_LINE_PATCH'
  // #3205 W03: resolvePrice could not reach the catalog item. Deliberately does
  // NOT distinguish missing / foreign / RLS-invisible (catalogService.ts:680) —
  // a 404 that fires only for foreign ids enumerates other partners' catalogs.
  | 'CATALOG_ITEM_NOT_FOUND'
  // #8181: a block period close locked N time entries but marked a different
  // number, or found its ledger row already written under the contract lock.
  // The caller's transaction aborts — fee, claim and drawdown roll back together.
  | 'HOUR_BLOCK_CLOSE_MISMATCH'
  // #4547 W03 (index C10): a second live block-hours line for the organization
  // (409) / an edit of a field a block does not allow, or of a retired block (400).
  | 'HOUR_BLOCK_EXISTS'
  | 'HOUR_BLOCK_FIELD_LOCKED'
  // #9346 adopt-draft: the folded-in contract must be a draft (400), the
  // receiving one draft or active (400), and they must differ (400).
  | 'ADOPT_SOURCE_NOT_DRAFT'
  | 'ADOPT_TARGET_INVALID_STATE'
  | 'ADOPT_SELF'
  // #9346: a source deliverable's name is already used on the target (or by
  // another moved one). `details.names` lists every colliding name.
  | 'DUPLICATE_NAME';

export class ContractServiceError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 | 500 = 400,
    public code?: ContractServiceErrorCode,
    /**
     * Structured, non-secret payload returned verbatim by handleContractError.
     * Wave 6 (#3778) uses it to name the exact rows blocking a restamp so the
     * operator can act on them instead of guessing.
     */
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ContractServiceError';
  }
}

/**
 * #3205 W03: what a line mutation tells the audit log. Both doors write it —
 * the HTTP route through writeRouteAudit, the AI tool through writeAuditEvent
 * with initiatedBy: 'ai'.
 *
 * NO FREE TEXT. No description, no site name, no group name: the audit log is
 * queryable by support and none of that is incident data (same reasoning as the
 * recipient-count rule at routes/invoices/lifecycle.ts:70-72).
 */
export interface ContractLineAudit {
  orgId: string;
  contractId: string;
  /** Absent on `contract.line.added`: the add path derives its payload from the
   *  inserted row, which carries no contract name, and its signature is
   *  deliberately unchanged. Becomes the audit event's resourceName when set. */
  contractName?: string;
  contractLineId: string;
  // Widened (not ContractLineType): this is filled from persisted rows, whose
  // Drizzle type now includes 'hour_block'. CONTRACT_LINE_TYPES is unchanged.
  lineType: ContractLineType | typeof HOUR_BLOCK_LINE_TYPE;
  /** Column NAMES whose persisted value changed. Empty on a no-op patch.
   *  Absent for add/remove. Never a value — see the no-free-text rule. */
  changedFields?: string[];
  /** #4547 W03: true when a remove retired a block-hours line (history exists)
   *  instead of deleting it. Absent for every other line and for add/update. */
  retired?: boolean;
  /** #4547 W03: block lines only. Before/after of the columns a mid-period edit moves; the next
   *  close reads them. Numbers and enum values only — never free text (the audit no-free-text rule). */
  blockChanges?: Record<string, { before: string | number | null; after: string | number | null }>;
  oldUnitPrice?: string;   // only when unitPrice changed
  newUnitPrice?: string;   // also set on add
}

/** Lives here, not in contractService.ts, so the list query module can use it
 *  without a module cycle through the service. */
export function requireOrgAccess(actor: ContractActor, orgId: string): void {
  if (actor.accessibleOrgIds !== null && !actor.accessibleOrgIds.includes(orgId)) {
    throw new ContractServiceError('Organization access denied', 403, 'ORG_DENIED');
  }
}
