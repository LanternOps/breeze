import type { EventType } from './eventBus';

/**
 * Vendor events about one computer. Their `deviceId` is null when that computer
 * is not a Breeze device, or is not linked to one yet.
 *
 * An event automation runs on the device of its event. When one of these names
 * none, it starts no run, like an alert without a device: the target says which
 * devices may start the automation, not what to run on in place of the computer.
 *
 * An event with no computer of its own, such as `edr.tenant_stale`, stays out.
 * Add a new event type here when its `deviceId` can be null.
 */
const DEVICE_SUBJECT_EVENT_TYPES: ReadonlySet<string> = new Set([
  's1.threat_detected',
  's1.device_isolated',
  's1.threat_action_completed',
  'huntress.incident_created',
  'huntress.incident_updated',
  'huntress.agent_offline',
  'edr.detection_detected',
  'edr.detection_escalated',
  'edr.endpoint_unhealthy',
  'edr.endpoint_recovered',
  'backup.provider_device_unhealthy',
  'backup.provider_device_recovered',
  'dns.threat.blocked',
] satisfies EventType[]);

export function isDeviceSubjectEvent(eventType: string): boolean {
  return DEVICE_SUBJECT_EVENT_TYPES.has(eventType);
}
