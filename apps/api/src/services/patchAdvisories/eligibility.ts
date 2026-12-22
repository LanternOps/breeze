import { sql, type SQL } from 'drizzle-orm';
import { BILLING_STATUS_VETO_STATUSES } from '../partnerActivation';
import { deployKeyBillingConfigured } from '../deployKeys/eligibility';

/**
 * Which partners' outcomes count toward an instance advisory (#14129, plan W4a Task 2, spec §9 and
 * §11). Device reports are tenant-controlled input, so only an established, paying, untroubled
 * partner counts, each once:
 *   - `status = 'active'` (not pending, suspended, churned or off-boarding) and not deleted;
 *   - `trust_state <> 'restricted'`;
 *   - created at least `minPartnerAgeDays` ago;
 *   - on an instance with billing configured (`BREEZE_BILLING_URL`), a payment method attached and
 *     a subscription status outside the veto set (the same facts deploy-key eligibility reads,
 *     services/deployKeys/eligibility.ts, and `billingStatusContradictsPayment`).
 */

export type EligiblePartnerOptions = {
  /** SQL alias of the `partners` row the predicate reads. Default `p`. */
  alias?: string;
  minPartnerAgeDays: number;
  /** Defaults to whether `BREEZE_BILLING_URL` is set, read per call. */
  billingConfigured?: boolean;
};

const ALIAS = /^[a-z_][a-z0-9_]*$/;

/** A boolean SQL predicate over `partners` (as `opts.alias`) that is true for an eligible partner. */
export function eligiblePartnerPredicate(now: Date, opts: EligiblePartnerOptions): SQL {
  const alias = opts.alias ?? 'p';
  if (!ALIAS.test(alias)) throw new Error(`invalid partners alias: ${alias}`);
  const p = sql.raw(alias);
  const cutoff = new Date(now.getTime() - opts.minPartnerAgeDays * 24 * 60 * 60 * 1000).toISOString();
  const billing = opts.billingConfigured ?? deployKeyBillingConfigured();
  const base = sql`(${p}.status = 'active'
    AND ${p}.deleted_at IS NULL
    AND ${p}.trust_state <> 'restricted'
    AND ${p}.created_at <= ${cutoff}::timestamptz)`;
  if (!billing) return base;
  const veto = sql.join(BILLING_STATUS_VETO_STATUSES.map((s) => sql`${s}`), sql`, `);
  return sql`(${base}
    AND ${p}.payment_method_attached_at IS NOT NULL
    AND (${p}.billing_subscription_status IS NULL OR ${p}.billing_subscription_status NOT IN (${veto})))`;
}
