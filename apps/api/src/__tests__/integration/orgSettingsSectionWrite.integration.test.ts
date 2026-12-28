/**
 * PATCH /orgs/organizations/:id/settings/:section on real Postgres as
 * `breeze_app`: one section is merged on the stored value under a row lock, so
 * saves that overlap keep each other's changes. Driven through the mounted
 * routes with a partner admin's token.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { orgRoutes } from '../../routes/orgs';
import { auditLogs, organizations, partners, users } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { createOrganization, createPartner, createUser, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
type Settings = Record<string, any>;

async function seed(settings: Settings, { mfa = true }: { mfa?: boolean } = {}) {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const orgId = env.organization.id;
  await getTestDb().update(organizations).set({ settings }).where(eq(organizations.id, orgId));
  const token = await createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: null, partnerId: env.partner.id,
    scope: 'partner', mfa, aep: 1, mep: 1, sid: randomUUID(),
  });
  const app = new Hono();
  app.route('/orgs', orgRoutes);
  const patch = (section: string, body: unknown, id = orgId) => app.request(`/orgs/organizations/${id}/settings/${section}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { orgId, partnerId: env.partner.id, userId: env.user.id, patch };
}

async function storedSettings(orgId: string): Promise<Settings> {
  const [row] = await getTestDb().select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, orgId));
  return row!.settings as Settings;
}

describe('organization settings: one section, merged on the server', () => {
  runDb('two writers at the same moment: both sections, and both fields of one section, are kept', async () => {
    const { orgId, patch } = await seed({ security: { minLength: 12, maxSessions: 3 }, keep: 'untouched' });
    const writes: Array<[string, Settings]> = [
      ['security', { minLength: 16 }],
      ['security', { maxSessions: 5 }],
      ['defaults', { agentUpdatePolicy: 'manual' }],
      ['ml', { anomalies: { enabled: true } }],
      ['ml', { anomalies: { create_alerts: false } }],
    ];
    const answers = await Promise.all(writes.map(([section, body]) => patch(section, body)));
    expect(answers.map((res) => res.status)).toEqual(writes.map(() => 200));
    expect(await storedSettings(orgId)).toEqual({
      keep: 'untouched',
      security: { minLength: 16, maxSessions: 5 },
      defaults: { agentUpdatePolicy: 'manual' },
      ml: { anomalies: { enabled: true, create_alerts: false } },
    });
  });

  runDb('waits for a writer that holds the row, and merges on what that one stored', async () => {
    const { orgId, patch } = await seed({ security: { minLength: 12 } });
    let answered = false;
    let pending!: Promise<Response>;
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE organizations SET settings = jsonb_set(settings, '{security,ipAllowlist}', '"10.0.0.0/8"') WHERE id = ${orgId}`);
      pending = Promise.resolve(patch('security', { minLength: 20 })).then((res) => { answered = true; return res; });
      // Until the route itself waits on a lock: a fixed pause could pass without it.
      for (let i = 0; i < 100; i++) {
        const waiting = await getTestDb().execute(sql`SELECT 1 FROM pg_locks WHERE NOT granted`);
        if (waiting.length > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(answered).toBe(false);
    });
    expect((await pending).status).toBe(200);
    expect(await storedSettings(orgId)).toEqual({ security: { minLength: 20, ipAllowlist: '10.0.0.0/8' } });
  });

  runDb('null removes the override; a stored secret stays sealed and never comes back in the answer', async () => {
    const { orgId, patch } = await seed({ aiApprovals: { interactiveTimeoutMinutes: 30 } });
    expect((await patch('notifications', { slackWebhookUrl: 'https://hooks.example.com/secret-path' })).status).toBe(200);
    const sealed = (await storedSettings(orgId)).notifications.slackWebhookUrl;
    expect(sealed).not.toContain('secret-path');

    const res = await patch('notifications', { slackWebhookUrl: '********', fromAddress: 'it@example.com' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toContain(sealed);
    expect((await storedSettings(orgId)).notifications).toEqual({ slackWebhookUrl: sealed, fromAddress: 'it@example.com' });

    expect((await patch('notifications', { slackWebhookUrl: null })).status).toBe(200);
    expect((await patch('aiApprovals', { interactiveTimeoutMinutes: null })).status).toBe(200);
    expect(await storedSettings(orgId)).toEqual({ notifications: { fromAddress: 'it@example.com' } });
  });

  runDb('a webhook list sent as an edit keeps the entry someone else added meanwhile (#15074)', async () => {
    const { orgId, patch } = await seed({});
    const markers = async (res: Response) => ((await res.json()) as Settings).settings.notifications.webhooks as string[];
    const first = await patch('notifications', { webhooks: { add: ['https://hooks.example.com/a', 'https://hooks.example.com/b'] } });
    expect(first.status).toBe(200);
    const [a, b] = await markers(first);

    // Two people who both loaded [a, b], at the same moment.
    const answers = await Promise.all([
      patch('notifications', { webhooks: { add: ['https://hooks.example.com/c'] } }),
      patch('notifications', { webhooks: { add: ['https://hooks.example.com/d'], remove: [a] } }),
    ]);
    expect(answers.map((res) => res.status)).toEqual([200, 200]);
    const stored = (await storedSettings(orgId)).notifications.webhooks as string[];
    expect(stored).toHaveLength(3);
    expect(JSON.stringify(stored)).not.toContain('hooks.example.com');

    // Removing what is already gone is no error; a whole list still replaces.
    const again = await patch('notifications', { webhooks: { remove: [a] } });
    expect(again.status).toBe(200);
    expect(await markers(again)).toHaveLength(3);
    const whole = await patch('notifications', { webhooks: [b] });
    expect(await markers(whole)).toEqual([b]);

    for (const webhooks of [{ add: [b] }, { add: 'x' }, { remove: ['https://hooks.example.com/b'] }]) {
      expect((await patch('notifications', { webhooks })).status).toBe(400);
    }
    expect((await storedSettings(orgId)).notifications.webhooks).toHaveLength(1);
  });

  runDb('refuses an unknown section, an invalid value, a locked field and an empty change, and stores nothing', async () => {
    const before = { security: { minLength: 12, complexity: 'standard' } };
    const { orgId, partnerId, patch } = await seed(before);
    await getTestDb().update(partners).set({ settings: { security: { complexity: 'strict', allowedMethods: { totp: true, sms: false } } } }).where(eq(partners.id, partnerId));

    const unknown = await patch('flows', { monthlyRunsPerFlow: 9 });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ code: 'UNKNOWN_SETTINGS_SECTION' });
    expect((await patch('security', { sessionTimeout: 100000 })).status).toBe(400);
    expect((await patch('defaults', { maintenanceWindow: 'whenever' })).status).toBe(400);
    expect((await patch('security', {})).status).toBe(400);
    expect((await patch('security', ['minLength'])).status).toBe(400);
    expect((await patch('security', { complexity: 'passphrase' })).status).toBe(403);
    // Also by the older name of the same field.
    expect((await patch('security', { allowedMfaMethods: { sms: true } })).status).toBe(403);
    expect(await storedSettings(orgId)).toEqual(before);

    // The locked field exactly as the organization has it stored changes nothing, so it is accepted.
    expect((await patch('security', { complexity: 'standard' })).status).toBe(200);
    expect(await storedSettings(orgId)).toEqual(before);

    // A partner-locked field elsewhere in the section does not hold up this one.
    expect((await patch('security', { minLength: 14 })).status).toBe(200);
    expect(await storedSettings(orgId)).toEqual({ security: { minLength: 14, complexity: 'standard' } });
  });

  runDb('another partner\'s organization answers 404, and a session without MFA is refused', async () => {
    const { patch } = await seed({});
    const otherPartner = await createPartner();
    const otherOrg = await createOrganization({ partnerId: otherPartner.id });
    const before = await storedSettings(otherOrg.id);
    expect((await patch('security', { minLength: 20 }, otherOrg.id)).status).toBe(404);
    expect(await storedSettings(otherOrg.id)).toEqual(before);

    const noMfa = await seed({}, { mfa: false });
    expect((await noMfa.patch('security', { minLength: 20 })).status).toBe(403);
  });

  runDb('409 when a sign-in rule would leave an enrolled user without a method, and stores nothing', async () => {
    const { orgId, partnerId, patch } = await seed({ security: { minLength: 12 } });
    const member = await createUser({ partnerId, orgId, withMembership: true, mfaEnabled: true, email: `${randomUUID()}@example.com` });
    await getTestDb().update(users).set({ mfaSecret: 'fixture-secret', mfaMethod: 'totp' }).where(eq(users.id, member.id));

    const refused = await patch('security', { allowedMethods: { totp: false } });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'mfa_policy_would_lock_out_users', count: 1 });
    expect(await storedSettings(orgId)).toEqual({ security: { minLength: 12 } });

    // The method nobody uses can be switched off.
    expect((await patch('security', { allowedMethods: { sms: false } })).status).toBe(200);
    expect(await storedSettings(orgId)).toEqual({ security: { minLength: 12, allowedMethods: { sms: false } } });
  });

  runDb('409 for an organization that is managed by Breeze, and stores nothing', async () => {
    const { partnerId, patch } = await seed({});
    const managed = (await createOrganization({ partnerId, type: 'quick_support', name: 'Quick Support' }))!;
    const before = await storedSettings(managed.id);

    const refused = await patch('security', { minLength: 20 }, managed.id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'ORG_PROTECTED' });
    expect(await storedSettings(managed.id)).toEqual(before);
  });

  runDb('a save writes one audit entry that names the section and its fields, never a value', async () => {
    const { orgId, userId, patch } = await seed({});
    const entries = () => getTestDb().select().from(auditLogs)
      .where(and(eq(auditLogs.orgId, orgId), eq(auditLogs.action, 'organization.update')));
    expect((await patch('notifications', { slackWebhookUrl: 'https://hooks.example.com/secret-path', slackChannel: '#ops' })).status).toBe(200);

    // The entry is written beside the answer, not before it.
    await expect.poll(async () => (await entries()).length, { timeout: 5000 }).toBe(1);
    const [entry] = await entries();
    expect(entry).toMatchObject({
      actorId: userId,
      resourceType: 'organization',
      resourceId: orgId,
      result: 'success',
      details: { changedFields: ['settings'], settingsSection: 'notifications', settingsFields: ['slackWebhookUrl', 'slackChannel'] },
    });
    expect(JSON.stringify(entry)).not.toContain('secret-path');
  });
});
