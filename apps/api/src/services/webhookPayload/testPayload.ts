import {
  alertWebhookDataV2Schema,
  isAlertV2EventType,
  type AlertV2EventType,
  type AlertWebhookDataV2,
  type AlertWebhookDataV2Partner,
} from './alertV2';
import { alertWebhookUrl } from './alertEnrichment';

/**
 * The `data` of a test delivery: the fields a real event of the chosen type
 * carries, so that a receiver built against the test also reads the event.
 *
 * Nothing in it exists. The ids are valid UUIDs that belong to no record, and
 * every sample says that it is a test: `data.test` is true, or
 * `data.details.test` where the alert contract (v2) allows no further
 * top-level field.
 */
const sampleId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DEVICE = sampleId(1);
const ALERT = sampleId(2);
const RULE = sampleId(3);
const USER = sampleId(4);
const TICKET = sampleId(5);
const ORG = sampleId(6);
const SITE = sampleId(7);
const PARTNER = sampleId(8);
const OTHER_DEVICE = sampleId(9);
const OTHER_TICKET = sampleId(10);

type Sample = (at: string, earlier: string) => Record<string, unknown>;

const alertIds = { alertId: ALERT, ruleId: RULE, deviceId: DEVICE };
const healthIncident = (at: string) => ({
  incidentId: sampleId(20),
  orgId: ORG,
  sourceKind: 'psa_ticketing',
  sourceId: sampleId(21),
  condition: 'auth_failed',
  severity: 'permanent',
  fixHref: '/integrations',
  openedAt: at,
});

const SAMPLES: Readonly<Record<string, Sample>> = {
  'device.online': () => ({ deviceId: DEVICE, hostname: 'test-device', agentVersion: '0.0.0', status: 'online' }),
  'device.offline': (_at, earlier) => ({
    deviceId: DEVICE, hostname: 'test-device', displayName: 'Test device', lastSeenAt: earlier,
  }),
  'device.reinstalled': () => ({
    deviceId: DEVICE, sourceDeviceId: OTHER_DEVICE, orgId: ORG, sourceOrgId: ORG, siteId: SITE,
    installIncarnation: 2, previousIncarnation: 1, evidenceLevel: 'hint', actorUserId: USER,
    reattachmentId: sampleId(11),
  }),
  'device.reinstall_suspected': (at) => ({
    targetDeviceId: DEVICE, reason: 'hostname', detectedAt: at, sourceParked: false,
    sourceDeviceId: OTHER_DEVICE, sourceHostname: 'test-device',
  }),
  'alert.triggered': () => ({
    ...alertIds, severity: 'medium', title: 'Test alert', message: 'This is a test from Breeze. No action is needed.',
    monitorId: null, kind: null, subjectKey: null, responsesOwner: true, owner: null, ownerKey: `device:${DEVICE}`,
  }),
  'alert.resolved': (at, earlier) => ({
    ...alertIds, resolutionNote: 'Test resolution', resolvedAt: at, resolvedBy: USER, resolutionReason: 'manual',
    triggeredAt: earlier,
  }),
  'alert.acknowledged': () => ({ ...alertIds, acknowledgedBy: USER }),
  'alert.suppressed': () => ({ ...alertIds, suppressedBy: USER, suppressedUntil: null, durationHours: null }),
  'alert.escalated': () => ({
    ...alertIds, escalationPolicyId: sampleId(12), escalationStep: 1, policyStep: 1, repeat: 0,
  }),
  'script.completed': () => ({
    executionId: sampleId(13), scriptId: sampleId(14), deviceId: DEVICE, status: 'completed', exitCode: 0,
    triggerType: 'manual', automationRunId: null,
  }),
  'ticket.created': () => ({
    ticketId: TICKET, internalNumber: 'T-0000-0001', source: 'manual', assigneeId: null, actorUserId: USER,
    actorPrincipalId: null, partnerId: PARTNER,
  }),
  'ticket.commented': () => ({
    ticketId: TICKET, commentId: sampleId(15), isPublic: true, originPrincipalKind: 'user', originPrincipalId: null,
  }),
  'ticket.status_changed': () => ({ ticketId: TICKET, from: 'new', to: 'open', statusId: null }),
  'ticket.updated': () => ({ ticketId: TICKET, changed: ['priority'] }),
  'ticket.assigned': () => ({
    ticketId: TICKET, assigneeId: USER, actorUserId: USER, actorPrincipalId: null, partnerId: PARTNER,
  }),
  'ticket.merged': () => ({
    ticketId: OTHER_TICKET, sourceTicketId: TICKET, targetTicketId: OTHER_TICKET,
    sourceInternalNumber: 'T-0000-0001', targetInternalNumber: 'T-0000-0002',
  }),
  'migration.window_closed': (at, earlier) => ({
    windowId: sampleId(16), partnerId: PARTNER, sourceLabel: 'Test migration', openedAt: earlier, endsAt: at,
    closedAt: at, closedReason: 'closed_by_admin', ticketsImported: 0, commentsImported: 0, attachmentsImported: 0,
  }),
  'integration.health_opened': (at) => ({ ...healthIncident(at), resolvedAt: null, resolution: null }),
  'integration.health_resolved': (at, earlier) => ({
    ...healthIncident(earlier), resolvedAt: at, resolution: 'recovered',
  }),
};

/** Event types that have a sample; the picker on the webhooks page offers exactly these. */
export const TEST_PAYLOAD_EVENT_TYPES: readonly string[] = Object.keys(SAMPLES);

const V2_KEYS = new Set(Object.keys(alertWebhookDataV2Schema.shape));
const V2_STATUS: Record<AlertV2EventType, AlertWebhookDataV2['status']> = {
  'alert.triggered': 'active',
  'alert.escalated': 'active',
  'alert.acknowledged': 'acknowledged',
  'alert.resolved': 'resolved',
  'alert.suppressed': 'suppressed',
};

function alertDataV2(eventType: AlertV2EventType, raw: Record<string, unknown>, at: string, earlier: string): AlertWebhookDataV2 {
  return alertWebhookDataV2Schema.parse({
    alertId: ALERT, ruleId: RULE, monitorId: null, deviceId: DEVICE, episodeId: null,
    owner: { kind: 'device', ref: DEVICE }, ownerKind: 'device', ownerLabel: 'Test device', subjectName: 'Test device',
    status: V2_STATUS[eventType], severity: 'medium', title: 'Test alert',
    message: 'This is a test from Breeze. No action is needed.',
    triggeredAt: earlier,
    acknowledgedAt: eventType === 'alert.acknowledged' ? at : null,
    resolvedAt: eventType === 'alert.resolved' ? at : null,
    deviceHostname: 'test-device', siteId: SITE, siteName: 'Test site', orgName: 'Test organization',
    // No alert has this id: the link opens the list, not a page that cannot be found.
    alertUrl: alertWebhookUrl(''),
    externalTickets: [], acknowledgedByPrincipalId: null, resolvedByPrincipalId: null, enrichmentIncomplete: false,
    subjectKey: null,
    resolutionNote: raw.resolutionNote ?? null, resolvedBy: raw.resolvedBy ?? null,
    resolutionReason: raw.resolutionReason ?? null, acknowledgedBy: raw.acknowledgedBy ?? null,
    suppressedBy: raw.suppressedBy ?? null, suppressedUntil: null,
    responsesOwner: raw.responsesOwner ?? null, kind: null, source: null,
    // As for a real event: what the event carries beyond the contract, and `owner`.
    details: { ...Object.fromEntries(Object.entries(raw).filter(([key]) => !V2_KEYS.has(key) || key === 'owner')), test: true },
  });
}

/** Null for an event type without a sample, for example a type saved by an older version. */
export function buildWebhookTestData(input: {
  eventType: string;
  version: 1 | 2;
  /** A webhook of the partner also receives the external ids of the organization. */
  partnerOwned: boolean;
  now: Date;
}): Record<string, unknown> | AlertWebhookDataV2 | AlertWebhookDataV2Partner | null {
  const sample = Object.hasOwn(SAMPLES, input.eventType) ? SAMPLES[input.eventType] : undefined;
  if (!sample) return null;
  const at = input.now.toISOString();
  const earlier = new Date(input.now.getTime() - 10 * 60_000).toISOString();
  const raw = sample(at, earlier);
  if (input.version === 2 && isAlertV2EventType(input.eventType)) {
    const data = alertDataV2(input.eventType, raw, at, earlier);
    return input.partnerOwned ? { ...data, orgExternalIds: [] } : data;
  }
  return { ...raw, test: true };
}
