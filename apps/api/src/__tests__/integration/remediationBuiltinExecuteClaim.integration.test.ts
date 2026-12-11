/**
 * PR #7939 fix pass A5 — a built-in /execute is dispatched AT MOST ONCE.
 *
 * Before the fix the built-in path dispatched (reboot / kill / restart) and
 * only then flipped the suggestion to `executed`. A retry after a phase-3
 * failure, or two concurrent clicks, both saw `accepted` and both dispatched.
 * The gate now claims the row (accepted -> executed, conditional) in a context
 * that commits before dispatch.
 *
 * Drives the real remediationSuggestionRoutes against real Postgres as
 * breeze_app, with only the device dispatch replaced by a counting fake. The
 * route is self-managed (no request transaction), so the mocked auth
 * middleware opens no DB context — exactly as the real middleware does for a
 * SELF_MANAGED_DB_CONTEXT_ROUTES entry. Must stay real-DB: the concurrency
 * property is a Postgres row-lock + READ COMMITTED re-check, which a mock
 * cannot exhibit.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';

type ActiveAuth = { orgId: string; partnerId: string; userId: string };
let activeAuth: ActiveAuth | null = null;

const dispatchCalls = vi.hoisted(() => ({ count: 0, scripts: 0 }));
const feedbackFailOnce = vi.hoisted(() => ({ fail: false }));

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!activeAuth) return c.json({ error: 'Unauthorized' }, 401);
      const a = activeAuth;
      c.set('auth', {
        principal: { kind: 'user_session' },
        scope: 'organization',
        partnerId: a.partnerId,
        orgId: a.orgId,
        accessibleOrgIds: [a.orgId],
        canAccessOrg: (orgId: string) => orgId === a.orgId,
        orgCondition: () => undefined,
        user: { id: a.userId, email: 'integration@test', name: 'Tech' },
      });
      c.set('permissions', { permissions: [{ resource: 'scripts', action: 'execute' }, { resource: 'devices', action: 'execute' }] });
      // /execute is self-managed: no request DB context, the handler opens its own phases.
      if (/\/execute\/?$/.test(c.req.path)) return next();
      // Every other route runs in the request context, as the real middleware opens it.
      return withDbAccessContext(
        { scope: 'organization', orgId: a.orgId, accessibleOrgIds: [a.orgId], userId: a.userId },
        () => next(),
      );
    },
    requireScope: () => (_c: any, next: any) => next(),
    requirePermission: () => (_c: any, next: any) => next(),
    requireMfa: () => (_c: any, next: any) => next(),
  };
});

vi.mock('../../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: vi.fn(),
  writeAuditEvent: vi.fn(),
  writeAuditEventAsync: vi.fn(async () => undefined),
}));

vi.mock('../../services/fixMemory/builtinActions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/fixMemory/builtinActions')>();
  return {
    ...actual,
    dispatchBuiltinAction: vi.fn(async () => {
      dispatchCalls.count += 1;
      // Long enough that a concurrent request reaches its claim while this one is "sending".
      await new Promise((r) => setTimeout(r, 50));
      return { ok: true as const, commandId: randomUUID(), cleanupRunId: null };
    }),
  };
});

// Script dispatch: a counting fake that refuses, so reaching it is observable
// and nothing needs an agent (executeScriptOnDevices writes the failed row).
vi.mock('../../services/scriptDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/scriptDispatch')>();
  return {
    ...actual,
    dispatchScriptToDevice: vi.fn(async () => {
      dispatchCalls.scripts += 1;
      return { ok: false, code: 'test_dispatch', error: 'test dispatch' } as never;
    }),
  };
});

vi.mock('../../services/mlFeedbackEmitters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/mlFeedbackEmitters')>();
  return {
    ...actual,
    emitRemediationSuggestionFeedback: vi.fn(async (...args: Parameters<typeof actual.emitRemediationSuggestionFeedback>) => {
      if (feedbackFailOnce.fail) {
        feedbackFailOnce.fail = false;
        throw new Error('feedback store unavailable');
      }
      return actual.emitRemediationSuggestionFeedback(...args);
    }),
  };
});

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  alerts, customFieldDefinitions, devices, elevationAudit, elevationRequests, fixOutcomes, remediationSuggestions, scripts,
} from '../../db/schema';
import { applyScriptCustomFieldWrites } from '../../services/customFields/scriptWriteBack';
import { tenantVariables } from '../../db/schema/tenantVariables';
import { encryptTenantVariableValue } from '../../services/tenantVariables';
import {
  assignUserToOrganization, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';

async function buildApp() {
  const { remediationSuggestionRoutes } = await import('../../routes/remediationSuggestions');
  const { pamRoutes } = await import('../../routes/pam');
  const app = new Hono();
  app.route('/remediation-suggestions', remediationSuggestionRoutes);
  app.route('/pam', pamRoutes);
  return app;
}

async function seedApprovedBuiltin() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id });
  const [device] = await withSystemDbAccessContext(() => db.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: randomUUID(), hostname: 'WS-CLAIM', osType: 'windows', osVersion: '11',
    architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
  }).returning({ id: devices.id }));
  const [alert] = await withSystemDbAccessContext(() => db.insert(alerts).values({
    orgId: org.id, deviceId: device!.id, severity: 'high', title: 'Spooler stopped',
  }).returning({ id: alerts.id }));
  const [suggestion] = await withSystemDbAccessContext(() => db.insert(remediationSuggestions).values({
    orgId: org.id, sourceType: 'alert', sourceId: alert!.id, alertId: alert!.id, deviceId: device!.id,
    targetDeviceIds: [device!.id], targetType: 'builtin_action', builtinAction: 'restart_service', title: 'Restart spooler',
    rationale: 'r', expectedAction: 'e', status: 'accepted', riskTier: 'medium', origin: 'memory',
    parameters: { serviceName: 'Spooler' },
  } as never).returning({ id: remediationSuggestions.id }));
  activeAuth = { orgId: org.id, partnerId: partner.id, userId: user.id };
  return { suggestionId: suggestion!.id };
}

const readSuggestion = (id: string) => withSystemDbAccessContext(async () => {
  const [row] = await db.select().from(remediationSuggestions).where(eq(remediationSuggestions.id, id));
  return row!;
});
const outcomesFor = (id: string) => withSystemDbAccessContext(() => db.select().from(fixOutcomes).where(eq(fixOutcomes.suggestionId, id)));

describe('built-in /execute claim (real Postgres, PR #7939 A5)', () => {
  let app: Hono;
  beforeEach(async () => {
    dispatchCalls.count = 0;
    dispatchCalls.scripts = 0;
    feedbackFailOnce.fail = false;
    app = await buildApp();
  });
  afterEach(() => { activeAuth = null; });

  const execute = (id: string) => app.request(`/remediation-suggestions/${id}/execute`, { method: 'POST', headers: { Authorization: 'Bearer t' } });

  it('a sequential retry after success never dispatches again (409 already_executed)', async () => {
    const { suggestionId } = await seedApprovedBuiltin();
    const first = await execute(suggestionId);
    expect(first.status).toBe(201);
    const second = await execute(suggestionId);
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'already_executed' });
    expect(dispatchCalls.count).toBe(1);
    expect(await readSuggestion(suggestionId)).toMatchObject({ status: 'executed' });
    expect(await outcomesFor(suggestionId)).toHaveLength(1);
  });

  it('two concurrent /execute calls dispatch exactly once; the loser gets a 409', async () => {
    const { suggestionId } = await seedApprovedBuiltin();
    const results = await Promise.all([execute(suggestionId), execute(suggestionId)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(dispatchCalls.count).toBe(1);
    expect(await outcomesFor(suggestionId)).toHaveLength(1);
  });

  it('the true race: both gates read `accepted` before either claims — the conditional claim still admits one', async () => {
    const { suggestionId } = await seedApprovedBuiltin();
    // A separate connection holds the row lock, so both requests pass their (non-locking)
    // gate reads and then queue on the claim UPDATE. Releasing it lets one claim win; the
    // other re-evaluates its WHERE under READ COMMITTED and must match nothing.
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let lockedResolve!: () => void;
    const locked = new Promise<void>((r) => { lockedResolve = r; });
    const holder = withSystemDbAccessContext(async () => {
      await db.execute(sql`SELECT id FROM remediation_suggestions WHERE id = ${suggestionId} FOR UPDATE`);
      lockedResolve();
      await released;
    });
    await locked;
    const inFlight = Promise.all([execute(suggestionId), execute(suggestionId)]);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [row] = await withSystemDbAccessContext(() => db.execute(sql`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query ILIKE 'update "remediation_suggestions"%'`)) as unknown as Array<{ n: number }>;
      if ((row?.n ?? 0) >= 2 || Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    await holder;
    const results = await inFlight;
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(dispatchCalls.count).toBe(1);
    expect(await outcomesFor(suggestionId)).toHaveLength(1);
  });

  it('dispatch ok but phase 3 fails: 202 with the commandId, the claim stays, and a retry still does not dispatch', async () => {
    const { suggestionId } = await seedApprovedBuiltin();
    feedbackFailOnce.fail = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = await execute(suggestionId);
    err.mockRestore();
    expect(first.status).toBe(202);
    const body = await first.json();
    expect(body).toMatchObject({ dispatched: true, recorded: false, commandId: expect.any(String) });
    // Phase 3 rolled back (no outcome row), but the committed claim survives.
    expect(await readSuggestion(suggestionId)).toMatchObject({ status: 'executed' });
    expect(await outcomesFor(suggestionId)).toHaveLength(0);
    const retry = await execute(suggestionId);
    expect(retry.status).toBe(409);
    expect(dispatchCalls.count).toBe(1);
  });

  it('a refused dispatch releases the claim back to accepted, so the technician can try again', async () => {
    const { suggestionId } = await seedApprovedBuiltin();
    const { dispatchBuiltinAction } = await import('../../services/fixMemory/builtinActions');
    vi.mocked(dispatchBuiltinAction).mockImplementationOnce(async () => {
      dispatchCalls.count += 1;
      return { ok: false as const, status: 409, error: 'process_ambiguous' };
    });
    const refused = await execute(suggestionId);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'process_ambiguous' });
    expect(await readSuggestion(suggestionId)).toMatchObject({ status: 'accepted', executedBy: null, executedAt: null });
    expect(await outcomesFor(suggestionId)).toHaveLength(0);
    const again = await execute(suggestionId);
    expect(again.status).toBe(201);
    expect(dispatchCalls.count).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// A high-risk suggestion's elevation approval stays with what the approver saw
// and covers what dispatch runs (script, parameters, tenant variables).
// ---------------------------------------------------------------------------

async function seedHighRiskScript(options: { readsCustomField?: boolean } = {}) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id });
  const approver = await createUser({ partnerId: partner.id, orgId: org.id });
  // The requester is a member of the device's org whose role runs scripts: a
  // requester with no such membership is refused before dispatch, so these
  // tests would never reach the approval checks they exercise.
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  await assignUserToOrganization(user.id, org.id, role.id);
  const agentId = randomUUID();
  const [device] = await withSystemDbAccessContext(() => db.insert(devices).values({
    orgId: org.id, siteId: site.id, agentId, hostname: 'FS-BIND', osType: 'windows', osVersion: '11',
    architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
  }).returning({ id: devices.id }));
  const variableId = randomUUID();
  await withSystemDbAccessContext(() => db.insert(tenantVariables).values({
    id: variableId, orgId: org.id, partnerId: null, key: 'cleanup_path',
    value: encryptTenantVariableValue(variableId, 'C:\\Temp'), isSecret: false,
  }));
  if (options.readsCustomField) {
    // A field scripts on the device may write back, which the script below reads.
    await withSystemDbAccessContext(() => db.insert(customFieldDefinitions).values({
      orgId: org.id, partnerId: null, name: 'Cleanup target', fieldKey: 'cleanup_target', type: 'text', scriptWrite: true,
    }));
  }
  const [script] = await withSystemDbAccessContext(() => db.insert(scripts).values({
    orgId: org.id, name: 'Clear temp files', osTypes: ['windows'], language: 'powershell',
    content: 'Remove-Item {{var.cleanup_path}}\\* -Recurse', runAs: 'system', timeoutSeconds: 300,
    parameters: options.readsCustomField
      ? [{ name: 'target', type: 'string', source: 'deviceCustomField', fieldKey: 'cleanup_target', required: true }]
      : [],
  } as never).returning({ id: scripts.id }));
  const [alert] = await withSystemDbAccessContext(() => db.insert(alerts).values({
    orgId: org.id, deviceId: device!.id, severity: 'high', title: 'Disk full',
  }).returning({ id: alerts.id }));
  const [suggestion] = await withSystemDbAccessContext(() => db.insert(remediationSuggestions).values({
    orgId: org.id, sourceType: 'alert', sourceId: alert!.id, alertId: alert!.id, deviceId: device!.id,
    targetDeviceIds: [device!.id], targetType: 'script', scriptId: script!.id, title: 'Clear temp files',
    rationale: 'r', expectedAction: 'e', status: 'accepted', riskTier: 'high', origin: 'memory',
    parameters: { depth: 1 },
  } as never).returning({ id: remediationSuggestions.id }));
  activeAuth = { orgId: org.id, partnerId: partner.id, userId: user.id };
  return {
    suggestionId: suggestion!.id, scriptId: script!.id, variableId, orgId: org.id, partnerId: partner.id,
    userId: user.id, approverId: approver.id, deviceId: device!.id, agentId,
  };
}

/** The device reports a value for a script-writable custom field, as a script's output does. */
const deviceWritesField = (s: { orgId: string; partnerId: string; deviceId: string; agentId: string }, value: string) =>
  withDbAccessContext(
    { scope: 'organization', orgId: s.orgId, accessibleOrgIds: [s.orgId], accessiblePartnerIds: [], currentPartnerId: s.partnerId },
    () => applyScriptCustomFieldWrites({
      deviceId: s.deviceId,
      agentId: s.agentId,
      commandId: randomUUID(),
      stdout: `::breeze:custom-fields::${JSON.stringify({ cleanup_target: value })}`,
      resultEnvelope: undefined,
    }),
  );

const readElevation = (id: string) => withSystemDbAccessContext(async () => {
  const [row] = await db.select().from(elevationRequests).where(eq(elevationRequests.id, id));
  return row!;
});

describe('remediation elevation approval binding (real Postgres)', () => {
  let app: Hono;
  beforeEach(async () => {
    dispatchCalls.count = 0;
    dispatchCalls.scripts = 0;
    app = await buildApp();
  });
  afterEach(() => { activeAuth = null; });

  const call = (path: string, method: string, body?: unknown) => app.request(`/remediation-suggestions${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function requestApproval(id: string) {
    const res = await call(`/${id}/elevation-request`, 'POST');
    expect(res.status).toBe(201);
    return (await res.json()).elevationRequest.id as string;
  }
  /** A second user decides the request through the PAM respond route (its pending-only decision CAS). */
  async function respond(s: { approverId: string }, elevationId: string, decision: 'approve' | 'deny') {
    const requester = activeAuth!;
    activeAuth = { ...requester, userId: s.approverId };
    try {
      return await app.request(`/pam/elevation-requests/${elevationId}/respond`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
        body: JSON.stringify({ decision, reason: 'integration' }),
      });
    } finally {
      activeAuth = requester;
    }
  }
  async function approve(s: { approverId: string }, elevationId: string) {
    const res = await respond(s, elevationId, 'approve');
    expect(res.status).toBe(200);
  }

  it('records the digest and what the approver is shown, with no variable value', async () => {
    const s = await seedHighRiskScript();
    const elevationId = await requestApproval(s.suggestionId);
    const elevation = await readElevation(elevationId);
    const metadata = elevation.metadata as Record<string, any>;
    expect(metadata.remediationApprovalDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(metadata.approvalRecord).toMatchObject({
      deviceHostname: 'FS-BIND', scriptName: 'Clear temp files', runAs: 'system', parameters: { depth: 1 },
      variables: [{ key: 'cleanup_path', state: 'present', version: 1, isSecret: false }],
    });
    expect(JSON.stringify(metadata)).not.toContain('C:\\\\Temp');
  });

  it('an update cannot attach an elevation; editing the parameters cancels the pending one, which then cannot be approved', async () => {
    const s = await seedHighRiskScript();
    const e1 = await requestApproval(s.suggestionId);

    const edit = await call(`/${s.suggestionId}`, 'PATCH', { status: 'edited', parameters: { depth: 9 } });
    expect(edit.status).toBe(200);
    expect((await edit.json()).data.elevationRequestId).toBeNull();
    const cancelled = await readElevation(e1);
    expect(cancelled.status).toBe('revoked');
    expect(cancelled.revokedAt).not.toBeNull();
    expect(cancelled.revokedByUserId).toBe(s.userId);
    const audit = await withSystemDbAccessContext(() => db.select().from(elevationAudit).where(eq(elevationAudit.elevationRequestId, e1)));
    expect(audit.map((a) => a.eventType)).toEqual(expect.arrayContaining(['requested', 'revoked']));
    // The cancellation names the user whose edit caused it.
    expect(audit.find((a) => a.eventType === 'revoked')).toMatchObject({ actor: 'technician', actorUserId: s.userId });

    // Moving the old approval back is refused, and it can no longer be approved.
    const relink = await call(`/${s.suggestionId}`, 'PATCH', { status: 'edited', parameters: { depth: 1 }, elevationRequestId: e1 });
    expect(relink.status).toBe(400);
    const lateApproval = await respond(s, e1, 'approve');
    expect(lateApproval.status).toBe(409);
    expect((await readElevation(e1)).status).toBe('revoked');

    const run = await call(`/${s.suggestionId}/execute`, 'POST');
    expect(run.status).toBe(403);
    expect(dispatchCalls.scripts).toBe(0);
  });

  it('editing the parameters of an approved request revokes it, so execution finds no approval to use', async () => {
    const s = await seedHighRiskScript();
    const e1 = await requestApproval(s.suggestionId);
    await approve(s, e1);
    expect((await call(`/${s.suggestionId}`, 'PATCH', { status: 'edited', parameters: { depth: 9 } })).status).toBe(200);
    expect((await readElevation(e1)).status).toBe('revoked');
    const run = await call(`/${s.suggestionId}/execute`, 'POST');
    expect(run.status).toBe(403);
    expect(dispatchCalls.scripts).toBe(0);
  });

  it('a new request supersedes and cancels an elevation the suggestion no longer matches', async () => {
    const s = await seedHighRiskScript();
    const e1 = await requestApproval(s.suggestionId);
    await withSystemDbAccessContext(() => db.update(scripts).set({ content: 'Format-Volume -DriveLetter C' }).where(eq(scripts.id, s.scriptId)));
    const e2 = await requestApproval(s.suggestionId);
    expect(e2).not.toBe(e1);
    expect((await readElevation(e1)).status).toBe('revoked');
    expect((await readElevation(e2)).status).toBe('pending');
    expect((await respond(s, e1, 'approve')).status).toBe(409);
  });

  it('refuses at dispatch when a variable the script reads changed after approval, and cancels the elevation', async () => {
    const s = await seedHighRiskScript();
    const e1 = await requestApproval(s.suggestionId);
    await approve(s, e1);
    await withSystemDbAccessContext(() => db.update(tenantVariables)
      .set({ value: encryptTenantVariableValue(s.variableId, 'C:\\Windows'), version: 2 })
      .where(eq(tenantVariables.id, s.variableId)));

    const run = await call(`/${s.suggestionId}/execute`, 'POST');
    expect(run.status).toBe(403);
    expect((await run.json()).error).toMatch(/request approval again/);
    expect(dispatchCalls.scripts).toBe(0);
    expect((await readElevation(e1)).status).toBe('revoked');
    const row = await readSuggestion(s.suggestionId);
    expect(row.elevationRequestId).toBeNull();
    expect(row.executedAt).toBeNull(); // the claim was released
  });

  it('refuses at dispatch when the script changed after approval', async () => {
    const s = await seedHighRiskScript();
    const e1 = await requestApproval(s.suggestionId);
    await approve(s, e1);
    await withSystemDbAccessContext(() => db.update(scripts).set({ content: 'Format-Volume -DriveLetter C' }).where(eq(scripts.id, s.scriptId)));
    const run = await call(`/${s.suggestionId}/execute`, 'POST');
    expect(run.status).toBe(403);
    expect(dispatchCalls.scripts).toBe(0);
    expect((await readElevation(e1)).status).toBe('revoked');
  });

  it('reaches dispatch when nothing changed since approval', async () => {
    const s = await seedHighRiskScript();
    const e1 = await requestApproval(s.suggestionId);
    await approve(s, e1);
    const run = await call(`/${s.suggestionId}/execute`, 'POST');
    // The fake dispatch refuses the device, so the route reports 422; what matters is that it was reached.
    expect(run.status).toBe(422);
    expect(dispatchCalls.scripts).toBe(1);
    expect((await readElevation(e1)).status).toBe('approved');
  });

  it('refuses at dispatch when the device wrote back a custom field the script reads after approval', async () => {
    const s = await seedHighRiskScript({ readsCustomField: true });
    expect((await deviceWritesField(s, 'C:\\Temp'))?.applied).toEqual(['cleanup_target']);
    const e1 = await requestApproval(s.suggestionId);
    const recorded = (await readElevation(e1)).metadata as Record<string, any>;
    expect(recorded.approvalRecord.parameterValues).toEqual(expect.arrayContaining([
      { name: 'target', source: 'deviceCustomField', withheld: false, value: 'C:\\Temp' },
    ]));
    await approve(s, e1);

    // A script's output on the device changes the field after approval.
    expect((await deviceWritesField(s, 'C:\\Windows'))?.applied).toEqual(['cleanup_target']);

    const run = await call(`/${s.suggestionId}/execute`, 'POST');
    expect(run.status).toBe(403);
    expect((await run.json()).error).toMatch(/request approval again/);
    expect(dispatchCalls.scripts).toBe(0);
    const elevation = await readElevation(e1);
    expect(elevation.status).toBe('revoked');
    expect(elevation.revokedByUserId).toBe(s.userId);
    expect((await readSuggestion(s.suggestionId)).elevationRequestId).toBeNull();
  });

  it('reaches dispatch when the device values are as approved', async () => {
    const s = await seedHighRiskScript({ readsCustomField: true });
    await deviceWritesField(s, 'C:\\Temp');
    const e1 = await requestApproval(s.suggestionId);
    await approve(s, e1);
    const run = await call(`/${s.suggestionId}/execute`, 'POST');
    expect(run.status).toBe(422);
    expect(dispatchCalls.scripts).toBe(1);
  });

  it('refuses to request approval while a parameter the script reads has no value on the device', async () => {
    const s = await seedHighRiskScript({ readsCustomField: true });
    const res = await call(`/${s.suggestionId}/elevation-request`, 'POST');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/"target"/);
    expect((await readSuggestion(s.suggestionId)).elevationRequestId).toBeNull();
  });

  it('a request denied in PAM no longer blocks a new request for the suggestion', async () => {
    const s = await seedHighRiskScript();
    const e1 = await requestApproval(s.suggestionId);
    expect((await respond(s, e1, 'deny')).status).toBe(200);
    expect((await readElevation(e1)).status).toBe('denied');
    const e2 = await requestApproval(s.suggestionId);
    expect(e2).not.toBe(e1);
    expect((await readSuggestion(s.suggestionId)).elevationRequestId).toBe(e2);
    expect((await readElevation(e1)).status).toBe('denied');
    await approve(s, e2);
    const run = await call(`/${s.suggestionId}/execute`, 'POST');
    expect(run.status).toBe(422);
    expect(dispatchCalls.scripts).toBe(1);
  });
});
