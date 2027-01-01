import type { Alert, AlertStatus, Device } from '../../services/api';

/** The web's words (`alertList.status` and `severity` in its alerts.json). */
const STATUS_WORDS: Record<AlertStatus, string> = {
  active: 'Active',
  acknowledged: 'Acknowledged',
  resolved: 'Resolved',
  suppressed: 'Suppressed',
  dismissed: 'Dismissed',
};

const SEVERITY_WORDS: Record<Alert['severity'], string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  info: 'Info',
};

/**
 * The status of an alert, or null while it is not known: a chat card is built
 * from tool output that may have none, and the page must not guess "active".
 */
export function alertStatusOf(alert: Pick<Alert, 'status' | 'acknowledged'>): AlertStatus | null {
  return alert.status ?? (alert.acknowledged ? 'acknowledged' : null);
}

export function alertStatusWord(status: AlertStatus): string {
  return STATUS_WORDS[status] ?? status;
}

export function severityWord(severity: Alert['severity']): string {
  return SEVERITY_WORDS[severity] ?? String(severity);
}

/** The same statuses the server accepts each action from. */
export function canAcknowledge(status: AlertStatus | null): boolean {
  return status === 'active';
}

export function canResolve(status: AlertStatus | null): boolean {
  return status === 'active' || status === 'acknowledged' || status === 'suppressed';
}

/**
 * The alert to show: the server's copy once there is one. A name or category
 * that only the list knew is kept (the single read sends no category); a state
 * never is.
 */
export function mergeAlert(row: Alert, record: Alert | null): Alert {
  if (!record || record.id !== row.id) return row;
  return {
    ...record,
    deviceName: record.deviceName ?? (record.deviceId === row.deviceId ? row.deviceName : undefined),
    organizationName: record.organizationName ?? row.organizationName,
    category: record.category ?? row.category,
  };
}

/**
 * An action's own answer on top of what the page shows. That answer is the bare
 * alert, without the names of device, organization or people; a person's name
 * is kept only while it is still that person's action.
 */
export function applyAnswer(shown: Alert, answer: Alert): Alert {
  return {
    ...shown,
    status: answer.status,
    acknowledged: answer.acknowledged,
    acknowledgedAt: answer.acknowledgedAt,
    acknowledgedBy: answer.acknowledgedBy,
    acknowledgedByName: answer.acknowledgedBy === shown.acknowledgedBy ? shown.acknowledgedByName : undefined,
    resolvedAt: answer.resolvedAt,
    resolvedBy: answer.resolvedBy,
    resolvedByName: answer.resolvedBy === shown.resolvedBy ? shown.resolvedByName : undefined,
    resolutionNote: answer.resolutionNote,
    updatedAt: answer.updatedAt,
    metadata: { ...shown.metadata, status: answer.status },
  };
}

/** Who brought the alert into its status. The server names nobody for the rest. */
function handlerOf(alert: Alert, status: AlertStatus): { id?: string; name?: string } {
  switch (status) {
    case 'acknowledged':
      return { id: alert.acknowledgedBy, name: alert.acknowledgedByName };
    case 'resolved':
      return { id: alert.resolvedBy, name: alert.resolvedByName };
    case 'dismissed':
      return { id: alert.dismissedBy, name: alert.dismissedByName };
    default:
      return {};
  }
}

export type AlertAction = 'acknowledge' | 'resolve';

export interface ActionOutcome {
  title: string;
  message: string;
  /** The alert is in the state that was asked for, or past it. */
  settled: boolean;
}

export function actionDone(action: AlertAction): ActionOutcome {
  return action === 'acknowledge'
    ? { title: 'Acknowledged', message: 'Alert marked as acknowledged.', settled: true }
    : { title: 'Resolved', message: 'Alert marked as resolved.', settled: true };
}

/**
 * What to say after the server refused an action, or never answered. `now` is
 * the alert as read again afterwards: a colleague may have been faster, and a
 * request that timed out here may still have been carried out.
 */
export function actionRefused(
  action: AlertAction,
  now: Alert | null,
  reason: unknown,
  userId: string | null
): ActionOutcome {
  const status = now ? alertStatusOf(now) : null;
  const handled =
    status !== null && (action === 'acknowledge' ? !canAcknowledge(status) : !canResolve(status));
  if (!now || !handled) {
    return {
      title: 'Failed',
      message: reasonText(reason) ?? (action === 'acknowledge' ? 'Could not acknowledge.' : 'Could not resolve.'),
      settled: false,
    };
  }
  const { id: by, name } = handlerOf(now, status);
  const wanted = action === 'acknowledge' ? 'acknowledged' : 'resolved';
  if (status === wanted && userId !== null && by === userId) return actionDone(action);
  const word = alertStatusWord(status).toLowerCase();
  return {
    title: `Already ${word}`,
    message: name ? `${name} has ${word} this alert.` : `This alert is already ${word}.`,
    settled: true,
  };
}

/** The thunks reject with a plain text, other callers with an Error. */
function reasonText(reason: unknown): string | null {
  if (typeof reason === 'string') return reason.trim() || null;
  const message = (reason as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.trim() ? message : null;
}

/** "who · when" of a step, with only what the answer has. */
export function handledValue(name: string | undefined, when: string): string {
  return name ? `${name} · ${when}` : when;
}

/** What to say when the page's own read failed. */
export function alertReadFailure(failure: unknown): { text: string; gone: boolean } | null {
  if (!failure) return null;
  const status = (failure as { statusCode?: unknown }).statusCode;
  if (status === 404 || status === 403) {
    return { text: 'This alert is no longer available. What you see is the last known state.', gone: true };
  }
  return { text: 'Could not refresh this alert. What you see may be out of date.', gone: false };
}

/** The little an alert knows about its device; the device page reads the rest. */
export function deviceOfAlert(alert: Alert): Device | null {
  if (!alert.deviceId) return null;
  return {
    id: alert.deviceId,
    name: alert.deviceName ?? 'Device',
    status: 'unknown',
    organizationId: alert.organizationId,
    organizationName: alert.organizationName,
    createdAt: '',
    updatedAt: '',
  };
}
