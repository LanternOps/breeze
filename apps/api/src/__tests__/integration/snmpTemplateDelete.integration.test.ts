/**
 * DELETE /snmp/templates/:id through the real router on real Postgres (#14916): a template that an SNMP device uses is
 * refused with 409 and stays, whatever the page showed about its usage.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { snmpDevices, snmpTemplates } from '../../db/schema';
import { snmpRoutes } from '../../routes/snmp';
import { createAccessToken } from '../../services/jwt';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

let remove: (id: string) => Promise<Response>;
let orgId: string;
let templateId: string;

beforeEach(async () => {
  const app = new Hono().route('/snmp', snmpRoutes);
  const env = await setupTestEnvironment();
  orgId = env.organization.id;
  const token = await createAccessToken({
    sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId, partnerId: env.partner.id,
    scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  remove = async (id) => app.request(`/snmp/templates/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  const [template] = await getTestDb().insert(snmpTemplates)
    .values({ orgId, name: 'Switch basics', oids: [{ oid: '1.3.6.1.2.1.1.3.0', name: 'sysUpTime' }], isBuiltIn: false })
    .returning({ id: snmpTemplates.id });
  templateId = template!.id;
});

const storedTemplates = () => getTestDb().select().from(snmpTemplates).where(eq(snmpTemplates.id, templateId));

describe('DELETE /snmp/templates/:id', () => {
  it('answers 409 while a device uses the template, and deletes it once none does', async () => {
    await getTestDb().insert(snmpDevices).values({ orgId, name: 'core-switch', ipAddress: '192.0.2.10', snmpVersion: 'v2c', templateId });

    const refused = await remove(templateId);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      error: 'This template is still used by SNMP devices. Choose another template for them first.',
      code: 'TEMPLATE_IN_USE',
    });
    expect(await storedTemplates()).toHaveLength(1);

    await getTestDb().update(snmpDevices).set({ templateId: null }).where(eq(snmpDevices.templateId, templateId));
    expect((await remove(templateId)).status).toBe(200);
    expect(await storedTemplates()).toHaveLength(0);
  });
});
