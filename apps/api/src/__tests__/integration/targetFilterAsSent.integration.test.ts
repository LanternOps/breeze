/**
 * An inline target filter from a request is checked as sent and stored or
 * evaluated in the form the check returns (#14387), against real Postgres
 * and reading each saved row back, through the automation, deployment,
 * software deployment and alert routes:
 *
 * - a malformed filter (a null or primitive condition, a field that is not
 *   text, a filter over the depth limit) is a 400, never a 500;
 * - an impossible date and `value: null` on an operator that takes a value
 *   are refused;
 * - a numeric range sent as text is stored as numbers and evaluates;
 * - a stored target sent back unchanged (a rename) is stored as it was, even
 *   when it holds a value today's check refuses; a changed one is checked.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withSystemDbAccessContext } from '../../db';
import { alerts, automations, deployments, devices, softwareCatalog, softwareDeployments, softwareVersions } from '../../db/schema';
import { alertRoutes } from '../../routes/alerts';
import { automationRoutes } from '../../routes/automations';
import { deploymentRoutes } from '../../routes/deployments';
import { softwareRoutes } from '../../routes/software';
import { filterValueErrorResponse } from '../../middleware/filterValueErrorResponse';
import { createIntegrationTestClient, createSite } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const where = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const uptimeBetween = (from: unknown, to: unknown) => where({ field: 'uptimeSeconds', operator: 'between', value: { from, to } });
const IMPOSSIBLE = where({ field: 'lastSeenAt', operator: 'between', value: { from: '2026-02-30', to: '2026-04-01T00:00:00.000Z' } });
const NULL_ON_EQUALS = where({ field: 'hostname', operator: 'equals', value: null });
const ACTIONS = [{ type: 'create_alert', alertSeverity: 'medium', alertMessage: 'as sent' }];
const NULL_ON_IS_NULL = where({ field: 'enrolledAt', operator: 'isNull', value: null });

let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
for (let i = 0; i < 200; i++) deep = { operator: 'AND', conditions: [deep] };
const MALFORMED: Array<[string, unknown]> = [
  ['a null condition', where(null)],
  ['a field that is not text', where({ field: 1, operator: 'equals', value: 'x' })],
  ['a primitive condition', where('hostname')],
  ['a nested primitive', where(where(7))],
  ['a filter over the depth limit', deep],
];

describe('an inline target filter is stored and evaluated as checked (#14387)', () => {
  runDb('automations, deployments, software deployments and alerts', async () => {
    const app = new Hono();
    app.route('/automations', automationRoutes);
    app.route('/deployments', deploymentRoutes);
    app.route('/software', softwareRoutes);
    app.route('/alerts', alertRoutes);
    app.onError((err, c) => filterValueErrorResponse(err, c) ?? c.json({ error: 'Internal Server Error' }, 500));
    const client = await createIntegrationTestClient(app, { scope: 'partner', sessionWithSecondFactor: true });
    const orgId = client.env.organization.id;
    const site = await createSite({ orgId });
    const [short, long] = [randomUUID(), randomUUID()];
    await withSystemDbAccessContext(() => db.insert(devices).values([
      { id: short, uptimeSeconds: 50 },
      { id: long, uptimeSeconds: 500 },
    ].map((d, i) => ({
      ...d, orgId, siteId: site.id, agentId: d.id, hostname: `target-as-sent-${i}`, status: 'offline' as const,
      osType: 'windows' as const, osVersion: 'test', architecture: 'x86_64', agentVersion: 'test',
    }))));

    const refused = async (res: Response, label: string, text?: string) => {
      const body = await res.text();
      expect(res.status, `${label}: ${body}`).toBe(400);
      if (text) expect(body, label).toContain(text);
      return body;
    };

    // --- Automations --------------------------------------------------------
    const automationRule = async (id: string) => (await withSystemDbAccessContext(() => db.select({ conditions: automations.conditions })
      .from(automations).where(eq(automations.id, id))))[0]?.conditions;
    // The stored jsonb text, to show a rename leaves the target byte-identical.
    const automationText = async (id: string) => (await withSystemDbAccessContext(() => db.select({ text: sql<string>`${automations.conditions}::text` })
      .from(automations).where(eq(automations.id, id))))[0]?.text;
    const automationBody = (filter: unknown) => ({
      orgId, name: `Target ${randomUUID().slice(0, 8)}`, trigger: { type: 'manual' }, actions: ACTIONS,
      conditions: { type: 'filter', filter },
    });
    for (const [label, filter] of MALFORMED) {
      const body = await refused(await client.post('/automations', automationBody(filter)), `automation POST, ${label}`);
      if (filter === deep) expect(JSON.parse(body).code, `${label}: ${body}`).toBe('FILTER_TOO_LARGE');
    }
    await refused(await client.post('/automations', automationBody(IMPOSSIBLE)), 'automation POST, 30 February', '2026-02-30');
    await refused(await client.post('/automations', automationBody(NULL_ON_EQUALS)), 'automation POST, null on equals', 'takes a value');

    const createdAutomation = await client.post('/automations', automationBody(uptimeBetween('10', '90')));
    expect(createdAutomation.status, await createdAutomation.clone().text()).toBe(201);
    const automationId = ((await createdAutomation.json()) as { id?: string; data?: { id: string } });
    const newAutomationId = automationId.data?.id ?? automationId.id!;
    expect(await automationRule(newAutomationId)).toEqual({ type: 'filter', filter: uptimeBetween(10, 90) });

    // A stored target holding a value today's check refuses, and one holding
    // null on an operator that takes no value: sent back unchanged with a
    // rename, each is stored as it was; changed, it is checked.
    for (const [label, filter] of [['30 February', IMPOSSIBLE], ['isNull null', NULL_ON_IS_NULL]] as const) {
      const stored = { type: 'filter', filter };
      const [row] = await withSystemDbAccessContext(() => db.insert(automations).values({
        orgId, name: `Stored ${label}`, trigger: { type: 'manual' }, conditions: stored, actions: ACTIONS,
      }).returning({ id: automations.id }));
      const before = await automationText(row!.id);
      const renamed = await client.put(`/automations/${row!.id}`, { name: `Renamed ${label}`, conditions: structuredClone(stored) });
      expect(renamed.status, `automation PUT rename, ${label}: ${await renamed.clone().text()}`).toBe(200);
      expect(await automationText(row!.id), label).toBe(before);
      expect(await automationRule(row!.id), label).toEqual(stored);
      const patched = await client.patch(`/automations/${row!.id}`, { name: `Patched ${label}`, conditions: structuredClone(stored) });
      expect(patched.status, `automation PATCH rename, ${label}: ${await patched.clone().text()}`).toBe(200);
      expect(await automationText(row!.id), label).toBe(before);
    }
    const [badRow] = await withSystemDbAccessContext(() => db.insert(automations).values({
      orgId, name: 'Stored changed', trigger: { type: 'manual' }, conditions: { type: 'filter', filter: IMPOSSIBLE }, actions: ACTIONS,
    }).returning({ id: automations.id }));
    const changed = where({ field: 'lastSeenAt', operator: 'between', value: { from: '2026-02-31', to: '2026-04-01T00:00:00.000Z' } });
    await refused(await client.patch(`/automations/${badRow!.id}`, { conditions: { type: 'filter', filter: changed } }), 'automation PATCH changed', '2026-02-31');
    await refused(await client.put(`/automations/${badRow!.id}`, { conditions: { type: 'filter', filter: changed } }), 'automation PUT changed', '2026-02-31');
    expect(await automationRule(badRow!.id)).toEqual({ type: 'filter', filter: IMPOSSIBLE });
    const numeric = await client.put(`/automations/${badRow!.id}`, { conditions: { type: 'filter', filter: uptimeBetween('10', '90') } });
    expect(numeric.status, await numeric.clone().text()).toBe(200);
    expect(await automationRule(badRow!.id)).toEqual({ type: 'filter', filter: uptimeBetween(10, 90) });

    // --- Deployments --------------------------------------------------------
    const deploymentTarget = async (id: string) => (await withSystemDbAccessContext(() => db.select({ targetConfig: deployments.targetConfig })
      .from(deployments).where(eq(deployments.id, id))))[0]?.targetConfig;
    const deploymentText = async (id: string) => (await withSystemDbAccessContext(() => db.select({ text: sql<string>`${deployments.targetConfig}::text` })
      .from(deployments).where(eq(deployments.id, id))))[0]?.text;
    const deploymentBody = (filter: unknown) => ({
      orgId, name: 'Target as sent', type: 'agent_update', payload: { version: '2.5.0' },
      targetType: 'filter', targetConfig: { type: 'filter', filter },
      rolloutConfig: { type: 'immediate', respectMaintenanceWindows: false },
    });
    for (const [label, filter] of MALFORMED) {
      await refused(await client.post('/deployments', deploymentBody(filter)), `deployment POST, ${label}`);
    }
    await refused(await client.post('/deployments', deploymentBody(IMPOSSIBLE)), 'deployment POST, 30 February', '2026-02-30');
    await refused(await client.post('/deployments', deploymentBody(NULL_ON_EQUALS)), 'deployment POST, null on equals', 'takes a value');
    const createdDeployment = await client.post('/deployments', deploymentBody(uptimeBetween('10', '90')));
    expect(createdDeployment.status, await createdDeployment.clone().text()).toBe(201);
    const deploymentId = ((await createdDeployment.json()) as { data: { id: string } }).data.id;
    expect(await deploymentTarget(deploymentId)).toEqual({ type: 'filter', filter: uptimeBetween(10, 90) });

    const storedTarget = { type: 'filter', filter: IMPOSSIBLE };
    const [draft] = await withSystemDbAccessContext(() => db.insert(deployments).values({
      orgId, name: 'Stored draft', type: 'agent_update', payload: { version: '2.5.0' }, targetType: 'filter',
      targetConfig: storedTarget, rolloutConfig: { type: 'immediate', respectMaintenanceWindows: false }, status: 'draft',
    }).returning({ id: deployments.id }));
    const draftBefore = await deploymentText(draft!.id);
    const renamedDraft = await client.put(`/deployments/${draft!.id}`, { name: 'Renamed draft', targetConfig: structuredClone(storedTarget) });
    expect(renamedDraft.status, await renamedDraft.clone().text()).toBe(200);
    expect(await deploymentText(draft!.id)).toBe(draftBefore);
    expect(await deploymentTarget(draft!.id)).toEqual(storedTarget);
    for (const [label, filter] of MALFORMED) {
      await refused(await client.put(`/deployments/${draft!.id}`, { targetConfig: { type: 'filter', filter } }), `deployment PUT, ${label}`);
    }
    await refused(await client.put(`/deployments/${draft!.id}`, { targetConfig: { type: 'filter', filter: changed } }), 'deployment PUT changed', '2026-02-31');
    const numericDraft = await client.put(`/deployments/${draft!.id}`, { targetConfig: { type: 'filter', filter: uptimeBetween('10', '90') } });
    expect(numericDraft.status, await numericDraft.clone().text()).toBe(200);
    expect(await deploymentTarget(draft!.id)).toEqual({ type: 'filter', filter: uptimeBetween(10, 90) });

    // --- Software deployments -----------------------------------------------
    const [catalog] = await withSystemDbAccessContext(() => db.insert(softwareCatalog).values({ orgId, name: 'as-sent fixture' }).returning());
    const [version] = await withSystemDbAccessContext(() => db.insert(softwareVersions).values({
      catalogId: catalog!.id, version: '1.0.0', downloadUrl: 'https://example.invalid/package.exe',
    }).returning());
    const softwareBody = (targetFilter: unknown) => ({
      name: `Software ${randomUUID().slice(0, 8)}`, softwareVersionId: version!.id, deploymentType: 'install',
      scheduleType: 'immediate', targetType: 'filter', targetFilter,
    });
    for (const [label, filter] of MALFORMED) {
      await refused(await client.post(`/software/deployments?orgId=${orgId}`, softwareBody(filter)), `software POST, ${label}`);
    }
    await refused(await client.post(`/software/deployments?orgId=${orgId}`, softwareBody(IMPOSSIBLE)), 'software POST, 30 February', '2026-02-30');
    const createdSoftware = await client.post(`/software/deployments?orgId=${orgId}`, softwareBody(uptimeBetween('10', '90')));
    expect(createdSoftware.status, await createdSoftware.clone().text()).toBeLessThan(300);
    const softwareRows = await withSystemDbAccessContext(() => db.select({ options: softwareDeployments.options })
      .from(softwareDeployments).where(eq(softwareDeployments.softwareVersionId, version!.id)));
    expect(softwareRows).toHaveLength(1);
    expect((softwareRows[0]!.options as { targetFilter?: unknown }).targetFilter).toEqual(uptimeBetween(10, 90));

    // --- Alerts with a device filter ----------------------------------------
    const [shortAlert] = await withSystemDbAccessContext(() => db.insert(alerts).values([
      { orgId, deviceId: short, status: 'active' as const, severity: 'low' as const, title: 'short', message: 'short', triggeredAt: new Date() },
      { orgId, deviceId: long, status: 'active' as const, severity: 'low' as const, title: 'long', message: 'long', triggeredAt: new Date() },
    ]).returning({ id: alerts.id }));
    const alertsFor = (filter: unknown) => client.get(`/alerts?orgId=${orgId}&deviceFilter=${encodeURIComponent(JSON.stringify(filter))}`);
    await refused(await alertsFor(IMPOSSIBLE), 'alerts, 30 February', '2026-02-30');
    const listed = await alertsFor(uptimeBetween('10', '90'));
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(((await listed.json()) as { data: Array<{ id: string }> }).data.map((a) => a.id)).toEqual([shortAlert!.id]);
  });
});
