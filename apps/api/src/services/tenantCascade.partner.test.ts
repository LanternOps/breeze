import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

const execMock = vi.fn();
const cascadeDeleteOrgMock = vi.fn();

vi.mock('../db', () => ({
  db: {
    execute: (...a: unknown[]) => execMock(...a),
    // releaseSendingDomainsForPartner (spec 2026-09-17 §3.5) runs first in
    // cascadeDeletePartner and reads partner_sending_domains through the query
    // builder rather than db.execute. No rows here, so it is a no-op and the
    // execMock call ORDER this suite asserts is unchanged; its own behaviour is
    // covered by emailDomains/domainRelease.test.ts and the live-Postgres
    // partnerSendingDomainsRls.integration.test.ts.
    select: () => ({ from: () => ({ where: async () => [] }) }),
  },
  withSystemDbAccessContext: (fn: () => Promise<unknown>) => fn(),
  getCurrentDbAccessContext: () => undefined,
}));
vi.mock('./auditService', () => ({ createAuditLog: vi.fn() }));

describe('cascadeDeletePartner', () => {
  let mod: typeof import('./tenantCascade');
  beforeAll(async () => {
    mod = await import('./tenantCascade');
  }, 60_000);

  beforeEach(() => {
    execMock.mockReset();
    cascadeDeleteOrgMock.mockReset();
  });

  it('cascades each child org, sweeps partner-axis tables, then deletes the partner row', async () => {
    // cascadeDeletePartner now reads `.totalRowsDeleted` off each org's stats.
    cascadeDeleteOrgMock.mockResolvedValue({ totalRowsDeleted: 0 });
    vi.spyOn(mod, 'cascadeDeleteOrg').mockImplementation(cascadeDeleteOrgMock);
    vi.spyOn(mod, 'topologicalCascadeOrder').mockResolvedValue(['scripts', 'users']);

    execMock
      .mockResolvedValueOnce([{ id: 'org-1' }])
      // Service Management un-wire (#5075 W04): the partner's own row holds an
      // ON DELETE RESTRICT FK into a partner-wide psa_connections row that the
      // sweep below deletes, so the binding must be released first.
      .mockResolvedValueOnce([])
      // FK-child pre-clears, in list order: user_sso_identities and
      // sso_sessions (#2195), then psa_ticket_mappings (epic #2135 — it has no
      // partner_id column, so the sweep below cannot reach it, yet its
      // connection_id FK into psa_connections is NO ACTION).
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      // Software chain pre-clears (#3600): deployment_results then
      // software_deployments. Object/version/catalog deletion is deferred to
      // the software_catalog sweep transaction so its parent lock is not
      // released between inventory and deletion.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      // #10521 W1: partner-group assignment, log and membership pre-clears, and
      // the feature links of the partner's own policies.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ table_name: 'scripts' }, { table_name: 'users' }])
      .mockResolvedValue([]);

    await mod.cascadeDeletePartner('partner-1', 'synthetic-test-cleanup');

    expect(cascadeDeleteOrgMock).toHaveBeenCalledWith('org-1', 'synthetic-test-cleanup');
    const lastCall = execMock.mock.calls.at(-1)![0];
    expect(JSON.stringify(lastCall)).toContain('partners');

    // topo sort received the discovered partner tables
    expect(mod.topologicalCascadeOrder).toHaveBeenCalledWith(['scripts', 'users']);

    const calls = execMock.mock.calls.map((c) => JSON.stringify(c[0]));

    // SSO FK children with no partner_id column are pre-cleared BEFORE the
    // partner-axis sweep (#2195) — without this, a canary partner that
    // exercised SSO fails the sweep on sso_providers/users FK violations.
    const identityClearIdx = calls.findIndex((c) => c.includes('user_sso_identities'));
    const sessionsClearIdx = calls.findIndex((c) => c.includes('sso_sessions'));
    const firstSweepIdx = calls.findIndex((c) => c.includes('scripts'));
    expect(identityClearIdx).toBeGreaterThan(-1);
    expect(sessionsClearIdx).toBeGreaterThan(-1);
    expect(firstSweepIdx).toBeGreaterThan(-1);
    expect(identityClearIdx).toBeLessThan(firstSweepIdx);
    expect(sessionsClearIdx).toBeLessThan(firstSweepIdx);

    // psa_ticket_mappings (epic #2135): same shape — no partner_id column, so
    // it MUST be pre-cleared before `DELETE FROM psa_connections WHERE
    // partner_id = ...` or the sweep aborts with 23503.
    const psaClearIdx = calls.findIndex((c) => c.includes('psa_ticket_mappings'));
    expect(psaClearIdx).toBeGreaterThan(-1);
    expect(psaClearIdx).toBeLessThan(firstSweepIdx);

    // Software chain (#3600): same no-tenancy-column shape, and the three
    // pre-clears are order-dependent among themselves as well as being before
    // the sweep. Markers are DELETE-prefixed because every one of these
    // statements NAMES the other two tables in its subqueries.
    const resultsIdx = calls.findIndex((c) => c.includes('DELETE FROM deployment_results'));
    const deploymentsIdx = calls.findIndex((c) => c.includes('DELETE FROM software_deployments'));
    expect(resultsIdx).toBeGreaterThan(-1);
    expect(deploymentsIdx).toBeGreaterThan(resultsIdx);
    expect(deploymentsIdx).toBeLessThan(firstSweepIdx);

    // Service Management un-wire (#5075 W04): the partner row's RESTRICT FK
    // into psa_connections is released BEFORE the sweep deletes the
    // partner-wide connection it points at, and both columns move together
    // (partners_service_management_connection_chk is a biconditional).
    const unwireIdx = calls.findIndex((c) => c.includes('UPDATE partners'));
    expect(unwireIdx).toBeGreaterThan(-1);
    expect(unwireIdx).toBeLessThan(firstSweepIdx);
    expect(calls[unwireIdx]).toContain('service_management_mode');
    expect(calls[unwireIdx]).toContain('service_management_psa_connection_id');
    // The forced un-wire must NOT touch the billing master switch (spec §3.12/§9.2).
    expect(calls[unwireIdx]).not.toContain('billing_enabled');

    // Feature links have no partner_id, and triggers refuse to delete what a
    // link still names: they go before the sweep.
    const linksIdx = calls.findIndex((c) => c.includes('DELETE FROM config_policy_feature_links'));
    expect(linksIdx).toBeGreaterThan(-1);
    expect(linksIdx).toBeLessThan(firstSweepIdx);

    // exactly one partners delete, and it is the LAST execute() call
    expect(calls.filter((c) => c.includes('DELETE FROM partners')).length).toBe(1);
    expect(lastCall && JSON.stringify(lastCall)).toContain('DELETE FROM partners');

    // audit event emitted with the right action and details shape
    const { createAuditLog } = await import('./auditService');
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'test.synthetic_partner.purged',
        details: expect.objectContaining({ orgsDeleted: 1 }),
      }),
    );
  });

  it("pre-clears assignments, memberships and logs of the partner's groups", async () => {
    vi.spyOn(mod, 'topologicalCascadeOrder').mockResolvedValue(['device_groups']);
    execMock.mockImplementation(async (statement) => {
      const rendered = JSON.stringify(statement);
      return rendered.includes('information_schema.columns')
        ? [{ table_name: 'device_groups' }]
        : [];
    });
    await mod.cascadeDeletePartner('partner-1', 'synthetic-test-cleanup');
    const calls = execMock.mock.calls.map((call) => JSON.stringify(call[0]));
    const assignments = calls.findIndex((call) => call.includes('DELETE FROM config_policy_assignments'));
    const logs = calls.findIndex((call) => call.includes('DELETE FROM group_membership_log'));
    const memberships = calls.findIndex((call) => call.includes('DELETE FROM device_group_memberships'));
    const sweep = calls.findIndex((call) => call.includes('information_schema.columns'));
    expect(assignments).toBeGreaterThan(-1);
    expect(logs).toBeGreaterThan(assignments);
    expect(memberships).toBeGreaterThan(logs);
    expect(sweep).toBeGreaterThan(memberships);
    expect(calls[assignments]).toContain("level = 'device_group'");
    expect(calls[assignments]).toContain('target_id IN (SELECT id FROM device_groups WHERE partner_id = ');
    for (const index of [logs, memberships]) {
      expect(calls[index]).toContain('group_id IN (SELECT id FROM device_groups WHERE partner_id = ');
    }
    for (const index of [assignments, logs, memberships]) expect(calls[index]).toContain('partner-1');
  });
});
