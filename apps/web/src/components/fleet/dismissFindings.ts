import type { TFunction } from 'i18next';
import { acquire } from '@/lib/fetchLimiter';
import { i18n } from '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { ActionError, mayHaveHappened } from '@/lib/runAction';
import { patchFinding, type FleetFinding } from '@/services/fleetFindings';
import { showToast } from '../shared/Toast';

/** How many findings are dismissed at the same time. */
const AT_ONCE = 5;
/** How many findings one reason names before only their number is given. */
const NAMED_MAX = 3;

export interface DismissOutcome {
  /** The findings as the server gave them back. */
  dismissed: FleetFinding[];
  failed: Array<{ finding: FleetFinding; reason: string }>;
  /** The session ended meanwhile: the login page takes over, and the rest was not sent. */
  signedOut: boolean;
}

/** Dismisses each finding with its own request, as the drawer does, and shows no message. */
export async function dismissFindings(findings: readonly FleetFinding[], note: string, t: TFunction): Promise<DismissOutcome> {
  let signedOut = false;
  const errorFallback = t('common:fleetFindingFilters.dismiss.failed');
  const outcomes = await Promise.all(findings.map(async (finding) => {
    const release = await acquire('fleet-findings:dismiss', AT_ONCE);
    try {
      if (signedOut) return null;
      return { dismissed: await patchFinding(finding.id, 'dismiss', note || undefined, { errorFallback }) };
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) {
        signedOut = true;
        return null;
      }
      const refused = err instanceof ActionError && !mayHaveHappened(err);
      return { failed: { finding, reason: refused ? err.message : t('common:fleetFindingFilters.dismiss.noAnswer') } };
    } finally {
      release();
    }
  }));
  return {
    dismissed: outcomes.flatMap((o) => (o?.dismissed ? [o.dismissed] : [])),
    failed: outcomes.flatMap((o) => (o?.failed ? [o.failed] : [])),
    signedOut,
  };
}

/** Two organizations can have a finding with the same title. */
const nameOf = (finding: FleetFinding): string => (finding.orgName ? `${finding.title} (${finding.orgName})` : finding.title);

function named(findings: readonly FleetFinding[]): string {
  const names = findings.slice(0, NAMED_MAX).map(nameOf).join(', ');
  const more = findings.length - NAMED_MAX;
  return more > 0 ? i18n.t('common:list.bulkResult.namesMore', { names, more: formatNumber(more) }) : names;
}

/** One message: how many were dismissed, and which were not, by reason. */
export function showDismissOutcome({ dismissed, failed, signedOut }: DismissOutcome, t: TFunction): void {
  if (failed.length === 0) {
    if (signedOut) return;
    showToast({ type: 'success', message: t('common:fleetFindingFilters.dismiss.done', { count: dismissed.length, formatted: formatNumber(dismissed.length) }) });
    return;
  }
  const byReason = new Map<string, FleetFinding[]>();
  for (const { finding, reason } of failed) byReason.set(reason, [...(byReason.get(reason) ?? []), finding]);
  showToast({
    type: dismissed.length > 0 ? 'warning' : 'error',
    message: t('common:fleetFindingFilters.dismiss.partial', { dismissed: formatNumber(dismissed.length), total: formatNumber(dismissed.length + failed.length) }),
    detail: [...byReason].map(([reason, findings]) => `${named(findings)}: ${reason}`).join(' · '),
    // The reasons are said nowhere else, so they stay until they are read.
    duration: 0,
  });
}
