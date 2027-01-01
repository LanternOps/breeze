/**
 * What counts as an issue on the phone. Systems, the strip on Home and the
 * cards in a conversation ask here, so the same alerts give the same number.
 * The pill in Home's header still has its own copy of this rule (StatusPill.tsx).
 *
 * Pure module (no React Native imports) so the rule is testable.
 */

/** The step an alert's severity has on screen; null for what is not an issue (low, info, unknown). */
export type IssueTier = 'critical' | 'warning';

export function issueTier(severity: string | null | undefined): IssueTier | null {
  switch ((severity ?? '').toLowerCase()) {
    case 'critical':
      return 'critical';
    case 'high':
    case 'medium':
      return 'warning';
    default:
      return null;
  }
}

interface AlertFacts {
  severity?: string | null;
  acknowledged?: boolean | null;
  /** The server's own state, where a record has one (tool results do). */
  status?: string | null;
}

/** An alert that someone still has to look at. */
export function isIssue(alert: AlertFacts): boolean {
  const handled = alert.acknowledged || (alert.status ?? 'active').toLowerCase() !== 'active';
  return !handled && issueTier(alert.severity) !== null;
}

export function countIssues(alerts: readonly AlertFacts[]): { critical: number; warning: number; total: number } {
  let critical = 0;
  let warning = 0;
  for (const alert of alerts) {
    if (!isIssue(alert)) continue;
    if (issueTier(alert.severity) === 'critical') critical++;
    else warning++;
  }
  return { critical, warning, total: critical + warning };
}
