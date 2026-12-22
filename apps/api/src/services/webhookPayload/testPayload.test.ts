import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../db', () => ({ db: {} }));

import { ALERT_V2_EVENT_TYPES, alertWebhookDataV2PartnerSchema, alertWebhookDataV2Schema } from './alertV2';
import { TEST_PAYLOAD_EVENT_TYPES, buildWebhookTestData } from './testPayload';

const now = new Date('2026-01-02T03:04:05.000Z');
const build = (eventType: string, version: 1 | 2 = 1, partnerOwned = false) =>
  buildWebhookTestData({ eventType, version, partnerOwned, now }) as Record<string, unknown>;

// The keys of `data`, read from the publisher of each event.
const KEYS: Record<string, string[]> = {
  'device.online': ['deviceId', 'hostname', 'agentVersion', 'status'],
  'device.offline': ['deviceId', 'hostname', 'displayName', 'lastSeenAt'],
  'alert.triggered': ['alertId', 'ruleId', 'deviceId', 'severity', 'title', 'message', 'monitorId', 'kind', 'subjectKey', 'responsesOwner', 'owner', 'ownerKey'],
  'alert.acknowledged': ['alertId', 'ruleId', 'deviceId', 'acknowledgedBy'],
  'script.completed': ['executionId', 'scriptId', 'deviceId', 'status', 'exitCode', 'triggerType', 'automationRunId'],
  'ticket.created': ['ticketId', 'internalNumber', 'source', 'assigneeId', 'actorUserId', 'actorPrincipalId', 'partnerId'],
  'ticket.status_changed': ['ticketId', 'from', 'to', 'statusId'],
  'ticket.merged': ['ticketId', 'sourceTicketId', 'targetTicketId', 'sourceInternalNumber', 'targetInternalNumber'],
  'integration.health_opened': ['incidentId', 'orgId', 'sourceKind', 'sourceId', 'condition', 'severity', 'fixHref', 'openedAt', 'resolvedAt', 'resolution'],
};

describe('buildWebhookTestData', () => {
  it.each(Object.entries(KEYS))('%s has the fields of the real event and is marked as a test', (eventType, keys) => {
    for (const version of [1, 2] as const) {
      if (version === 2 && eventType.startsWith('alert.')) continue;
      const data = build(eventType, version);
      expect(Object.keys(data).sort()).toEqual([...keys, 'test'].sort());
      expect(data.test).toBe(true);
    }
  });

  it.each(ALERT_V2_EVENT_TYPES)('%s keeps the v2 alert contract, and says in the details that it is a test', (eventType) => {
    const org = build(eventType, 2);
    expect(alertWebhookDataV2Schema.safeParse(org).success).toBe(true);
    expect((org.details as Record<string, unknown>).test).toBe(true);
    const partner = build(eventType, 2, true);
    expect(alertWebhookDataV2PartnerSchema.safeParse(partner).success).toBe(true);
    expect(partner.orgExternalIds).toEqual([]);
  });

  it('gives each alert event its own state in v2', () => {
    expect(ALERT_V2_EVENT_TYPES.map((type) => build(type, 2).status))
      .toEqual(['active', 'acknowledged', 'resolved', 'suppressed', 'active']);
    expect(build('alert.resolved', 2)).toMatchObject({ resolvedAt: now.toISOString(), resolutionNote: 'Test resolution' });
  });

  it('has a sample for every event the page offers', () => {
    const form = readFileSync(resolve(process.cwd(), '../web/src/components/webhooks/WebhookForm.tsx'), 'utf8');
    const catalog = form.slice(form.indexOf('export const webhookEventOptions'), form.indexOf('];'));
    const offered = [...catalog.matchAll(/\{ value: '([^']+)'/g)].map((match) => match[1]);
    expect(offered.length).toBeGreaterThan(10);
    expect([...TEST_PAYLOAD_EVENT_TYPES].sort()).toEqual([...offered].sort());
  });

  it('has none for an event it does not know', () => {
    expect(build('policy.violation')).toBeNull();
    expect(build('toString')).toBeNull();
  });
});
