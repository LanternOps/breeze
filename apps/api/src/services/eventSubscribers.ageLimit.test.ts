import { beforeAll, expect, it, vi } from 'vitest';

vi.mock('../workers/webhookDelivery', () => ({ configureWebhookFanout: vi.fn(), handleWebhookFanoutEvent: vi.fn() }));
vi.mock('./policyAlertBridge', () => ({ handlePolicyViolationEvent: vi.fn(), handlePolicyCompliantEvent: vi.fn() }));
vi.mock('./notificationDispatcher', () => ({ handleAlertLifecycleEvent: vi.fn() }));
vi.mock('./dnsThreatAlerts', () => ({ handleDnsThreatBlockedEvent: vi.fn() }));

import { registerAllEventSubscribers } from './eventSubscribers';
import { EVENT_SUBSCRIBER_IDS } from './eventSubscriberIds';
import { _resetEventSubscriberRegistryForTests, getSubscriberById } from './eventSubscriberRegistry';

beforeAll(() => {
  _resetEventSubscriberRegistryForTests();
  registerAllEventSubscribers({} as never);
});

it('an event that is older than an hour starts no work on a device: these leave it out, and only these', () => {
  const limited = EVENT_SUBSCRIBER_IDS.filter((id) => getSubscriberById(id)?.maxEventAgeMs === 3_600_000);
  expect([...limited].sort()).toEqual([
    'ai-agent-anomaly', 'ai-agent-ticket-helpdesk', 'automation-worker', 'dns-threat-alerts', 'flow-event-trigger',
  ]);
});
