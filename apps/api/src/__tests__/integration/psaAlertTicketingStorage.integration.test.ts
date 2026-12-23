/** Real database predicates for W08 admission, retry selection and board scope. */
import './setup';
import { describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, withDbAccessContext } from '../../db';
import { alerts, monitorDefinitions, organizationExternalLinks, partners, psaConnections, psaTicketMappings } from '../../db/schema';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { encryptCredentials } from '../../services/psa/credentials';
import { psaInstanceKey } from '../../services/psaAlertTicketing/config';
import { activeTargets, dueMappings, insertAdmission, loadAdmission } from '../../services/psaAlertTicketing/storage';
import { psaTicketingSource } from '../../services/connectionHealth/sources/psaTicketing';
import { executeTicketing, type TicketingDeps } from '../../services/psaAlertTicketing/execution';
import { claimTicketing, loadTicketingContext, saveTicketing } from '../../services/psaAlertTicketing/workerStorage';

const system = <T>(fn: () => Promise<T>) => withDbAccessContext({ scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null }, fn);
async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const credentials = { baseUrl: 'https://example-psa.test', companyId: 'example', publicKey: 'public', privateKey: 'private' };
  const config = { enabled: true, boardId: 1, openStatusId: 2, closedStatusId: 3,
    companyLinksConfirmedFor: psaInstanceKey('connectwise', credentials) };
  const [connection] = await system(() => db.insert(psaConnections).values({
    name: 'Example PSA', provider: 'connectwise', partnerId: partner.id,
    credentials: encryptCredentials(credentials), alertTicketingRev: 1,
    alertTicketingEnabledAt: new Date(), alertTicketing: config,
  }).returning());
  await system(() => db.update(partners).set({ serviceManagementMode: 'external',
    serviceManagementPsaConnectionId: connection!.id }).where(eq(partners.id, partner.id)));
  const addAlert = async (monitorId?: string) => {
    const [row] = await system(() => db.insert(alerts).values({ orgId: org.id, deviceId: device.id,
      severity: 'high', title: 'Example alert', monitorId }).returning());
    return row!;
  };
  return { partner, org, device, connection: connection!, config, addAlert };
}

describe('W08 ticketing database recovery predicates', () => {
  it('rearms skipped company mappings only after a company link arrives', async () => {
    const f = await fixture();
    const alert = await f.addAlert();
    const [mapping] = await system(() => db.insert(psaTicketMappings).values({ connectionId: f.connection.id,
      alertId: alert.id, deviceId: f.device.id, createState: 'skipped_no_company' }).returning());
    expect(await dueMappings(new Date())).not.toContain(mapping!.id);
    await system(() => db.insert(organizationExternalLinks).values({ orgId: f.org.id, partnerId: f.partner.id,
      system: 'connectwise', externalId: 'example-company' }));
    expect(await dueMappings(new Date())).toContain(mapping!.id);
    const [saved] = await system(() => db.select().from(psaTicketMappings).where(eq(psaTicketMappings.id, mapping!.id)));
    expect(saved!.createState).toBe('never_attempted');
  });

  describe('a connection that somebody paused', () => {
    const setStatus = (id: string, status: string) =>
      system(() => db.update(psaConnections).set({ settings: { status } }).where(eq(psaConnections.id, id)));
    const read = async (id: string) =>
      (await system(() => db.select().from(psaTicketMappings).where(eq(psaTicketMappings.id, id))))[0]!;
    const hour = 3600000;
    async function waiting(f: Awaited<ReturnType<typeof fixture>>) {
      const alert = await f.addAlert();
      const [row] = await system(() => db.insert(psaTicketMappings).values({ connectionId: f.connection.id,
        alertId: alert.id, deviceId: f.device.id, createState: 'never_attempted', lastError: 'redis_unavailable',
        lastErrorClass: 'transient', deadlineAt: new Date(Date.now() + hour),
        createSnapshot: { operationAttempts: { create: 3 }, createAnywayUsed: true } as never }).returning());
      return row!.id;
    }

    it('Resume gives its waiting rows a new deadline and makes them due, once', async () => {
      const f = await fixture();
      const id = await waiting(f);
      await setStatus(f.connection.id, 'paused');
      expect(await dueMappings(new Date())).not.toContain(id);
      // The pause outlasts the deadline.
      await system(() => db.update(psaTicketMappings).set({ deadlineAt: new Date(Date.now() - 48 * hour),
        nextAttemptAt: new Date(Date.now() + hour) }).where(eq(psaTicketMappings.id, id)));
      await setStatus(f.connection.id, 'active');
      // The real time of the tick, taken before the statement that makes the row due.
      expect(await dueMappings(new Date())).toContain(id);
      const saved = await read(id);
      expect(saved.deadlineAt!.getTime()).toBeGreaterThan(Date.now() + 23 * hour);
      expect(saved).toMatchObject({ createState: 'never_attempted', lastError: null, lastErrorClass: null,
        createSnapshot: { createAnywayUsed: true } });
      expect(saved.createSnapshot).not.toHaveProperty('operationAttempts');
      await dueMappings(new Date());
      expect((await read(id)).deadlineAt).toEqual(saved.deadlineAt);
    });

    it.each([
      ['another partner setting', async (f: Awaited<ReturnType<typeof fixture>>, off: boolean) => {
        await db.update(partners).set({ serviceManagementMode: off ? 'native' : 'external',
          serviceManagementPsaConnectionId: off ? null : f.connection.id }).where(eq(partners.id, f.partner.id));
      }],
      ['credentials that cannot be read', async (f: Awaited<ReturnType<typeof fixture>>, off: boolean) => {
        await db.update(psaConnections).set({ credentials: off ? encryptCredentials(null as never) : f.connection.credentials })
          .where(eq(psaConnections.id, f.connection.id));
      }],
    ] as const)('makes one ticket after a pause longer than the deadline, when a wake first meets %s', async (_name, inactive) => {
      const f = await fixture();
      await system(() => db.insert(organizationExternalLinks).values({ orgId: f.org.id, partnerId: f.partner.id,
        system: 'connectwise', externalId: 'example-company' }));
      const id = await waiting(f);
      await setStatus(f.connection.id, 'paused');
      await dueMappings(new Date());
      await system(() => db.update(psaTicketMappings).set({ deadlineAt: new Date(Date.now() - 48 * hour) })
        .where(eq(psaTicketMappings.id, id)));

      const createAlertTicket = vi.fn(async () => ({ ticketId: '10', ticketNumber: '10', externalUrl: null }));
      const deps: TicketingDeps = {
        load: async (mappingId) => {
          const context = await loadTicketingContext(mappingId);
          return context && { ...context, adapter: { createAlertTicket } as never };
        },
        claim: claimTicketing, save: saveTicketing, pause: async () => {}, wake: async () => {}, report: vi.fn(),
      };
      // Resume, and a wake before the next sweep.
      await system(() => inactive(f, true));
      await setStatus(f.connection.id, 'active');
      await executeTicketing(id, deps);
      expect(createAlertTicket).not.toHaveBeenCalled();
      expect((await read(id)).lastError).not.toBe('connection_inactive:connection_paused');

      await system(() => inactive(f, false));
      await system(() => db.update(psaTicketMappings).set({ nextAttemptAt: null }).where(eq(psaTicketMappings.id, id)));
      expect(await dueMappings(new Date())).toContain(id);
      await executeTicketing(id, deps);
      await executeTicketing(id, deps);
      expect(createAlertTicket).toHaveBeenCalledTimes(1);
      expect(await read(id)).toMatchObject({ createState: 'created', externalTicketId: '10' });
    });

    it('does not touch the deadline of a connection that was not paused', async () => {
      const f = await fixture();
      const id = await waiting(f);
      const before = await read(id);
      expect(await dueMappings(new Date())).toContain(id);
      expect((await read(id))).toMatchObject({ deadlineAt: before.deadlineAt, lastError: 'redis_unavailable' });
    });

    it('is no delivery fault in Connection health while its rows wait', async () => {
      const f = await fixture();
      await waiting(f);
      const broken = async () => (await system(() => db.execute<{ id: string }>(psaTicketingSource.brokenQuery(new Date()))))
        .map((row) => row.id);
      expect(await broken()).toContain(f.connection.id);
      await setStatus(f.connection.id, 'paused');
      await dueMappings(new Date());
      expect(await broken()).not.toContain(f.connection.id);
    });
  });

  it('selects created tickets for resolved alerts but excludes closed tickets', async () => {
    const f = await fixture();
    const pendingAlert = await f.addAlert();
    const closedAlert = await f.addAlert();
    await system(() => db.update(alerts).set({ status: 'resolved', resolvedAt: new Date() }).where(eq(alerts.orgId, f.org.id)));
    const mappings = await system(() => db.insert(psaTicketMappings).values([
      { connectionId: f.connection.id, alertId: pendingAlert.id, createState: 'created', externalTicketId: 'open', closeState: 'none' },
      { connectionId: f.connection.id, alertId: closedAlert.id, createState: 'created', externalTicketId: 'closed', closeState: 'closed' },
    ]).returning());
    const due = await dueMappings(new Date());
    expect(due).toContain(mappings[0]!.id);
    expect(due).not.toContain(mappings[1]!.id);
  });

  it('uses the partner monitor board override and rejects a monitor belonging to another org', async () => {
    const f = await fixture();
    const otherOrg = await createOrganization({ partnerId: f.partner.id });
    const monitors = await system(() => db.insert(monitorDefinitions).values([
      { partnerId: f.partner.id, name: 'Partner monitor', kind: 'cpu', severity: 'high', condition: {}, psaBoardId: 42 },
      { orgId: otherOrg.id, name: 'Other org monitor', kind: 'cpu', severity: 'high', condition: {}, psaBoardId: 99 },
    ]).returning());
    for (const [index, boardId] of [[0, 42], [1, 1]] as const) {
      const alert = await f.addAlert(monitors[index]!.id);
      const loaded = await loadAdmission(alert.id);
      expect(loaded).not.toBeNull();
      const mappingId = await insertAdmission(loaded!.alert, loaded!.target, 'auto');
      expect(typeof mappingId).toBe('string');
      const context = await loadTicketingContext(mappingId!);
      expect(context!.snapshot.input.boardId).toBe(boardId);
    }
  });

  it.each(['disabled', 'different_binding', 'revision_changed'] as const)('rejects stale admission at the database boundary: %s', async (kind) => {
    const f = await fixture();
    const alert = await f.addAlert();
    const loaded = await loadAdmission(alert.id);
    expect(loaded).not.toBeNull();
    if (kind === 'disabled') {
      await system(() => db.update(psaConnections).set({ alertTicketing: { ...f.config, enabled: false } }).where(eq(psaConnections.id, f.connection.id)));
    } else if (kind === 'different_binding') {
      const [other] = await system(() => db.insert(psaConnections).values({ name: 'Other PSA', provider: 'connectwise',
        partnerId: f.partner.id, credentials: f.connection.credentials }).returning());
      await system(() => db.update(partners).set({ serviceManagementPsaConnectionId: other!.id }).where(eq(partners.id, f.partner.id)));
    } else {
      await system(() => db.update(psaConnections).set({ alertTicketingRev: 2 }).where(eq(psaConnections.id, f.connection.id)));
    }
    expect(await insertAdmission(loaded!.alert, loaded!.target, 'auto')).toBe('inactive');
    if (kind !== 'revision_changed') {
      expect(await loadAdmission(alert.id)).toBeNull();
      expect((await activeTargets()).map(target => target.connectionId)).not.toContain(f.connection.id);
    }
    expect(await system(() => db.select().from(psaTicketMappings).where(eq(psaTicketMappings.alertId, alert.id)))).toEqual([]);
  });
});
