/**
 * Tenant state per device id for API unit tests. The unit-test setup
 * (`setup.ts`) replaces the device-keyed tenant read in
 * `services/tenantWorkEligibility.ts` with this map, so a device not listed
 * belongs to an active tenant and the insert paths behave as before. A test
 * sets a device to `null` (organization or partner not active) or
 * `'draining'` (offboarding) to exercise the refusal; the map is cleared
 * before every test. The removal-and-teardown allowlist and the refusal error
 * are the real ones. The real read is covered by
 * `services/tenantWorkEligibility.test.ts` and `services/tenantStatus.matrix.test.ts`.
 */
export const tenantStateByDevice = new Map<string, 'active' | 'draining' | null>();

/**
 * Every device-keyed tenant read the replaced module would have made, in
 * order (removal and teardown types make none). Cleared before every test.
 */
export const tenantReads: Array<{ deviceId: string; commandType: string }> = [];

/**
 * Devices whose tenant read fails: the replaced module rejects with this
 * error, as the real read does on a database error. Cleared before every test.
 */
export const tenantReadErrorByDevice = new Map<string, Error>();

/**
 * Automation checks (`automationTenantChecks` in tenantWorkEligibility.ts).
 * The unit-test setup builds the real checks over the reads below, which apply
 * the real tenant rule (`agentTenantStateFromStatuses`) to these statuses, so
 * only the SQL is replaced. An organization or partner not listed is active.
 * A device's state is `tenantStateByDevice` when listed there, otherwise its
 * organization's (`tenantOrgByDevice`), otherwise active. All cleared before
 * every test. The real reads are covered by
 * `services/tenantStatus.automationReaders.test.ts`.
 */
export type TenantStatusFixtureRow = {
  orgStatus?: string;
  partnerStatus?: string;
  partnerDeleted?: boolean;
  /** Soft-deleted organization: the reader finds no row and answers null. */
  orgDeleted?: boolean;
};
export const tenantStatusByOrg = new Map<string, TenantStatusFixtureRow>();
export const tenantStatusByPartner = new Map<string, { partnerStatus?: string; partnerDeleted?: boolean }>();
export const tenantOrgByDevice = new Map<string, string>();

/** Every automation tenant read, in order. */
export const automationTenantReads: Array<{ kind: 'orgs' | 'partners' | 'devices'; ids: string[] }> = [];

/** When set, every automation tenant read rejects with it, as the real reads do on a database error. */
export const automationTenantReadError: { current: Error | null } = { current: null };

type TenantState = 'active' | 'draining' | null;

async function rule() {
  const { vi } = await import('vitest');
  const actual = await vi.importActual<typeof import('../services/tenantStatus')>('../services/tenantStatus');
  return actual.agentTenantStateFromStatuses;
}

async function orgState(orgId: string): Promise<TenantState> {
  const row = tenantStatusByOrg.get(orgId) ?? {};
  if (row.orgDeleted) return null;
  return (await rule())({
    orgStatus: row.orgStatus ?? 'active',
    partnerStatus: row.partnerStatus ?? 'active',
    partnerDeletedAt: row.partnerDeleted ? new Date('2026-01-01T00:00:00Z') : null,
  });
}

function record(kind: 'orgs' | 'partners' | 'devices', ids: readonly string[]): void {
  automationTenantReads.push({ kind, ids: [...ids] });
  if (automationTenantReadError.current) throw automationTenantReadError.current;
}

export const fixtureAutomationTenantReads = {
  async orgStates(orgIds: readonly string[]): Promise<Map<string, TenantState>> {
    record('orgs', orgIds);
    const states = new Map<string, TenantState>();
    for (const id of orgIds) states.set(id, await orgState(id));
    return states;
  },
  async partnersAcceptingWork(partnerIds: readonly string[]): Promise<Map<string, boolean>> {
    record('partners', partnerIds);
    const decide = await rule();
    const accepts = new Map<string, boolean>();
    for (const id of partnerIds) {
      const row = tenantStatusByPartner.get(id) ?? {};
      accepts.set(id, decide({
        orgStatus: 'active',
        partnerStatus: row.partnerStatus ?? 'active',
        partnerDeletedAt: row.partnerDeleted ? new Date('2026-01-01T00:00:00Z') : null,
      }) === 'active');
    }
    return accepts;
  },
  async deviceStates(deviceIds: readonly string[]): Promise<Map<string, TenantState>> {
    record('devices', deviceIds);
    const states = new Map<string, TenantState>();
    for (const id of deviceIds) {
      if (tenantStateByDevice.has(id)) states.set(id, tenantStateByDevice.get(id) ?? null);
      else if (tenantOrgByDevice.has(id)) states.set(id, await orgState(tenantOrgByDevice.get(id)!));
      else states.set(id, 'active');
    }
    return states;
  },
};
