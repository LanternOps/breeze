import './setup';
import { randomUUID } from 'node:crypto';
import { isPgUniqueViolation, pgErrorCode, pgErrorConstraint } from '@breeze/shared/pgErrors';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { db, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deleteDeviceCascade } from '../../services/deviceDeletion';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { uniqueInternalNumber } from '../../services/inboundEmail/fixtureNumbering';
import { executeOrgMerge } from '../../services/orgMerge';
import { mergeTickets } from '../../services/ticketMerge';
import { moveTicketOrg, type TicketActor } from '../../services/ticketService';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { getTestDb } from './setup';

async function seed() {
  const partner = await createPartner();
  const source = await createOrganization({ partnerId: partner.id });
  const target = await createOrganization({ partnerId: partner.id });
  const sourceSite = await createSite({ orgId: source.id });
  const targetSite = await createSite({ orgId: target.id });
  const device = await createDevice({ orgId: source.id, siteId: sourceSite.id });
  const [binding] = await getTestDb().execute<{ agent_id: string; ownership_epoch: number }>(sql`
    SELECT agent_id, ownership_epoch FROM devices WHERE id = ${device.id}
  `);
  const user = await createUser({ partnerId: partner.id, withMembership: true });
  const actor: TicketActor = { kind: 'user', userId: user.id, name: user.name };
  return {
    partnerId: partner.id, sourceOrg: source.id, targetOrg: target.id, targetSite: targetSite.id,
    deviceId: device.id, agentId: binding!.agent_id, epoch: binding!.ownership_epoch, userId: user.id, actor,
  };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

async function createTicket(f: Fixture, source: 'assist' | 'manual' = 'assist') {
  const ticketId = randomUUID();
  await getTestDb().execute(sql`
    INSERT INTO tickets (id, org_id, partner_id, device_id, subject, source, ticket_number, internal_number)
    VALUES (${ticketId}, ${f.sourceOrg}, ${f.partnerId}, ${f.deviceId}, 'Printer offline', ${source},
            ${`REQ-${ticketId.slice(0, 8)}`}, ${uniqueInternalNumber()})
  `);
  return ticketId;
}

async function createRequest(f: Fixture, { nonce = randomUUID(), epoch = f.epoch, ownerKind = 'windows_sid' } = {}) {
  const ticketId = await createTicket(f);
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO assist_requests
      (org_id, ticket_id, origin_device_id, origin_agent_id, origin_ownership_epoch,
       owner_key, owner_kind, entry_point, client_nonce)
    VALUES (${f.sourceOrg}, ${ticketId}, ${f.deviceId}, ${f.agentId}, ${epoch},
            'win:S-1-5-21-101', ${ownerKind}, 'form', ${nonce})
    RETURNING id
  `);
  return { id: row!.id, ticketId };
}

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: null };
}

async function expectMovedRequest(f: Fixture, id: string) {
  const [row] = await getTestDb().execute(sql`
    SELECT r.org_id, t.org_id AS ticket_org, r.origin_device_id, r.origin_agent_id, r.origin_ownership_epoch
    FROM assist_requests r JOIN tickets t ON t.id = r.ticket_id WHERE r.id = ${id}
  `);
  expect(row).toEqual({
    org_id: f.targetOrg, ticket_org: f.targetOrg, origin_device_id: f.deviceId,
    origin_agent_id: f.agentId, origin_ownership_epoch: f.epoch,
  });
}

function moveDevice(f: Fixture) {
  return withSystemDbAccessContext(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
    deviceId: f.deviceId, sourceOrgId: f.sourceOrg, targetOrgId: f.targetOrg, targetSiteId: f.targetSite,
    targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
    actor: { userId: f.userId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
  })));
}

async function merge(f: Fixture, source: string, target: string) {
  return withDbAccessContext({
    scope: 'partner', orgId: null, currentPartnerId: f.partnerId, accessiblePartnerIds: [f.partnerId],
    accessibleOrgIds: [f.sourceOrg, f.targetOrg], userId: f.userId,
  }, () => mergeTickets({ sourceTicketId: source, intoTicketId: target, notifyRequester: false }, f.actor));
}

describe('Assist request ownership and tenancy', () => {
  it("RLS limits each organization's reads and inserts to its own requests", async () => {
    const f = await seed();
    const request = await createRequest(f);
    const read = (orgId: string) => withDbAccessContext(orgContext(orgId), () => db.execute(sql`
      SELECT id FROM assist_requests WHERE id = ${request.id}
    `));
    expect(await read(f.sourceOrg)).toEqual([{ id: request.id }]);
    expect(await read(f.targetOrg)).toEqual([]);

    const ticketId = await createTicket(f);
    const crossOrgInsert = withDbAccessContext(orgContext(f.targetOrg), () => db.execute(sql`
      INSERT INTO assist_requests
        (org_id, ticket_id, origin_device_id, origin_agent_id, origin_ownership_epoch,
         owner_key, owner_kind, entry_point, client_nonce)
      VALUES (${f.sourceOrg}, ${ticketId}, ${f.deviceId}, ${f.agentId}, ${f.epoch},
              'win:S-1-5-21-101', 'windows_sid', 'form', ${randomUUID()})
    `));
    await expect(crossOrgInsert).rejects.toSatisfy((err: unknown) => pgErrorCode(err) === '42501');
  });

  it('device org move takes the request row with its ticket and preserves its origin epoch', async () => {
    const f = await seed();
    const request = await createRequest(f);
    await moveDevice(f);
    await expectMovedRequest(f, request.id);
    const [device] = await getTestDb().execute<{ ownership_epoch: number }>(sql`
      SELECT ownership_epoch FROM devices WHERE id = ${f.deviceId}
    `);
    expect(device!.ownership_epoch).toBeGreaterThan(f.epoch);
  }, 60_000);

  it('keeps a detached ticket and its request in their org when the origin device moves', async () => {
    const f = await seed();
    const request = await createRequest(f);
    await getTestDb().execute(sql`UPDATE tickets SET device_id = NULL WHERE id = ${request.ticketId}`);

    await moveDevice(f);

    const [row] = await getTestDb().execute(sql`
      SELECT r.org_id, t.org_id AS ticket_org, t.device_id, d.org_id AS origin_device_org
      FROM assist_requests r JOIN tickets t ON t.id = r.ticket_id JOIN devices d ON d.id = r.origin_device_id
      WHERE r.id = ${request.id} AND d.id = ${f.deviceId}
    `);
    expect(row).toEqual({ org_id: f.sourceOrg, ticket_org: f.sourceOrg, device_id: null, origin_device_org: f.targetOrg });
  }, 60_000);

  it('a ticket moved to another org takes its request row and preserves its origin epoch', async () => {
    const f = await seed();
    const request = await createRequest(f);
    await withSystemDbAccessContext(() => moveTicketOrg(request.ticketId, f.targetOrg, f.actor));
    await expectMovedRequest(f, request.id);
  }, 60_000);

  it('an org merge repoints the request row with its ticket and preserves its origin epoch', async () => {
    const f = await seed();
    const request = await createRequest(f);
    await executeOrgMerge({
      loserOrgId: f.sourceOrg, survivorOrgId: f.targetOrg, partnerId: f.partnerId, performedBy: f.userId,
    });
    await expectMovedRequest(f, request.id);
    const [device] = await getTestDb().execute<{ ownership_epoch: number }>(sql`
      SELECT ownership_epoch FROM devices WHERE id = ${f.deviceId}
    `);
    expect(device!.ownership_epoch).toBeGreaterThan(f.epoch);
  }, 120_000);

  it('permanent device delete keeps the request and nulls origin_device_id', async () => {
    const f = await seed();
    const request = await createRequest(f);
    await withSystemDbAccessContext(() => db.transaction((tx) => deleteDeviceCascade(tx, f.deviceId)));
    const [row] = await getTestDb().execute(sql`
      SELECT ticket_id, origin_device_id, origin_agent_id, origin_ownership_epoch
      FROM assist_requests WHERE id = ${request.id}
    `);
    expect(row).toEqual({
      ticket_id: request.ticketId, origin_device_id: null, origin_agent_id: f.agentId, origin_ownership_epoch: f.epoch,
    });
  }, 60_000);

  it('deleting the ticket deletes the request', async () => {
    const f = await seed();
    const request = await createRequest(f);
    await getTestDb().execute(sql`DELETE FROM tickets WHERE id = ${request.ticketId}`);
    expect(await getTestDb().execute(sql`SELECT id FROM assist_requests WHERE id = ${request.id}`)).toEqual([]);
  });

  it('requires the owner key prefix to match the owner kind', async () => {
    const f = await seed();
    await expect(createRequest(f, { ownerKind: 'macos_guid' })).rejects.toSatisfy((err: unknown) =>
      pgErrorCode(err) === '23514' && pgErrorConstraint(err) === 'assist_requests_key_kind_chk');
  });

  it('enforces nonce uniqueness within one install, epoch and owner and permits reuse in a new epoch', async () => {
    const f = await seed();
    const nonce = randomUUID();
    await createRequest(f, { nonce });
    await expect(createRequest(f, { nonce })).rejects.toSatisfy((err: unknown) => isPgUniqueViolation(err, 'assist_requests_nonce_uq'));
    await expect(createRequest(f, { nonce, epoch: f.epoch + 1 })).resolves.toHaveProperty('id');
  });

  it('merging requests of one owner folds the source into the target and flattens an existing chain', async () => {
    const f = await seed();
    const first = await createRequest(f);
    const second = await createRequest(f);
    const last = await createRequest(f);
    await merge(f, first.ticketId, second.ticketId);
    await merge(f, second.ticketId, last.ticketId);
    const rows = await getTestDb().execute(sql`
      SELECT id, ticket_id, folded_into_request_id FROM assist_requests WHERE org_id = ${f.sourceOrg}
    `);
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(expect.arrayContaining([
      { id: first.id, ticket_id: first.ticketId, folded_into_request_id: last.id },
      { id: second.id, ticket_id: second.ticketId, folded_into_request_id: last.id },
      { id: last.id, ticket_id: last.ticketId, folded_into_request_id: null },
    ]));
  }, 60_000);

  it('requires an Assist request on both tickets when merging a request with a manual ticket', async () => {
    const f = await seed();
    const request = await createRequest(f);
    const manualTicketId = await createTicket(f, 'manual');
    await expect(merge(f, request.ticketId, manualTicketId)).rejects.toMatchObject({ code: 'MERGE_ASSIST_OWNER_MISMATCH' });
    await expect(merge(f, manualTicketId, request.ticketId)).rejects.toMatchObject({ code: 'MERGE_ASSIST_OWNER_MISMATCH' });
  }, 60_000);

  it('merge execution requires matching origin ownership epochs', async () => {
    const f = await seed();
    const first = await createRequest(f);
    const second = await createRequest(f, { epoch: f.epoch + 1 });
    await expect(merge(f, first.ticketId, second.ticketId)).rejects.toMatchObject({ code: 'MERGE_ASSIST_OWNER_MISMATCH' });
    const rows = await getTestDb().execute(sql`
      SELECT id FROM assist_requests WHERE org_id = ${f.sourceOrg} AND folded_into_request_id IS NULL
    `);
    expect(rows).toHaveLength(2);
  }, 60_000);
});
