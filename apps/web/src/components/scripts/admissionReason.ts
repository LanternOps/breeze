import type { TFunction } from 'i18next';

/** Reason codes the admission step can attach to a denied/excluded target. */
export const ADMISSION_REASON_CODES = [
  'not_found_or_inaccessible',
  'site_access_denied',
  'script_org_mismatch',
  'os_incompatible',
  'device_decommissioned',
  'maintenance_suppressed',
  // #13624: the requester holds no membership that lets it run scripts on this device.
  'requester_no_authority',
] as const;

/** Reason codes the dispatch step attaches to an `excluded` target (secret delivery, variable/parameter binding, agent capability). */
export const DISPATCH_REASON_CODES = [
  'secret_delivery_unavailable',
  'secrets_unsupported_run_as',
  'secret_gate_unavailable',
  'agent_upgrade_required',
  'agent_upgrade_required_recorded',
  'unresolved_variables',
  'unresolved_parameters',
  'device_offline',
  'device_pending_assignment',
  'maintenance_check_failed',
  'insert_failed',
  'delivery_cancelled_recorded',
  // The device's organization or partner is not active; shown with the shared error text.
  'tenant_inactive',
] as const;

const KNOWN = new Set<string>([...ADMISSION_REASON_CODES, ...DISPATCH_REASON_CODES]);

/** Operator-facing message for a reason code; an unknown code gets a generic sentence, never the raw token. */
export function admissionReasonMessage(t: TFunction, code: string): string {
  if (code === 'tenant_inactive') return t('errors:TENANT_INACTIVE');
  const key = KNOWN.has(code) ? code : 'unknown';
  return t(/* i18n-dynamic */ `scripts:scriptExecutionModal.admission.reasons.${key}`);
}

/** Distinct sentences for the refused targets of a bulk run, joined for a toast. */
export function admissionReasonsSummary(
  t: TFunction,
  refused: ReadonlyArray<{ reasonCode?: string | null; admission: string }>,
): string {
  return [...new Set(refused.map((target) => admissionReasonMessage(t, target.reasonCode ?? target.admission)))].join('; ');
}
