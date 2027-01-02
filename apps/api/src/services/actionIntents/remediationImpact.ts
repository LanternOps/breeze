/**
 * The text a person reads before approving `remediate_vulnerability` (#14577):
 * the same counts as the web confirmation dialog, from the same preview.
 */
import { VULN_SKIP_REASON_LABELS, type RemediatePreview } from '@breeze/shared';
import type { AuthContext } from '../../middleware/auth';
import { captureException } from '../sentry';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function describeRemediationImpact(preview: RemediatePreview | null | undefined): string {
  if (!preview) {
    return 'Installs the approved patches for the selected vulnerabilities on the affected devices. '
      + 'Findings without an approved patch that can be installed are skipped. Devices may restart to finish installing.';
  }
  const counts = new Map<string, number>();
  for (const { reason } of preview.skipped) {
    const label = VULN_SKIP_REASON_LABELS[reason];
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const reasons = [...counts].map(([label, n]) => `${n} ${label}`).join(', ');
  const installs = preview.scheduled > 0
    ? `Installs approved patches on ${plural(preview.deviceIds.length, 'device')} for ${plural(preview.scheduled, 'finding')}. `
      + `${preview.deviceIds.length === 1 ? 'The device' : 'Devices'} may restart to finish installing.`
    : 'Nothing can be installed now.';
  return preview.skipped.length > 0
    ? `${installs} ${plural(preview.skipped.length, 'finding')} skipped: ${reasons}.`
    : installs;
}

/**
 * The preview for this call under the caller's own access, or null for another tool.
 * Never fatal: without it the text says what the tool does, without counts. The read
 * has its own transaction, so a failure cannot poison the caller's.
 */
export async function resolveRemediationPreview(
  toolName: string,
  input: Record<string, unknown>,
  auth: AuthContext,
): Promise<RemediatePreview | null> {
  if (toolName !== 'remediate_vulnerability') return null;
  const ids = Array.isArray(input.deviceVulnerabilityIds)
    ? input.deviceVulnerabilityIds.filter((id): id is string => typeof id === 'string')
    : [];
  if (ids.length === 0) return null;
  try {
    // Loaded here: the approval text module is imported by every intent and chat path.
    const [{ withAuthDbAccessContext }, { previewRemediation }] = await Promise.all([
      import('../../middleware/auth'),
      import('../vulnerabilityRemediation'),
    ]);
    return await withAuthDbAccessContext(auth, () => previewRemediation(auth.orgId ?? null, ids, auth));
  } catch (err) {
    captureException(err instanceof Error ? err : new Error(String(err)));
    console.error('[actionIntents] Failed to preview a remediation for its approval:', err);
    return null;
  }
}
