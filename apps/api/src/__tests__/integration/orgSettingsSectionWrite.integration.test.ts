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
import { eq, sql } from 'drizzle-orm';
import { orgRoutes } from '../../routes/orgs';
import { organizations, partners } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { createOrganization, createPartner, setupTestEnvironment } from './db-utils';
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
  return { orgId, partnerId: env.partner.id, patch };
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
    expect((await patch('security', { complexity: 'standard' })).status).toBe(403);
    // Also by the older name of the same field.
    expect((await patch('security', { allowedMfaMethods: { sms: true } })).status).toBe(403);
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
});
