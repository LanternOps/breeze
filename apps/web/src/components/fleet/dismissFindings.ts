import type { TFunction } from 'i18next';
import { i18n } from '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { ActionError, mayHaveHappened } from '@/lib/runAction';
import { patchFinding, type FleetFinding } from '@/services/fleetFindings';
import { showToast } from '../shared/Toast';
import { requestTurn } from './findingRequests';

/** How many findings the message names; it has three lines. */
const NAMED_MAX = 3;
/** How much of a title it takes, so that every reason has room. */
const TITLE_MAX = 40;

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
  const unknown = t('common:fleetFindingFilters.dismiss.noAnswer');
  const errorFallback = t('common:fleetFindingFilters.dismiss.failed');
  const outcomes = await Promise.all(findings.map(async (finding) => {
    const release = await requestTurn('dismiss');
    try {
      if (signedOut) return null;
      const updated: FleetFinding | null = await patchFinding(finding.id, 'dismiss', note || undefined, { errorFallback });
      // Nothing says that this one was dismissed.
      if (!updated?.id) return { failed: { finding, reason: unknown } };
      return { dismissed: updated };
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) {
        signedOut = true;
        return null;
      }
      const refused = err instanceof ActionError && !mayHaveHappened(err);
      return { failed: { finding, reason: refused ? err.message : unknown } };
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
function nameOf({ title, orgName }: FleetFinding): string {
  const short = title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
  return orgName ? `${short} (${orgName})` : short;
}

/** The reason first, which the end of the line must not cut off, then up to `names` of its findings. */
function reasonLine(reason: string, findings: readonly FleetFinding[], names: number): string {
  if (names === 0) return `${reason} (${formatNumber(findings.length)})`;
  const named = findings.slice(0, names).map(nameOf).join(', ');
  const more = findings.length - names;
  return `${reason}: ${more > 0 ? i18n.t('common:list.bulkResult.namesMore', { names: named, more: formatNumber(more) }) : named}`;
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
  // Three names in all: of one reason, or one of each of the first reasons.
  const each = Math.max(1, Math.floor(NAMED_MAX / byReason.size));
  showToast({
    type: dismissed.length > 0 ? 'warning' : 'error',
    message: t('common:fleetFindingFilters.dismiss.partial', { dismissed: formatNumber(dismissed.length), total: formatNumber(dismissed.length + failed.length) }),
    detail: [...byReason].map(([reason, findings], i) => reasonLine(reason, findings, i < NAMED_MAX ? each : 0)).join(' · '),
    // The reasons are said nowhere else, so they stay until they are read.
    duration: 0,
  });
}
