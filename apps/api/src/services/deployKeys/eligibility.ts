/**
 * Deploy-key eligibility (spec 2026-10-12 §10.3, §13 decision 10).
 *
 * A gate for ISSUING or USING any deploy key, never evidence that an
 * enrollment is legitimate. Existing columns only (F22):
 *   - the platform flag PRE_ASSIGNMENT_ENROLLMENT_ENABLED, first and before
 *     any read, so no key can be minted or rotated while the platform is dark
 *     and then go live when the flag flips;
 *   - `partners.trust_state = 'trusted'` AND `partners.deploy_key_enrollment_enabled`;
 *   - where billing is configured (`BREEZE_BILLING_URL`, the breeze-billing
 *     integration that writes the payment column), also
 *     `payment_method_attached_at IS NOT NULL` AND NOT
 *     `billingStatusContradictsPayment(billing_subscription_status)` — a veto,
 *     not a requirement, exactly as partner activation uses it: a NULL or
 *     unknown status passes, only a non-entitled one blocks;
 *   - on a self-hosted instance with no billing, both payment clauses are skipped.
 *
 * Mint and rotate check it (services/deployKeys/manage.ts), and so does every
 * deploy-key enrollment (which also checks both switches before it looks at
 * the key's state, routes/agents/enrollmentDeployKey.ts). Turning the partner
 * switch ON needs the platform flag too (routes/preAssignment.ts); turning it
 * off never does.
 */
import { eq } from 'drizzle-orm';
import type { db } from '../../db';
import { partners } from '../../db/schema';
import { billingStatusContradictsPayment } from '../partnerActivation';
import { preAssignmentEnrollmentEnabled } from '../../config/env';

export interface DeployKeyEligibilityFacts {
  trustState: string;
  deployKeyEnrollmentEnabled: boolean;
  paymentMethodAttachedAt: Date | null;
  billingSubscriptionStatus: string | null;
}

export type DeployKeyIneligibleReason =
  | 'partner_not_found'
  | 'platform_disabled'
  | 'partner_not_trusted'
  | 'enrollment_switch_off'
  | 'payment_method_missing'
  | 'billing_status_contradicts_payment';

export type DeployKeyEligibility =
  | { eligible: true }
  | { eligible: false; reason: DeployKeyIneligibleReason };

/** Whether this instance runs the breeze-billing integration. Read per call. */
export function deployKeyBillingConfigured(): boolean {
  return Boolean(process.env.BREEZE_BILLING_URL?.trim());
}

/** Pure decision over one partner's facts. */
export function evaluateDeployKeyEligibility(
  facts: DeployKeyEligibilityFacts | null | undefined,
  options: { billingConfigured: boolean; platformEnabled?: boolean } = { billingConfigured: deployKeyBillingConfigured() },
): DeployKeyEligibility {
  if (!(options.platformEnabled ?? preAssignmentEnrollmentEnabled())) return { eligible: false, reason: 'platform_disabled' };
  if (!facts) return { eligible: false, reason: 'partner_not_found' };
  if (facts.trustState !== 'trusted') return { eligible: false, reason: 'partner_not_trusted' };
  if (!facts.deployKeyEnrollmentEnabled) return { eligible: false, reason: 'enrollment_switch_off' };
  if (options.billingConfigured) {
    if (facts.paymentMethodAttachedAt == null) return { eligible: false, reason: 'payment_method_missing' };
    if (billingStatusContradictsPayment(facts.billingSubscriptionStatus)) {
      return { eligible: false, reason: 'billing_status_contradicts_payment' };
    }
  }
  return { eligible: true };
}

type SelectExecutor = Pick<typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0], 'select'>;

/**
 * Reads the partner's facts on the caller's executor (a system-context `db`
 * or an open transaction) and decides. The caller owns the context.
 */
export async function readDeployKeyEligibility(
  executor: SelectExecutor,
  partnerId: string,
): Promise<DeployKeyEligibility> {
  if (!preAssignmentEnrollmentEnabled()) return { eligible: false, reason: 'platform_disabled' };
  const [row] = await executor
    .select({
      trustState: partners.trustState,
      deployKeyEnrollmentEnabled: partners.deployKeyEnrollmentEnabled,
      paymentMethodAttachedAt: partners.paymentMethodAttachedAt,
      billingSubscriptionStatus: partners.billingSubscriptionStatus,
      deletedAt: partners.deletedAt,
    })
    .from(partners)
    .where(eq(partners.id, partnerId))
    .limit(1);
  if (!row || row.deletedAt != null) return { eligible: false, reason: 'partner_not_found' };
  return evaluateDeployKeyEligibility(row);
}
