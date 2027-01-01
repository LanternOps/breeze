import type { Alert } from '../../../services/api';
import { alertStatusOf, alertStatusWord, severityWord } from '../../alerts/alertStatus';

/** An alert that is no longer active: acknowledged, resolved, suppressed, … */
export function isHandled(alert: Alert): boolean {
  const status = alertStatusOf(alert);
  return status !== null && status !== 'active';
}

/**
 * The line below an alert's title: "High · Organization · Device", and the
 * status behind it once the alert is no longer active. What is not known is
 * left out. The dot of the row has the severity as a colour only.
 */
export function alertRowMeta(alert: Alert): string {
  const status = alertStatusOf(alert);
  return [
    severityWord(alert.severity),
    alert.organizationName,
    alert.deviceName,
    status !== null && status !== 'active' ? alertStatusWord(status) : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The whole row as one sentence for VoiceOver and TalkBack. */
export function alertRowLabel(alert: Alert, time: string): string {
  const status = alertStatusOf(alert);
  return [
    alert.title,
    `severity ${severityWord(alert.severity)}`,
    alert.organizationName,
    alert.deviceName,
    status ? alertStatusWord(status) : null,
    time,
  ]
    .filter(Boolean)
    .join(', ');
}

const LEFT_OUT = 'Low and info alerts are not listed here.';

/** The section's own sentence while it is empty on a page that has others. */
export function emptyIssuesText(lowerOpen: boolean): string {
  return lowerOpen
    ? 'No active critical, high or medium alerts. There are open alerts of a lower severity; they are not listed here.'
    : `No active critical, high or medium alerts. ${LEFT_OUT}`;
}

/**
 * The sentences of a page with nothing on it. The list holds critical, high and medium
 * alerts, so with others open it must not say that everything is clear.
 */
export function nothingToShow(
  orgName: string | null,
  lowerOpen: boolean
): { title: string; detail: string } {
  if (lowerOpen) {
    return {
      title: 'No critical, high or medium issues',
      detail: `${orgName ? `${orgName} has` : 'There are'} open alerts of a lower severity. ${LEFT_OUT}`,
    };
  }
  return orgName
    ? {
        title: `${orgName} is all clear`,
        detail: `No active issues for this organization. ${LEFT_OUT} Clear the filter to see the rest of the fleet.`,
      }
    : { title: 'Everything is clear', detail: `No active issues across your fleet. ${LEFT_OUT}` };
}
