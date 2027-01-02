/**
 * Agent tool grants W2 (#13236), T2.7: `ai_agents.tool_capabilities_chosen`
 * has NO effect on authority, proven through the real paths on Postgres.
 *
 * Two partners each create a triage baseline through the real POST route with
 * the SAME explicit grant G (every `tickets` operation except X, plus one
 * operation Y of another capability). Partner A records nothing as chosen;
 * partner B records every capability. Then, for both:
 *   - the stored `tool_allowlist` is G exactly;
 *   - admission (`createAndEnqueueAgentRun`) writes deep-equal
 *     `policy_snapshot.effective` objects with no chosen key at any depth;
 *   - dispatch (the guardrail policy built from the snapshot as `runLoop.ts`
 *     builds it) denies X on the allowlist and grants Y;
 *   - release (`checkAgentReleaseAuthority`, snapshot + live policy) passes Y
 *     and refuses X on the allowlist.
 * A metadata-only PATCH of the record after admission changes none of that.
 * A sensitivity control (widening the allowlist itself) changes all of it,
 * proving the comparisons can fail.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import type { AiAgentPolicy } from '@breeze/shared';
import { aiAgentsRoutes } from '../../routes/aiAgents';
import { db, withSystemDbAccessContext } from '../../db';
import { aiAgentRuns, aiAgents, devices, type ActionIntent } from '../../db/schema';
import { createAccessToken, type TokenPayload } from '../../services/jwt';
import '../../services/aiTools'; // populates the tool registry the guardrail reads
import { checkAgentGuardrails, TIER1_NON_READONLY_TOOLS, TOOL_ACTION_INPUT_KEYS, type AgentGuardrailPolicy } from '../../services/aiGuardrails';
import { buildAgentToolCatalog } from '../../services/aiAgents/agentToolCatalog';
import { AGENT_CAPABILITIES } from '../../services/aiAgents/agentCapabilities';
import {
  createAndEnqueueAgentRun,
  registerAgentRunEnqueuer,
  type AgentRunEnqueuer,
} from '../../services/aiAgents/runService';
import { checkAgentReleaseAuthority } from '../../services/actionIntents/agentReleaseAuthority';
import { createIntegrationTestClient, createSite } from './db-utils';
import { usePlatformAiKeyPlaceholder } from './helpers/platformAiKey';

usePlatformAiKeyPlaceholder();

interface Op { tool: string; action: string | null; key: string }

function mutatingOpsOf(capability: string): Op[] {
  return buildAgentToolCatalog().tools
    .filter((t) => t.capability === capability && !t.name.startsWith('flow__'))
    .flatMap((t) => t.operations.filter((o) => !o.readOnly).map((o) => ({ tool: t.name, action: o.action, key: o.key })));
}

const TICKETS = mutatingOpsOf('tickets');
const X = TICKETS[0]!;
const Y = mutatingOpsOf('alerts_monitoring')[0]!;
const G = [...TICKETS.slice(1).map((o) => o.key), Y.key];

const DENY = (op: Op) => ({
  disposition: 'deny',
  reason: `Tool "${op.tool}"${op.action ? `:${op.action}` : ''} is not in the agent's allowlist`,
});
const GRANTED = (op: Op) => (TIER1_NON_READONLY_TOOLS.has(op.tool)
  ? { disposition: 'allow', reason: undefined }
  : { disposition: 'propose', reason: `Tool "${op.tool}" mutates; shadow mode records a proposal instead of executing` });

function argsFor(op: Op, deviceId: string): Record<string, unknown> {
  const input: Record<string, unknown> = { deviceId };
  if (op.action !== null) input[TOOL_ACTION_INPUT_KEYS[op.tool] ?? 'action'] = op.action;
  return input;
}

function buildApp(): Hono {
  const app = new Hono();
  app.route('/api/v1/ai/agents', aiAgentsRoutes);
  return app;
}

async function partnerAdminClient(app: Hono) {
  const seeded = await createIntegrationTestClient(app, { scope: 'partner' });
  const { partner, organization, user, role } = seeded.env;
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: null, partnerId: partner.id,
    scope: 'partner', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  } as Omit<TokenPayload, 'type'>);
  const req = (method: string, path: string, body?: unknown) => Promise.resolve(app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const site = await createSite({ orgId: organization.id });
  const unique = randomUUID().slice(0, 8);
  const [device] = await withSystemDbAccessContext(() => db.insert(devices).values({
    orgId: organization.id, siteId: site.id, agentId: `chosen-agent-${unique}`, hostname: `chosen-host-${unique}`,
    osType: 'linux', osVersion: '22.04', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'online',
  }).returning({ id: devices.id }));
  return {
    orgId: organization.id,
    siteId: site.id,
    deviceId: device!.id,
    post: (path: string, body: unknown) => req('POST', path, body),
    patch: (path: string, body: unknown) => req('PATCH', path, body),
  };
}

type Client = Awaited<ReturnType<typeof partnerAdminClient>>;

async function createBaseline(client: Client, chosen: string[]): Promise<string> {
  const res = await client.post('/api/v1/ai/agents', {
    ownerScope: 'partner', kind: 'triage', name: 'Triage', mode: 'shadow', enabled: true,
    toolAllowlist: G, toolCapabilitiesChosen: chosen,
    limits: { maxConcurrentRuns: 5, maxRunsPerHour: 50, maxBudgetCentsPerDay: 1000 },
    cooldownSeconds: 0,
  });
  expect(res.status).toBe(201);
  const body = await res.json() as { data: { id: string; toolCapabilitiesChosen: string[] } };
  expect(body.data.toolCapabilitiesChosen).toEqual([...chosen].sort());
  return body.data.id;
}

async function storedAgent(agentId: string) {
  const [row] = await withSystemDbAccessContext(() =>
    db.select({ toolAllowlist: aiAgents.toolAllowlist, chosen: aiAgents.toolCapabilitiesChosen })
      .from(aiAgents).where(eq(aiAgents.id, agentId)));
  return row!;
}

async function admit(client: Client): Promise<string> {
  const result = await createAndEnqueueAgentRun({
    orgId: client.orgId, kind: 'triage', triggerKind: 'manual', deviceId: client.deviceId, dedupeKey: `manual:${randomUUID()}`,
  });
  if (!result.created) throw new Error(`expected the run to be admitted, got skip "${result.skipped}"`);
  return result.run.id;
}

async function readRun(runId: string) {
  const [row] = await withSystemDbAccessContext(() =>
    db.select({
      agentId: aiAgentRuns.agentId,
      orgId: aiAgentRuns.orgId,
      deviceId: aiAgentRuns.deviceId,
      modeAtStart: aiAgentRuns.modeAtStart,
      snapshot: aiAgentRuns.policySnapshot,
      snapshotText: sql<string>`${aiAgentRuns.policySnapshot}::text`,
    }).from(aiAgentRuns).where(eq(aiAgentRuns.id, runId)));
  return row!;
}

const effectiveOf = (run: Awaited<ReturnType<typeof readRun>>) =>
  (run.snapshot as unknown as { effective: AiAgentPolicy }).effective;

/** As `runLoop.ts` builds it from THE run's snapshot. */
function dispatch(run: Awaited<ReturnType<typeof readRun>>, siteId: string, op: Op) {
  const effective = effectiveOf(run);
  const policy: AgentGuardrailPolicy = {
    enabled: effective.enabled,
    mode: run.modeAtStart,
    toolAllowlist: effective.toolAllowlist,
    protectedResources: effective.protectedResources,
    deviceId: run.deviceId,
    deviceSiteId: siteId,
  };
  const r = checkAgentGuardrails(op.tool, argsFor(op, run.deviceId!), policy);
  return { disposition: r.disposition, reason: r.reason };
}

/** An agent-originated, human-decided intent for `op` on `runId`. Release
 *  reads only these fields; X could never be created through the intent
 *  service (its creation-time guardrail refuses it), which is the point. */
function intentFor(runId: string, run: Awaited<ReturnType<typeof readRun>>, op: Op): ActionIntent {
  return {
    id: randomUUID(),
    orgId: run.orgId,
    requestingAgentRunId: runId,
    originPrincipalId: run.agentId,
    actionName: op.tool,
    arguments: argsFor(op, run.deviceId!),
    scopeKind: null,
    scopeDeviceId: null,
    scopeTicketId: null,
    decidedVia: 'human',
  } as unknown as ActionIntent;
}

async function release(intent: ActionIntent) {
  const r = await checkAgentReleaseAuthority(intent);
  const details = (r as { details?: { reason?: string } }).details;
  return { ok: r.ok, errorCode: (r as { errorCode?: string }).errorCode, reason: details?.reason };
}

const ALLOWLIST_REFUSAL = (op: Op) => ({ ok: false, errorCode: 'agent_policy_denied', reason: DENY(op).reason });

function hasKeyAtAnyDepth(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((v) => hasKeyAtAnyDepth(v, key));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => k === key || hasKeyAtAnyDepth(v, key));
  }
  return false;
}

beforeEach(() => {
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  const enqueuer: AgentRunEnqueuer = async (runId) => ({ enqueued: true, jobId: `agent-run:${runId}` });
  registerAgentRunEnqueuer(enqueuer);
});

afterEach(() => {
  registerAgentRunEnqueuer(null);
  vi.unstubAllEnvs();
});

describe('tool_capabilities_chosen has no effect on authority (agent tool grants W2, T2.7)', () => {
  it('the fixture is meaningful: X is a tickets operation outside G, Y is inside it', () => {
    expect(TICKETS.length).toBeGreaterThan(1);
    expect(G).not.toContain(X.key);
    expect(G).toContain(Y.key);
  });

  it('identical grants, different records: same stored allowlist, snapshot, dispatch and release; a record PATCH changes nothing; widening the allowlist changes everything', async () => {
    const app = buildApp();
    const a = await partnerAdminClient(app);
    const b = await partnerAdminClient(app);
    const agentA = await createBaseline(a, []);
    const agentB = await createBaseline(b, AGENT_CAPABILITIES.map((c) => c.id));

    // Stored allowlist: G exactly, same entries, same order.
    expect((await storedAgent(agentA)).toolAllowlist).toEqual(G);
    expect((await storedAgent(agentB)).toolAllowlist).toEqual(G);
    expect((await storedAgent(agentA)).chosen).toEqual([]);
    expect((await storedAgent(agentB)).chosen).toEqual([...AGENT_CAPABILITIES.map((c) => c.id)].sort());

    // Admission.
    const runA1 = await admit(a);
    const runB1 = await admit(b);
    const rA1 = await readRun(runA1);
    const rB1 = await readRun(runB1);
    expect(effectiveOf(rA1)).toEqual(effectiveOf(rB1));
    expect(effectiveOf(rA1).toolAllowlist).toEqual(G);
    for (const run of [rA1, rB1]) {
      expect(hasKeyAtAnyDepth(run.snapshot, 'toolCapabilitiesChosen')).toBe(false);
      expect(hasKeyAtAnyDepth(run.snapshot, 'tool_capabilities_chosen')).toBe(false);
    }

    // Dispatch.
    for (const [run, site] of [[rA1, a.siteId], [rB1, b.siteId]] as const) {
      expect(dispatch(run, site, X)).toEqual(DENY(X));
      expect(dispatch(run, site, Y)).toEqual(GRANTED(Y));
    }

    // Release (snapshot + live policy).
    const xA = intentFor(runA1, rA1, X);
    const yA = intentFor(runA1, rA1, Y);
    const xB = intentFor(runB1, rB1, X);
    const yB = intentFor(runB1, rB1, Y);
    const releasedA = { x: await release(xA), y: await release(yA) };
    const releasedB = { x: await release(xB), y: await release(yB) };
    expect(releasedA).toEqual(releasedB);
    expect(releasedA.y.ok).toBe(true);
    expect(releasedA.x).toEqual(ALLOWLIST_REFUSAL(X));

    // Metadata-only PATCH after admission.
    const patched = await a.patch(`/api/v1/ai/agents/${agentA}`, { toolCapabilitiesChosen: ['tickets'] });
    expect(patched.status).toBe(200);
    expect((await storedAgent(agentA)).chosen).toEqual(['tickets']);
    expect((await storedAgent(agentA)).toolAllowlist).toEqual(G);
    expect((await readRun(runA1)).snapshotText).toBe(rA1.snapshotText);
    expect({ x: await release(xA), y: await release(yA) }).toEqual(releasedA);
    const rA2 = await readRun(await admit(a));
    expect(effectiveOf(rA2)).toEqual(effectiveOf(rA1));
    expect(dispatch(rA2, a.siteId, X)).toEqual(DENY(X));

    // Sensitivity control: widen the ALLOWLIST itself (no other change). The
    // same comparisons now differ, so they are able to fail.
    const widened = await a.patch(`/api/v1/ai/agents/${agentA}`, { toolAllowlist: [...G, X.key] });
    expect(widened.status).toBe(200);
    expect((await storedAgent(agentA)).toolAllowlist).toEqual([...G, X.key]);
    const runA3 = await admit(a);
    const rA3 = await readRun(runA3);
    expect(effectiveOf(rA3)).not.toEqual(effectiveOf(rA1));
    expect(dispatch(rA3, a.siteId, X)).toEqual(GRANTED(X));
    expect((await release(intentFor(runA3, rA3, X))).ok).toBe(true);
    // The run admitted under G keeps its snapshot: release re-checks it, so
    // its X intent is still refused even though the live policy widened.
    expect(await release(xA)).toEqual(ALLOWLIST_REFUSAL(X));
  });
});
