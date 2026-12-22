import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const AGENT_ID = 'agent-001';
const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(),
    transaction: vi.fn(),
  },
  // #13612: the route opens its own short org context (passthrough here).
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../db/schema', () => ({
  devices: { id: 'id', agentId: 'agent_id', orgId: 'org_id', hostname: 'hostname' },
  deviceSessions: {
    id: 'id',
    orgId: 'org_id',
    deviceId: 'device_id',
    username: 'username',
    sessionType: 'session_type',
    osSessionId: 'os_session_id',
    loginAt: 'login_at',
    logoutAt: 'logout_at',
    durationSeconds: 'duration_seconds',
    idleMinutes: 'idle_minutes',
    activityState: 'activity_state',
    loginPerformanceSeconds: 'login_performance_seconds',
    isActive: 'is_active',
    lastActivityAt: 'last_activity_at',
    updatedAt: 'updated_at',
  },
}));

vi.mock('../../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
}));

const recordAgentIngestSubmission = vi.hoisted(() => vi.fn());
vi.mock('../metrics', () => ({ recordAgentIngestSubmission }));

vi.mock('../../services/eventBus', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../middleware/requireAgentRole', () => ({
  requireAgentRole: vi.fn((_c: unknown, next: () => Promise<void>) => next()),
}));

vi.mock('../../services/callerVerification/loginObservation', async (importOriginal) => ({
  // The predicate is pure and decides whether the route takes the device lock,
  // so keep the real one; only the DB-writing observer is mocked.
  isObservablePrincipal: (await importOriginal<typeof import('../../services/callerVerification/loginObservation')>()).isObservablePrincipal,
  observeSessionPrincipal: vi.fn(),
}));

vi.mock('./helpers', () => ({
  sanitizeTimestamp: vi.fn((value: string | undefined) => (value ? new Date(value) : null)),
}));

import { db } from '../../db';
import { sessionsRoutes } from './sessions';
import { observeSessionPrincipal } from '../../services/callerVerification/loginObservation';
import { writeAuditEvent } from '../../services/auditEvents';

// #6354 W02: when a report carries OS identity, the device row is
// share-locked (a second read) so an org move cannot interleave with login
// observation. Reports without identity take no lock.
const deviceLockModes: string[] = [];
function mockDeviceLookup() {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue([{ id: DEVICE_ID, orgId: 'org-1', hostname: 'host-1' }]),
      }),
    }),
  } as any);
}
function mockDeviceLock(orgId = 'org-1') {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue({
          for: vi.fn(async (mode: string) => {
            deviceLockModes.push(mode);
            return [{ orgId }];
          }),
        }),
      }),
    }),
  } as any);
}

describe('PUT /agents/:id/sessions', () => {
  let app: Hono;
  let insertedValues: any[];
  let updatedValues: any[];

  function mockTransaction(existingActive: any[] = []) {
    vi.mocked(db.transaction).mockImplementation(async (fn: any) => {
      const tx = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue(existingActive),
          }),
        }),
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation((vals: any) => {
            insertedValues.push(vals);
            return Promise.resolve(undefined);
          }),
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((vals: any) => {
            updatedValues.push(vals);
            return { where: vi.fn().mockResolvedValue(undefined) };
          }),
        }),
      };
      return fn(tx);
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    insertedValues = [];
    updatedValues = [];
    app = new Hono();
    // agentAuth sets this in production; the route refuses a token whose
    // device/org do not match the URL before trusting any identity evidence.
    app.use('*', async (c, next) => { c.set('agent', { agentId: AGENT_ID, orgId: 'org-1' } as never); await next(); });
    app.route('/agents', sessionsRoutes);
    mockTransaction();
  });

  it('forwards independent login principal from an authenticated session report', async () => {
    mockDeviceLookup();
    mockDeviceLock();
    const principal = { sid: 'S-1-5-21-1', username: 'alex', upn: 'alex@example.com' };
    const response = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: [], events: [{ type: 'login', username: 'alex', sessionType: 'console', principal }] }),
    });
    expect(response.status).toBe(200);
    expect(observeSessionPrincipal).toHaveBeenCalledWith('org-1', { id: DEVICE_ID, hostname: 'host-1' }, 'alex', principal);
  });

  it('share-locks the device only for a report carrying OS identity (#6354 W02)', async () => {
    deviceLockModes.length = 0;
    mockDeviceLookup();
    const plain = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: [], events: [{ type: 'login', username: 'alex', sessionType: 'console' }] }),
    });
    expect(plain.status).toBe(200);
    expect(deviceLockModes).toEqual([]);

    mockDeviceLookup();
    mockDeviceLock();
    const principal = { sid: 'S-1-5-21-1', username: 'alex', upn: 'alex@example.com' };
    const withIdentity = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: [], events: [{ type: 'login', username: 'alex', sessionType: 'console', principal }] }),
    });
    expect(withIdentity.status).toBe(200);
    expect(deviceLockModes).toEqual(['share']);
  });

  it('takes no lock for a principal that cannot bind (no UPN) — steady-state report (#6354 W02)', async () => {
    deviceLockModes.length = 0;
    mockDeviceLookup();
    const response = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ username: 'simuser', sessionType: 'ssh', sessionId: '1', principal: { uid: 1000, username: 'simuser' } }],
        events: [{ type: 'login', username: 'simuser', sessionType: 'ssh', principal: { uid: 1000, username: 'simuser' } }],
      }),
    });
    expect(response.status).toBe(200);
    expect(deviceLockModes).toEqual([]);
  });

  it('refuses to observe when the device moved org during the report (#6354 W02)', async () => {
    mockDeviceLookup();
    mockDeviceLock('org-2');
    const principal = { sid: 'S-1-5-21-1', username: 'alex', upn: 'alex@example.com' };
    const response = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: [], events: [{ type: 'login', username: 'alex', sessionType: 'console', principal }] }),
    });
    expect(response.status).toBe(500);
    expect(observeSessionPrincipal).not.toHaveBeenCalled();
  });

  it('rejects a principal that carries both sid and uid', async () => {
    mockDeviceLookup();
    const response = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: [{ username: 'alex', sessionType: 'console', principal: { sid: 'S-1-5-21-1', uid: 1, username: 'alex' } }] }),
    });
    expect(response.status).toBe(400);
    expect(observeSessionPrincipal).not.toHaveBeenCalled();
  });

  it('refuses a token from another org before observation', async () => {
    const foreign = new Hono();
    foreign.use('*', async (c, next) => { c.set('agent', { agentId: AGENT_ID, orgId: 'org-2' } as never); await next(); });
    foreign.route('/agents', sessionsRoutes);
    mockDeviceLookup();
    const response = await foreign.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessions: [] }),
    });
    expect(response.status).toBe(403);
    expect(observeSessionPrincipal).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('stores null idleMinutes when the agent omits it (unknown ≠ 0)', async () => {
    mockDeviceLookup();

    const res = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ username: 'alice', sessionType: 'console', isActive: true }],
        events: [],
      }),
    });

    expect(res.status).toBe(200);
    expect(insertedValues).toHaveLength(1);
    expect(insertedValues[0].idleMinutes).toBeNull();
  });

  it('stores explicit idleMinutes 0 as 0 (measured active)', async () => {
    mockDeviceLookup();

    const res = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ username: 'alice', sessionType: 'console', isActive: true, idleMinutes: 0 }],
        events: [],
      }),
    });

    expect(res.status).toBe(200);
    expect(insertedValues).toHaveLength(1);
    expect(insertedValues[0].idleMinutes).toBe(0);
  });

  it('stores measured idleMinutes as provided', async () => {
    mockDeviceLookup();

    const res = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ username: 'alice', sessionType: 'console', isActive: true, idleMinutes: 23 }],
        events: [],
      }),
    });

    expect(res.status).toBe(200);
    expect(insertedValues[0].idleMinutes).toBe(23);
  });

  it('stores null idleMinutes on the update path too (existing session, agent omits it)', async () => {
    mockDeviceLookup();
    mockTransaction([
      {
        id: 'sess-1',
        username: 'alice',
        sessionType: 'console',
        osSessionId: null,
        loginAt: new Date('2026-06-11T08:00:00Z'),
      },
    ]);

    const res = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ username: 'alice', sessionType: 'console', isActive: true }],
        events: [],
      }),
    });

    expect(res.status).toBe(200);
    expect(insertedValues).toHaveLength(0);
    const sessionUpdate = updatedValues.find((v) => 'idleMinutes' in v);
    expect(sessionUpdate).toBeDefined();
    expect(sessionUpdate.idleMinutes).toBeNull();
  });

  // #4340 — a per-report `agent.sessions.submit` audit was ~11% of audit_logs.
  // The session history itself lives in device_sessions (loginAt/logoutAt per
  // session), so a routine report is only counted, never audited.
  it('does NOT audit a successful sessions report — counts it in the ingest metric', async () => {
    mockDeviceLookup();
    const res = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ username: 'alice', sessionType: 'console', isActive: true }],
        events: [{ type: 'login', username: 'alice', sessionType: 'console' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(writeAuditEvent).not.toHaveBeenCalled();
    expect(recordAgentIngestSubmission).toHaveBeenCalledTimes(1);
    expect(recordAgentIngestSubmission).toHaveBeenCalledWith('sessions', 'success');
  });

  it('counts a failed session write as a failed ingest and still surfaces the error', async () => {
    mockDeviceLookup();
    vi.mocked(db.transaction).mockRejectedValueOnce(new Error('db down'));
    app.onError((_err, c) => c.json({ error: 'boom' }, 500));

    const res = await app.request(`/agents/${AGENT_ID}/sessions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessions: [{ username: 'alice', sessionType: 'console', isActive: true }], events: [] }),
    });

    expect(res.status).toBe(500);
    expect(recordAgentIngestSubmission).toHaveBeenCalledWith('sessions', 'failed');
    expect(recordAgentIngestSubmission).not.toHaveBeenCalledWith('sessions', 'success');
  });
});
