/** The bulk winner lookup of a mocked featureConfigResolver, answered by that mock's per-device resolver. */
export async function resolveAutomationsForDevicesWithPolicy(deviceIds: string[]) {
  const { resolveAutomationsForDeviceWithPolicy } = await import('../../services/featureConfigResolver');
  return new Map(await Promise.all(deviceIds.map(async (id) =>
    [id, await resolveAutomationsForDeviceWithPolicy(id)] as const)));
}
