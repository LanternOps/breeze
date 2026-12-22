import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { AssistRecipient } from '@breeze/shared';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from 'vitest';
import { assistRecipientRef, listAssistRecipients, resolveAssistRecipient } from './recipients';

let store: DatabaseSync;
// Execute the Drizzle predicates against fixture rows without needing a Postgres server.
vi.mock('../../db', () => ({
  db: drizzle(async (statement, params) => {
    const query = store.prepare(statement);
    const bindings = Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value]));
    return { rows: query.all(bindings).map(row => Object.values(row)) };
  }),
}));
const keys = { active: { key: Buffer.alloc(32, 1) }, retained: [{ key: Buffer.alloc(32, 2) }] };
vi.mock('../secretCrypto', () => ({
  getSecretDerivedKeyMaterials: (domain: string) => {
    expect(domain).toBe('assist-recipient:v1');
    return keys;
  },
}));

const device = { id: randomUUID(), orgId: randomUUID(), agentId: 'agent', ownershipEpoch: 4, status: 'online' };
const shared = 'win:S-1-5-21-1001';
const other = 'win:S-1-5-21-1002';

beforeEach(() => {
  store = new DatabaseSync(':memory:');
  store.exec(`
    CREATE TABLE devices (id, org_id, agent_id, ownership_epoch, site_id);
    CREATE TABLE helper_principal_tokens (id, device_id, org_id, agent_id, ownership_epoch, principal_key,
      principal_kind, display_username, issued_at, expires_at, revoked_at, revoke_reason);
    CREATE TABLE assist_requests (ticket_id, org_id, origin_device_id, origin_agent_id, origin_ownership_epoch,
      owner_key, folded_into_request_id, created_at);
    CREATE TABLE tickets (id, org_id, internal_number, ticket_number, subject, status, deleted_at, merged_into_ticket_id, device_id);
  `);
  store.prepare('INSERT INTO devices VALUES (?, ?, ?, ?, null)').run(device.id, device.orgId, device.agentId, device.ownershipEpoch);
});
afterEach(() => store.close());

function credential(key: string, name: string | null, daysAgo: number, reason: string | null = null, binding = device) {
  const end = Date.now() - daysAgo * 86_400_000;
  store.prepare('INSERT INTO helper_principal_tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    randomUUID(), binding.id, binding.orgId, binding.agentId, binding.ownershipEpoch, key, 'windows_sid', name,
    new Date(end - 3_600_000).toISOString(), new Date(end).toISOString(), reason ? new Date(end).toISOString() : null, reason);
}

it('lists accounts eligible within 30 days under the current binding, using only the newest credential', async () => {
  credential(shared, 'Pat', 29, 'session_ended');
  credential(other, 'Older', 31);
  credential('old-agent', 'Old agent', 1, null, { ...device, agentId: 'old' });
  credential('old-epoch', 'Old epoch', 1, null, { ...device, ownershipEpoch: 3 });
  credential('wrong-org', 'Wrong org', 1, null, { ...device, orgId: randomUUID() });
  credential('wrong-device', 'Wrong device', 1, null, { ...device, id: randomUUID() });
  for (const reason of ['device_moved', 'reenrolled']) {
    credential(reason, reason, 2, 'session_ended');
    credential(reason, reason, 1, reason);
  }
  expect((await listAssistRecipients(device, {})).map(row => row.displayName)).toEqual(['Pat']);
});

it('lists live accounts first, then ended accounts by name with no signedInNow field', async () => {
  credential(shared, 'Zoe', -0.01);
  credential(other, 'Ben', 1);
  credential('win:S-1-5-21-1003', 'Amy', -0.01, 'session_ended');
  const rows = await listAssistRecipients(device, {});
  expect(rows.map(row => row.displayName)).toEqual(['Zoe', 'Amy', 'Ben']);
  expect(rows[0]?.signedInNow).toBe(true);
  for (const row of rows.slice(1)) expect(row).not.toHaveProperty('signedInNow');
});

it.each(['offline', 'maintenance', 'quarantined'])('never says signed in now while the device is %s', async status => {
  credential(shared, 'Zoe', -0.01);
  credential(other, 'Ben', 1);
  const rows = await listAssistRecipients({ ...device, status }, {});
  expect(rows.map(row => row.displayName)).toEqual(['Ben', 'Zoe']);
  for (const row of rows) expect(row).not.toHaveProperty('signedInNow');
});

it('groups a shared OS account once with only its open requests on this install', async () => {
  credential(shared, 'Previous', 2, 'session_ended');
  credential(shared, 'Shared', 1);
  function request(ownerKey: string, status: string, binding = device) {
    const id = randomUUID();
    store.prepare("INSERT INTO tickets VALUES (?, ?, 'T1', 'old', 'Help', ?, null, null, null)").run(id, binding.orgId, status);
    store.prepare('INSERT INTO assist_requests VALUES (?, ?, ?, ?, ?, ?, null, 1)')
      .run(id, binding.orgId, binding.id, binding.agentId, binding.ownershipEpoch, ownerKey);
    return id;
  }
  const ticketId = request(shared, 'pending');
  request(other, 'open');
  request(shared, 'closed');
  request(shared, 'resolved');
  request(shared, 'open', { ...device, id: randomUUID() });
  request(shared, 'open', { ...device, ownershipEpoch: 3 });
  request(shared, 'open', { ...device, agentId: 'old' });
  const rows = await listAssistRecipients(device, {});
  expect(rows).toHaveLength(1);
  expect(rows[0]?.displayName).toBe('Shared');
  expect(rows[0]?.openRequests).toEqual([{ ticketId, number: 'T1', subject: 'Help' }]);
});

it('limits open subjects by ticket site while keeping deviceless tickets visible', async () => {
  credential(shared, 'Pat', 1);
  const siteId = randomUUID();
  const outside = randomUUID();
  store.prepare('UPDATE devices SET site_id = ? WHERE id = ?').run(siteId, device.id);
  store.prepare('INSERT INTO devices (id, org_id, site_id) VALUES (?, ?, ?)').run(outside, device.orgId, randomUUID());
  for (const [subject, ticketDevice] of [['Allowed', device.id], ['Hidden', outside], ['Org', null]] as const) {
    const id = randomUUID();
    store.prepare("INSERT INTO tickets (id, org_id, subject, status, device_id) VALUES (?, ?, ?, 'open', ?)")
      .run(id, device.orgId, subject, ticketDevice);
    store.prepare('INSERT INTO assist_requests VALUES (?, ?, ?, ?, ?, ?, null, 1)')
      .run(id, device.orgId, device.id, device.agentId, device.ownershipEpoch, shared);
  }
  const subjects = async (scope: { allowedSiteIds?: string[] }) =>
    (await listAssistRecipients(device, scope))[0]?.openRequests.map(row => row.subject).sort();
  expect(await subjects({})).toEqual(['Allowed', 'Hidden', 'Org']);
  expect(await subjects({ allowedSiteIds: [siteId] })).toEqual(['Allowed', 'Org']);
});

it('resolves fresh opaque refs for this binding only and keeps identity off the wire', async () => {
  credential(shared, null, 1);
  const [recipient] = await listAssistRecipients(device, {});
  expectTypeOf<AssistRecipient>().not.toHaveProperty('principalKey');
  expect(recipient?.principalKey).toBe(shared);
  expect(JSON.stringify(recipient)).not.toMatch(/principalKey|S-1-5/);
  const ref = assistRecipientRef(device, shared);
  expect(recipient?.ref).toBe(ref);
  expect(await resolveAssistRecipient(device, ref)).toEqual({
    principalKey: shared, ownerKind: 'windows_sid', displayName: 'OS account',
  });
  const old = assistRecipientRef({ ...device, ownershipEpoch: 3 }, shared);
  expect(await resolveAssistRecipient(device, old)).toBeNull();
  credential(shared, null, 0, 'reenrolled');
  expect(await resolveAssistRecipient(device, ref)).toBeNull();
});

it.each(['S-1-5-21-1001', 'S-1-5', shared])('hides %s as a display name and rejects a stale device snapshot', async name => {
  credential(shared, name, 1);
  const [recipient] = await listAssistRecipients(device, {});
  expect(recipient?.displayName).toBe('OS account');
  store.exec('UPDATE devices SET ownership_epoch = ownership_epoch + 1');
  expect(await resolveAssistRecipient(device, assistRecipientRef(device, shared))).toBeNull();
  expect(await listAssistRecipients(device, {})).toEqual([]);
});

it('accepts a retained signing key and rejects an unrelated one', async () => {
  credential(shared, 'Pat', 1);
  const active = keys.active;
  keys.active = keys.retained[0]!;
  const retained = assistRecipientRef(device, shared);
  keys.active = { key: Buffer.alloc(32, 3) };
  const unrelated = assistRecipientRef(device, shared);
  keys.active = active;
  expect(await resolveAssistRecipient(device, retained)).toMatchObject({ principalKey: shared });
  expect(await resolveAssistRecipient(device, unrelated)).toBeNull();
});

it.each(['ABCD-1234', 'mac:abcd-1234', 'Pat (AbCd-1234)'])('hides the account identifier in %s', async name => {
  credential('mac:abcd-1234', name, 1);
  expect((await listAssistRecipients(device, {}))[0]?.displayName).toBe('OS account');
});
