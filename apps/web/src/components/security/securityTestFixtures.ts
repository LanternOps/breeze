import type { DeviceFactsAnswer, DeviceListCountsRequest, DeviceListSecurityStatusProjection, FilterCondition } from '@breeze/shared';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { json } from '../devices/list/deviceListTestKit';

/** A `securityStatus` projection value for tests: a protected, encrypted, compliant Windows device. */
export function securityStatusFixture(
  over: Partial<DeviceListSecurityStatusProjection> = {},
): DeviceListSecurityStatusProjection {
  return {
    reported: true,
    provider: { id: 'windows_defender', name: 'Microsoft Defender', vendor: 'Microsoft' },
    providerVersion: null,
    definitionsVersion: null,
    definitionsUpdatedAt: null,
    realTimeProtection: true,
    threatsDetected: 0,
    lastScanAt: null,
    lastScanType: null,
    status: 'protected',
    antivirusStatus: 'protected',
    riskLevel: 'low',
    gatekeeperEnabled: null,
    firewallEnabled: true,
    encryptionStatus: 'encrypted',
    encryptionMethod: 'bitlocker',
    encryptionVolumes: [],
    recoveryKeyEscrowed: true,
    passwordPolicyCompliant: true,
    passwordPolicyChecks: [],
    localAccounts: 0,
    adminAccounts: 0,
    ...over,
  };
}

/** A device that never sent a security report (#13852): every report value null, the escrow value the keys'. */
export function notReportedFixture(recoveryKeyEscrowed = false): DeviceListSecurityStatusProjection {
  return {
    reported: false, provider: null, providerVersion: null, definitionsVersion: null, definitionsUpdatedAt: null,
    realTimeProtection: null, threatsDetected: null, lastScanAt: null, lastScanType: null, status: null, antivirusStatus: null, riskLevel: null,
    gatekeeperEnabled: null, firewallEnabled: null, encryptionStatus: null, encryptionMethod: null, encryptionVolumes: null,
    recoveryKeyEscrowed, passwordPolicyCompliant: null, passwordPolicyChecks: null, localAccounts: null, adminAccounts: null,
  };
}

export const COUNTS_URL = '/devices/query/counts';

/** A counts request as the page sent it. */
export type CountsCall = Omit<DeviceListCountsRequest, 'counts'> & { counts: Array<{ key: string; filter?: { operator: string; conditions: FilterCondition[] } }> };

/**
 * Answers `POST /devices/query/counts` with each count by its key, or, for a
 * provider count, by `provider:<id>`; a count not named is 0.
 */
export function countsAnswer(byKey: Record<string, number>) {
  return (url: string, body: unknown): Response | undefined => {
    if (url !== COUNTS_URL) return undefined;
    const counts = Object.fromEntries((body as CountsCall).counts.map((count) => {
      const condition = count.filter?.conditions[0];
      const name = condition?.field === 'securityStatus.provider' ? `provider:${String(condition.value)}` : count.key;
      return [count.key, byKey[name] ?? 0];
    }));
    return json({ counts, evaluatedAt: new Date(0).toISOString() });
  };
}

/** The counts requests the page sent. */
export const countsCalls = (server: { calls: Array<{ url: string; body: unknown }> }): CountsCall[] =>
  server.calls.filter((call) => call.url === COUNTS_URL).map((call) => call.body as CountsCall);

/** Every security field a list that reads the report can be filtered by: the shared facts and the web's page fields. */
export const SECURITY_FILTER_KEYS = [
  'reported', 'provider', 'antivirusStatus', 'realTimeProtection', 'firewallEnabled', 'threatsDetected', 'recoveryKeyEscrowed',
  'encryptionStatus', 'encryptionMethod', 'passwordPolicyCompliant', 'localAccounts', 'adminAccounts',
].map((name) => `securityStatus.${name}`);

/** `GET /devices/query/fields`: which device facts the server names (#15690). An older server answers 404. */
export const FACTS_URL = '/devices/query/fields';
const SECURITY_NAMED: DeviceFactsAnswer = {
  families: { security: { list: true, group: false } },
  searchAlso: [],
  limits: { projections: 3, exportProjectionColumns: 24, classAllSort: false },
};
export const factsNamed = (url: string): Response | undefined => (url === FACTS_URL ? json(SECURITY_NAMED) : undefined);
export const factsNotFound = (url: string): Response | undefined => (url === FACTS_URL ? json({ error: 'not found' }, 404) : undefined);

/** The hash of a list link that somebody kept. */
export const filterHash = (...conditions: FilterCondition[]): string => `#filters=${encodeListFilter({ operator: 'AND', conditions })}`;

/** The whole request of a security page's list for a kept link, as it was before the pages shared their columns. */
export const listRequest = (over: Record<string, unknown> = {}) => ({
  scope: {}, class: 'agent', page: 1, pageSize: 50, include: [{ name: 'securityStatus', args: {} }], ...over,
});
