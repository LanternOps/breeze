/**
 * Who may run a saved script as another identity than its own
 * (services/scriptRunAsAuthority.ts), at every door that takes the choice, on
 * real rows and roles. One person may run scripts, the other may edit them too.
 */
import './setup';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createMonitorDefinitionSchema } from '@breeze/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  automations, configPolicyAlertRules, configPolicyAutomations, configPolicyFeatureLinks, configurationPolicies, fleetFindingDevices, fleetFindings, fleetRemediationRuns,
  flows, monitorDefinitions, scriptExecutions, scripts,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { automationRoutes } from '../../routes/automations';
import { scriptRoutes } from '../../routes/scripts';
import { checkToolPermission } from '../../services/aiGuardrails';
import { registerMonitorTools } from '../../services/aiToolsMonitors';
import { registerScriptTools } from '../../services/aiToolsScripts';
import type { AiTool } from '../../services/aiTools';
import { addFeatureLink, updateFeatureLink } from '../../services/configurationPolicy';
import { codeAuthorityForToolCaller } from '../../services/configPolicyCodeAuthoring';
import { createRemediationRun } from '../../services/fleetFindings/dispatch';
import { enableFlow } from '../../services/flows/versions';
import { convertPolicy, previewPolicyConversion } from '../../services/monitors/conversion';
import { createMonitorDefinition, updateMonitorDefinition } from '../../services/monitors/monitorService';
import { createAccessToken } from '../../services/jwt';
import { RUN_AS_CHOICE_CODE, RUN_AS_CHOICE_MESSAGE } from '../../services/scriptRunAsAuthority';
import {
  assignUserToOrganization, createDevice, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { interactiveOrgAuth, orgContext } from './helpers/flowRls';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const flowsEnabled = process.env.FLOWS_ENABLED;
beforeAll(() => { process.env.FLOWS_ENABLED = 'true'; });
afterAll(() => { if (flowsEnabled === undefined) delete process.env.FLOWS_ENABLED; else process.env.FLOWS_ENABLED = flowsEnabled; });

type Person = { id: string; email: string; roleId: string };
type SavedAs = 'system' | 'user' | 'elevated';
let partnerId: string;
let orgId: string;
let deviceId: string;
let technician: Person;
let editor: Person;
let script: Record<SavedAs, string>;

async function person(actions: string[]): Promise<Person> {
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, [
    ...actions.map((action) => ({ resource: 'scripts', action })),
    ...['read', 'write', 'execute'].map((action) => ({ resource: 'devices', action })),
    ...['read', 'write'].flatMap((action) => [{ resource: 'automations', action }, { resource: 'alerts', action }]),
  ]);
  const user = await createUser({ partnerId, orgId, email: `run-as-${randomUUID()}@example.test` });
  await assignUserToOrganization(user.id, orgId, role.id);
  return { id: user.id, email: user.email, roleId: role.id };
}

beforeEach(async () => {
  partnerId = (await createPartner()).id;
  orgId = (await createOrganization({ partnerId })).id;
  const site = await createSite({ orgId });
  deviceId = (await createDevice({ orgId, siteId: site!.id })).id;
  technician = await person(['read', 'execute']);
  editor = await person(['read', 'execute', 'write']);
  const rows = await withSystemDbAccessContext(() => db.insert(scripts).values((['system', 'user', 'elevated'] as const).map((runAs) => ({
    orgId, partnerId, name: `Saved as ${runAs}`, language: 'powershell' as const, content: 'Write-Output ok',
    osTypes: ['windows', 'linux', 'macos'], runAs, timeoutSeconds: 60, createdBy: editor.id,
  }))).returning({ id: scripts.id, runAs: scripts.runAs }));
  script = Object.fromEntries(rows.map((row) => [row.runAs, row.id])) as Record<SavedAs, string>;
});

const authOf = (who: Person): AuthContext => interactiveOrgAuth(orgId, partnerId, who, who.roleId);
const as = <T>(who: Person, fn: () => Promise<T>) => withDbAccessContext(orgContext(orgId, partnerId, who.id), fn);

async function http(who: Person, method: string, path: string, body: unknown): Promise<Response> {
  const app = new Hono();
  app.route('/api/v1/scripts', scriptRoutes);
  app.route('/api/v1/automations', automationRoutes);
  const token = await createAccessToken({
    sub: who.id, email: who.email, roleId: who.roleId, orgId, partnerId, scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  return app.request(`/api/v1${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

/** [saved, asked for, may a person who only runs scripts ask for it] */
const CASES: Array<[SavedAs, 'system' | 'user', boolean]> = [
  ['user', 'system', false],
  ['system', 'user', false],
  ['elevated', 'user', false],
  ['system', 'system', true],
  ['user', 'user', true],
  // Both run with the agent's own rights, and the run dialogs send this.
  ['elevated', 'system', true],
];

describe('a direct run', () => {
  const run = (who: Person, saved: SavedAs, runAs?: string) =>
    http(who, 'POST', `/scripts/${script[saved]}/execute`, { deviceIds: [deviceId], ...(runAs ? { runAs } : {}) });
  const ran = async () => (await withSystemDbAccessContext(() => db.select({ runAs: scriptExecutions.runAs })
    .from(scriptExecutions).where(eq(scriptExecutions.deviceId, deviceId)))).map((row) => row.runAs);

  runDb.each(CASES)('saved as %s, asked for %s: allowed without scripts:write is %s', async (saved, asked, allowed) => {
    const answer = await run(technician, saved, asked);
    expect(answer.status).toBe(allowed ? 201 : 403);
    if (!allowed) expect(await answer.json()).toMatchObject({ code: RUN_AS_CHOICE_CODE });
    expect(await ran()).toEqual(allowed ? [asked] : []);
    expect((await run(editor, saved, asked)).status).toBe(201);
  });

  runDb('without a choice, a script runs as saved for both', async () => {
    for (const saved of ['user', 'system', 'elevated'] as const) expect((await run(technician, saved)).status).toBe(201);
    expect((await ran()).sort()).toEqual(['elevated', 'system', 'user']);
  });
});

describe('the assistant and MCP', () => {
  const tools = new Map<string, AiTool>();
  registerScriptTools(tools);

  runDb.each(CASES)('saved as %s, asked for %s: allowed without scripts:write is %s', async (saved, asked, allowed) => {
    const input = { scriptId: script[saved], deviceIds: [deviceId], runAs: asked };
    expect(await checkToolPermission('run_script', input, authOf(technician))).toBe(allowed ? null : RUN_AS_CHOICE_MESSAGE);
    expect(await checkToolPermission('run_script', input, authOf(editor))).toBeNull();
    expect(await checkToolPermission('run_script', { ...input, runAs: undefined }, authOf(technician))).toBeNull();
    if (allowed) return;
    // The handler asks again, on the row that would run.
    const answer = JSON.parse(await as(technician, () => tools.get('run_script')!.handler(input, authOf(technician))));
    expect(answer).toMatchObject({ code: RUN_AS_CHOICE_CODE });
    expect(await withSystemDbAccessContext(() => db.select().from(scriptExecutions).where(eq(scriptExecutions.deviceId, deviceId)))).toEqual([]);
  });

  runDb('approving asks in the system context it already has', async () => {
    const input = { scriptId: script.user, deviceIds: [deviceId], runAs: 'system' };
    expect(await withSystemDbAccessContext(() => checkToolPermission('run_script', input, authOf(technician)))).toBe(RUN_AS_CHOICE_MESSAGE);
    expect(await withSystemDbAccessContext(() => checkToolPermission('run_script', { ...input, runAs: 'user' }, authOf(technician)))).toBeNull();
  });

  runDb('a script that does not exist gives no other answer than a refused choice', async () => {
    const input = { scriptId: randomUUID(), deviceIds: [deviceId], runAs: 'system' };
    expect(await checkToolPermission('run_script', input, authOf(technician))).toBe(RUN_AS_CHOICE_MESSAGE);
  });
});

describe('a fleet remediation', () => {
  async function finding(): Promise<string> {
    const now = new Date();
    return withSystemDbAccessContext(async () => {
      const [row] = await db.insert(fleetFindings).values({
        orgId, kind: 'reliability_offenders', semanticKey: randomUUID(), title: 'Finding', deviceCount: 1, firstSeenAt: now, lastSeenAt: now,
      }).returning({ id: fleetFindings.id });
      await db.insert(fleetFindingDevices).values({ findingId: row!.id, orgId, deviceId, sourceKind: 'test', firstSeenAt: now, lastSeenAt: now });
      return row!.id;
    });
  }

  runDb.each(CASES)('saved as %s, asked for %s: allowed without scripts:write is %s', async (saved, asked, allowed) => {
    const id = await finding();
    const start = (who: Person) => as(who, () => createRemediationRun(authOf(who), id, {
      actionKind: 'script', scriptId: script[saved], runAs: asked, parameters: {},
    }));
    if (allowed) await start(technician);
    else await expect(start(technician)).rejects.toMatchObject({ status: 403, code: RUN_AS_CHOICE_CODE });
    await start(editor);
    const runs = await withSystemDbAccessContext(() => db.select().from(fleetRemediationRuns).where(eq(fleetRemediationRuns.findingId, id)));
    expect(runs.map((row) => row.runAs)).toEqual(allowed ? [asked, asked] : [asked]);
  });
});

describe('an automation', () => {
  const runs = (saved: SavedAs, runAs?: string, parameters?: Record<string, string>) =>
    ({ type: 'run_script', scriptId: script[saved], ...(runAs ? { runAs } : {}), ...(parameters ? { parameters } : {}) });
  const create = (who: Person, actions: unknown[]) =>
    http(who, 'POST', '/automations', { orgId, name: 'Clean up', trigger: { type: 'manual' }, actions });

  // Also the saved one: the author may change the script before the next run.
  runDb.each(CASES)('saved as %s, set to %s: needs scripts:write', async (saved, asked) => {
    const answer = await create(technician, [runs(saved, asked)]);
    expect(answer.status).toBe(403);
    expect(await answer.json()).toMatchObject({ code: RUN_AS_CHOICE_CODE });
    expect((await create(technician, [runs(saved)])).status).toBe(201);
    expect((await create(editor, [runs(saved, asked)])).status).toBe(201);
  });

  runDb('a choice that is stored may stay, unless what it runs changes', async () => {
    const created = await (await create(editor, [runs('user', 'system', { path: 'a' })])).json() as { id: string };
    const save = (actions?: unknown[]) => http(technician, 'PATCH', `/automations/${created.id}`, { name: `Clean up ${randomUUID()}`, ...(actions ? { actions } : {}) });
    expect((await save()).status).toBe(200);
    expect((await save([{ type: 'create_alert', alertSeverity: 'low', alertMessage: 'x' }, runs('user', 'system', { path: 'a' })])).status).toBe(200);
    for (const changed of [runs('user', 'system', { path: 'b' }), runs('user', 'system'), runs('elevated', 'user', { path: 'a' })]) {
      const answer = await save([changed]);
      expect(answer.status).toBe(403);
      expect(await answer.json()).toMatchObject({ code: RUN_AS_CHOICE_CODE });
    }
    // Back to the saved identity is no choice.
    expect((await save([runs('user')])).status).toBe(200);
    const [row] = await withSystemDbAccessContext(() => db.select().from(automations).where(eq(automations.id, created.id)));
    expect(JSON.stringify(row!.actions)).not.toContain('runAs');
  });

  runDb('the same holds in a configuration policy, for a person and for the assistant', async () => {
    const [policy] = await withSystemDbAccessContext(() => db.insert(configurationPolicies)
      .values({ orgId, name: `Policy ${randomUUID()}`, status: 'active' }).returning({ id: configurationPolicies.id }));
    const settings = (actions: unknown[]) => ({
      items: [{ name: 'Nightly', enabled: true, triggerType: 'schedule', cronExpression: '0 3 * * *', timezone: 'UTC', onFailure: 'stop', actions }],
    });
    const add = async (who: Person, actions: unknown[]) => {
      const codeAuthority = await codeAuthorityForToolCaller(authOf(who));
      return as(who, () => addFeatureLink(policy!.id, 'automation', null, settings(actions), undefined, undefined, { codeAuthority }));
    };
    await expect(add(technician, [runs('user', 'system')])).rejects.toMatchObject({ code: RUN_AS_CHOICE_CODE, status: 403 });
    // Elevation is not one of the values a new action may name for anybody else either.
    await expect(add(technician, [runs('user', 'elevated')])).rejects.toMatchObject({ code: RUN_AS_CHOICE_CODE });
    await add(editor, [runs('user', 'system')]);
    const [link] = await withSystemDbAccessContext(() => db.select().from(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.configPolicyId, policy!.id)));
    const save = async (actions: unknown[]) => {
      const codeAuthority = await codeAuthorityForToolCaller(authOf(technician));
      return as(technician, () => updateFeatureLink(link!.id, { inlineSettings: settings(actions) }, policy!.id, undefined, undefined, { codeAuthority }));
    };
    await save([runs('user', 'system'), runs('system')]);
    await expect(save([runs('user', 'system'), runs('system', 'user')])).rejects.toMatchObject({ code: RUN_AS_CHOICE_CODE });
    // A row that no device runs any more holds no choice that may stay.
    await withSystemDbAccessContext(() => db.update(configPolicyAutomations).set({ retiredAt: new Date() }).where(eq(configPolicyAutomations.featureLinkId, link!.id)));
    await expect(save([runs('user', 'system')])).rejects.toMatchObject({ code: RUN_AS_CHOICE_CODE });
    await save([runs('user')]);
  });
});

describe('the responses of a monitor', () => {
  const runs = (saved: SavedAs, runAs?: string) => ({ type: 'run_script', scriptId: script[saved], ...(runAs ? { runAs } : {}) });
  const definition = (responses: unknown[]) => createMonitorDefinitionSchema.parse({
    ownerScope: 'organization', orgId, name: `Monitor ${randomUUID()}`, kind: 'service', enabled: true, severity: 'low',
    condition: { serviceName: 'Spooler' }, responses, recurrenceActions: [], deliveryMode: 'none', deliveryChannelIds: [], pauseResponsesOnEscalation: true,
  });
  const create = (who: Person, responses: unknown[]) =>
    as(who, () => createMonitorDefinition(definition(responses), authOf(who)));
  const refused = { name: 'MonitorRunAsError', code: RUN_AS_CHOICE_CODE };

  runDb.each(CASES)('saved as %s, set to %s: needs scripts:write', async (saved, asked) => {
    await expect(create(technician, [runs(saved, asked)])).rejects.toMatchObject(refused);
    expect((await create(technician, [runs(saved)])).responses).toHaveLength(1);
    expect((await create(editor, [runs(saved, asked)])).responses[0]).toMatchObject({ runAs: asked });
  });

  runDb('a stored choice may stay, a new one may not come, in either list of actions', async () => {
    const monitor = await create(editor, [runs('user', 'system')]);
    const save = (patch: Record<string, unknown>) => as(technician, () => updateMonitorDefinition(monitor.id, patch, authOf(technician)));
    expect((await save({ name: 'Renamed' })).responses[0]).toMatchObject({ runAs: 'system' });
    await save({ responses: [runs('user', 'system'), runs('system')] });
    await expect(save({ responses: [runs('system', 'user')] })).rejects.toMatchObject(refused);
    await expect(save({ recurrenceThreshold: 3, recurrenceWindowHours: 24, recurrenceActions: [runs('elevated', 'system')] })).rejects.toMatchObject(refused);
  });

  runDb('the assistant answers with the code of the refusal', async () => {
    const tools = new Map<string, AiTool>();
    registerMonitorTools(tools);
    const { ownerScope, name, kind, condition, severity } = definition([]);
    const answer = JSON.parse(await as(technician, () => tools.get('manage_monitor_definitions')!.handler({
      action: 'create', definition: { ownerScope, orgId, name, kind, condition, severity, responses: [runs('user', 'system')] },
    }, authOf(technician))));
    expect(answer).toMatchObject({ code: RUN_AS_CHOICE_CODE });
  });

  runDb('converting an alert rule keeps the identity that its automation holds', async () => {
    const policyId = await withSystemDbAccessContext(async () => {
      const [policy] = await db.insert(configurationPolicies).values({ orgId, name: 'Legacy', status: 'active' }).returning();
      const [link] = await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'alert_rule' }).returning();
      const [rule] = await db.insert(configPolicyAlertRules).values({
        featureLinkId: link!.id, name: 'High CPU', severity: 'high', conditions: [{ type: 'metric', metric: 'cpu', operator: 'gt', value: 80 }],
      }).returning();
      await db.insert(automations).values({
        orgId, name: 'Respond', enabled: true, onFailure: 'stop', createdBy: editor.id, actions: [runs('user', 'system')],
        trigger: { type: 'event', eventType: 'alert.triggered', filter: { configPolicyAlertRuleId: rule!.id } },
      });
      return policy!.id;
    });
    const preview = await previewPolicyConversion(policyId, authOf(technician), { mode: 'inline' });
    if ('status' in preview) throw new Error(`Unexpected preview status: ${preview.status}`);
    await convertPolicy(policyId, preview.previewHash, authOf(technician));
    const monitors = await withSystemDbAccessContext(() => db.select().from(monitorDefinitions).where(eq(monitorDefinitions.orgId, orgId)));
    expect(monitors.flatMap((monitor) => monitor.responses)).toEqual([expect.objectContaining({ scriptId: script.user, runAs: 'system' })]);
  });
});

describe('a flow', () => {
  runDb.each(CASES)('saved as %s, set to %s: enabling needs scripts:write', async (saved, asked) => {
    const draft = async (runAs?: string) => {
      const definition = {
        version: 1, name: 'Fix', trigger: { type: 'manual' }, inputs: [],
        steps: [{
          id: 'fix', tool: 'run_script_on_targets', approval: 'default', onFailure: 'continue', timeoutSec: 300,
          input: { scriptId: script[saved], ...(runAs ? { runAs } : {}), whenOffline: 'queue', deviceIds: [deviceId] },
        }],
      };
      const [row] = await withSystemDbAccessContext(() => db.insert(flows).values({
        orgId, slug: `ra_${randomUUID().replace(/-/g, '').slice(0, 10)}`, name: 'Fix', definition, effectiveTier: 3,
      }).returning({ id: flows.id }));
      return row!.id;
    };
    const enable = async (who: Person, runAs?: string) => {
      const id = await draft(runAs);
      return as(who, () => enableFlow(authOf(who), id, { expectedVersion: 1, preApprovedStepIds: [] }));
    };
    expect(await enable(technician, asked))
      .toEqual({ ok: false, error: 'permission_missing', missing: [{ stepId: 'fix', permission: 'scripts.write' }] });
    if (saved !== 'elevated') expect(await enable(technician)).toMatchObject({ ok: true });
    expect(await enable(editor, asked)).toMatchObject({ ok: true });
  });
});
