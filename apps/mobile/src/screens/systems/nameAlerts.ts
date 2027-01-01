import type { Alert, Device } from '../../services/api';

/**
 * The inbox sends an alert with the id of its organization and the host name of
 * its device. The names people know stand in the lists this screen has loaded
 * anyway; an alert keeps what it has where those lists do not have it.
 */
export function nameAlerts(
  alerts: readonly Alert[],
  orgs: ReadonlyArray<{ id: string; name: string }>,
  devices: readonly Device[]
): Alert[] {
  const deviceById = new Map(devices.map((d) => [d.id, d]));
  const orgNames = new Map<string, string>();
  for (const d of devices) {
    if (d.organizationId && d.organizationName) orgNames.set(d.organizationId, d.organizationName);
  }
  for (const org of orgs) orgNames.set(org.id, org.name);
  return alerts.map((alert) => ({
    ...alert,
    organizationName:
      (alert.organizationId ? orgNames.get(alert.organizationId) : undefined) ?? alert.organizationName,
    deviceName: (alert.deviceId ? deviceById.get(alert.deviceId)?.name : undefined) ?? alert.deviceName,
  }));
}
