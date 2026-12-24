import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    transaction: vi.fn(),
  },

  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

const testPerms = vi.hoisted(() => ({ current: undefined as unknown }));
const testAuthExtra = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    if (testPerms.current) c.set('permissions', testPerms.current);
    c.set('auth', {
      user: {
        id: '11111111-1111-4111-8111-111111111111',
        email: 'ops@example.com',
        name: 'Ops User',
      },
      scope: 'organization',
      orgId: '22222222-2222-4222-8222-222222222222',
      accessibleOrgIds: ['22222222-2222-4222-8222-222222222222'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
      ...testAuthExtra.current,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../services/eventBus', () => ({
  publishEvent: vi.fn().mockResolvedValue('event-id'),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

const ticketAssignee = vi.hoisted(() => {
  class TicketServiceError extends Error {}
  return { TicketServiceError, assertAssigneeEligible: vi.fn() };
});
vi.mock('../services/ticketService', () => ticketAssignee);

vi.mock('./incidents.helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./incidents.helpers')>();
  return {
    ...actual,
    buildIncidentFeed: vi.fn(),
  };
});

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { db } from '../db';
import { incidentRoutes } from './incidents';
import { publishEvent } from '../services/eventBus';
import { buildIncidentFeed, FeedScopeError } from './incidents.helpers';

function mockSelectSingle(row: unknown) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(row ? [row] : []),
      }),
    }),
  } as any;
}

function mockCountSelect(total: number) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([{ count: total }]),
    }),
  } as any;
}

function mockListSelect(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    }),
  } as any;
}

function mockOrderedSelect(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockResolvedValue(rows),
      }),
    }),
  } as any;
}

function mockContainmentTransaction(incident: unknown, action: unknown, updatedIncident: unknown) {
  vi.mocked(db.transaction).mockImplementationOnce(async (callback: any) => {
    const tx = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue(incident ? [incident] : []) }),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([action]),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([updatedIncident]),
          }),
        }),
      }),
    };
    return callback(tx);
  });
}

function mockCloseTransaction(incident: unknown, updated: unknown) {
  vi.mocked(db.transaction).mockImplementationOnce(async (callback: any) => {
    const tx = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue(incident ? [incident] : []) }),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue(updated ? [updated] : []),
          }),
        }),
      }),
    };
    return callback(tx);
  });
}

function mockEvidenceTransaction(incident: unknown, evidence: unknown) {
  vi.mocked(db.transaction).mockImplementationOnce(async (callback: any) => {
    const tx = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue(incident ? [incident] : []) }),
          }),
        }),
      }),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([evidence]),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(undefined),
        }),
      }),
    };
    return callback(tx);
  });
}

describe('incidentRoutes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    testPerms.current = undefined;
    testAuthExtra.current = {};
    app = new Hono();
    app.route('/incidents', incidentRoutes);
  });

  it('creates an incident from POST /incidents', async () => {
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            {
              id: '33333333-3333-4333-8333-333333333333',
              orgId: '22222222-2222-4222-8222-222222222222',
              title: 'Ransomware behavior detected',
              classification: 'malware',
              severity: 'p1',
              status: 'detected',
              relatedAlerts: [],
              affectedDevices: [],
            },
          ]),
        }),
      }),
    } as any);

    const res = await app.request('/incidents', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        title: 'Ransomware behavior detected',
        classification: 'malware',
        severity: 'p1',
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.id).toBe('33333333-3333-4333-8333-333333333333');
    expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(
      'incident.created',
      '22222222-2222-4222-8222-222222222222',
      expect.any(Object),
      'incidents-route',
      expect.any(Object),
    );
  });

  it('persists sourceType/sourceRef when promoting an EDR finding', async () => {
    const valuesMock = vi.fn().mockReturnValue({
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([
          {
            id: '33333333-3333-4333-8333-333333333333',
            orgId: '22222222-2222-4222-8222-222222222222',
            title: 'Huntress: Suspicious login',
            classification: 'huntress-incident',
            severity: 'p1',
            status: 'detected',
            relatedAlerts: [],
            affectedDevices: [],
            sourceType: 'huntress_incident',
            sourceRef: 'hunt-abc-123',
          },
        ]),
      }),
    });
    vi.mocked(db.insert).mockReturnValueOnce({ values: valuesMock } as any);

    const res = await app.request('/incidents', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        title: 'Huntress: Suspicious login',
        classification: 'huntress-incident',
        severity: 'p1',
        sourceType: 'huntress_incident',
        sourceRef: 'hunt-abc-123',
      }),
    });

    expect(res.status).toBe(201);
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: 'huntress_incident',
        sourceRef: 'hunt-abc-123',
      })
    );
  });

  it('returns 409 (not 500) when the same EDR finding is promoted twice', async () => {
    // The route uses .onConflictDoNothing().returning() rather than catching a
    // raised 23505: withDbAccessContext wraps the request in a postgres.js
    // transaction that re-throws the original error at commit time even after
    // it's caught, turning a mapped 409 back into a raw 500 (see
    // createCatalogItem in catalogService.ts). Zero returned rows is how the
    // route detects the duplicate `incidents_source_ref_unique` collision.
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([]),
        }),
      }),
    } as any);

    const res = await app.request('/incidents', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        title: 'Huntress: Suspicious login',
        classification: 'huntress-incident',
        severity: 'p1',
        sourceType: 'huntress_incident',
        sourceRef: 'hunt-abc-123',
      }),
    });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/already been promoted/i);
  });

  // #8166 A4: EDR-framework promotion verifies sourceRef server-side.
  describe('promoting an EDR-framework detection (edr_detection)', () => {
    const DET_ID = 'abcdef44-4444-4444-8444-44444444abcd';
    const DEV_A = '55555555-5555-4555-8555-555555555555';
    const DEV_B = '66666666-6666-4666-8666-666666666666';
    const SITE_A = '77777777-7777-4777-8777-777777777777';
    const SITE_B = '88888888-8888-4888-8888-888888888888';
    const restrictedToSiteA = { permissions: [], partnerId: null, orgId: null, roleId: 'r', scope: 'organization', allowedSiteIds: [SITE_A] };
    const promote = (sourceRef: unknown) => app.request('/incidents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({
        title: 'EDR: Trojan detected', classification: 'malware', severity: 'p2',
        sourceType: 'edr_detection', ...(sourceRef === undefined ? {} : { sourceRef }),
      }),
    });
    const insertReturning = (rows: unknown[]) => {
      const values = vi.fn().mockReturnValue({
        onConflictDoNothing: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue(rows) }),
      });
      vi.mocked(db.insert).mockReturnValueOnce({ values } as any);
      return values;
    };
    const devicesSelect = (rows: unknown[]) => ({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
    }) as any;
    const detection = (over: Record<string, unknown> = {}) => ({
      id: DET_ID, breezeDeviceId: DEV_A, deviceDetachedAt: null, lastSiteId: null, ...over,
    });
    const created = {
      id: '33333333-3333-4333-8333-333333333333', orgId: '22222222-2222-4222-8222-222222222222',
      title: 'EDR: Trojan detected', classification: 'malware', severity: 'p2', status: 'detected',
      relatedAlerts: [], affectedDevices: [], sourceType: 'edr_detection', sourceRef: DET_ID,
    };

    it('promotes a visible detection (201) with source_type edr_detection', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockSelectSingle(detection()));
      const values = insertReturning([created]);
      const res = await promote(DET_ID);
      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ sourceType: 'edr_detection', sourceRef: DET_ID }));
    });

    it('stores the canonical (lowercase) detection id so an uppercase sourceRef cannot dodge the unique index', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockSelectSingle(detection()));
      const values = insertReturning([created]);
      const res = await promote(DET_ID.toUpperCase());
      expect(res.status).toBe(201);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ sourceRef: DET_ID }));
    });

    it('the detection lookup is pinned to the incident org, the id and live rows', async () => {
      const where = vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) });
      vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) } as any);
      await promote(DET_ID);
      const { PgDialect } = await import('drizzle-orm/pg-core');
      const q = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
      expect(q.sql).toContain('"edr_detections"."id" = $');
      expect(q.sql).toContain('"edr_detections"."org_id" = $');
      expect(q.sql).toContain('"edr_detections"."detached_at" is null');
      expect(q.params).toEqual(expect.arrayContaining([DET_ID, '22222222-2222-4222-8222-222222222222']));
    });

    it('a second promotion of the same detection is a 409', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockSelectSingle(detection()));
      insertReturning([]);
      const res = await promote(DET_ID);
      expect(res.status).toBe(409);
    });

    it('a detection id not visible in the incident org (foreign org / tombstone) is a 404 and inserts nothing', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockSelectSingle(null));
      const res = await promote(DET_ID);
      expect(res.status).toBe(404);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('a non-uuid or missing sourceRef is a 400 and touches nothing', async () => {
      for (const ref of ['not-a-uuid', undefined]) {
        const res = await promote(ref);
        expect(res.status).toBe(400);
      }
      expect(db.select).not.toHaveBeenCalled();
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('a site-restricted caller cannot promote another site detection (403, no insert)', async () => {
      testPerms.current = restrictedToSiteA;
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSelectSingle(detection({ breezeDeviceId: DEV_B })))
        .mockReturnValueOnce(devicesSelect([{ id: DEV_A, siteId: SITE_A }, { id: DEV_B, siteId: SITE_B }]));
      const res = await promote(DET_ID);
      expect(res.status).toBe(403);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('a site-restricted caller cannot promote a detection detached from another site', async () => {
      testPerms.current = restrictedToSiteA;
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSelectSingle(detection({ breezeDeviceId: null, deviceDetachedAt: new Date(), lastSiteId: SITE_B })))
        .mockReturnValueOnce(devicesSelect([{ id: DEV_A, siteId: SITE_A }]));
      const res = await promote(DET_ID);
      expect(res.status).toBe(403);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('a site-restricted caller may promote a detection on an allowed-site device', async () => {
      testPerms.current = restrictedToSiteA;
      vi.mocked(db.select)
        .mockReturnValueOnce(mockSelectSingle(detection()))
        .mockReturnValueOnce(devicesSelect([{ id: DEV_A, siteId: SITE_A }]));
      insertReturning([created]);
      const res = await promote(DET_ID);
      expect(res.status).toBe(201);
    });
  });

  it('rejects high-risk containment without approvalRef', async () => {
    const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/contain', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        actionType: 'network_isolation',
        description: 'Isolate host from network',
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/approvalRef/i);
  });

  it('does not mark incident contained for failed containment actions', async () => {
    mockContainmentTransaction(
      {
        id: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
        title: 'Credential compromise',
        status: 'analyzing',
        timeline: [],
      },
      {
        id: 'action-1',
        actionType: 'process_kill',
        executedBy: 'user',
        status: 'failed',
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        status: 'analyzing',
      }
    );

    const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/contain', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        actionType: 'process_kill',
        description: 'Kill suspicious process',
        status: 'failed',
        approvalRef: 'APPROVE-001',
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.incident.status).toBe('analyzing');
    expect(vi.mocked(publishEvent)).not.toHaveBeenCalledWith(
      'incident.contained',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('lists incidents with pagination metadata', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(mockCountSelect(2))
      .mockReturnValueOnce(mockListSelect([
        {
          id: 'i-1',
          title: 'Incident 1',
          status: 'detected',
        },
        {
          id: 'i-2',
          title: 'Incident 2',
          status: 'contained',
        },
      ]));

    const res = await app.request('/incidents?page=1&limit=2', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pagination.total).toBe(2);
    expect(body.data).toHaveLength(2);
  });

  it('denies list access when organization query is outside org scope', async () => {
    const res = await app.request('/incidents?orgId=99999999-9999-4999-8999-999999999999', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/denied/i);
  });

  it('rejects hash/content mismatch during evidence upload', async () => {
    const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/evidence', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        evidenceType: 'log',
        storagePath: 's3://incident-evidence/org-1/log.txt',
        hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        contentBase64: 'aGVsbG8=',
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/hash/i);
  });

  it('stores evidence when content hash is computed server-side', async () => {
    mockEvidenceTransaction({
      id: '33333333-3333-4333-8333-333333333333',
      orgId: '22222222-2222-4222-8222-222222222222',
      title: 'Credential compromise',
      status: 'analyzing',
      timeline: [],
    }, {
      id: 'evidence-1',
      evidenceType: 'log',
      storagePath: 's3://incident-evidence/org-1/log.txt',
      hash: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      hashAlgorithm: 'sha256',
    });

    const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/evidence', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        evidenceType: 'log',
        storagePath: 's3://incident-evidence/org-1/log.txt',
        contentBase64: 'aGVsbG8=',
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.hashAlgorithm).toBe('sha256');
  });

  it('rejects close transition from analyzing', async () => {
    mockCloseTransaction(
      {
        id: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
        title: 'Credential compromise',
        status: 'analyzing',
        timeline: [],
      },
      null
    );

    const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/close', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        summary: 'Attempted premature close',
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/Cannot transition/i);
  });

  it('closes an incident from POST /incidents/:id/close', async () => {
    mockCloseTransaction(
      {
        id: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
        title: 'Credential compromise',
        status: 'contained',
        timeline: [],
      },
      {
        id: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
        title: 'Credential compromise',
        status: 'closed',
        resolvedAt: new Date('2026-02-26T10:00:00.000Z'),
        closedAt: new Date('2026-02-26T10:00:00.000Z'),
      }
    );

    const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/close', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token',
      },
      body: JSON.stringify({
        summary: 'Credentials rotated and endpoint restored',
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('closed');
    expect(vi.mocked(publishEvent)).toHaveBeenCalledWith(
      'incident.closed',
      '22222222-2222-4222-8222-222222222222',
      expect.any(Object),
      'incidents-route',
      expect.any(Object),
    );
  });

  it('GET /incidents/feed returns the unified union with pagination', async () => {
    vi.mocked(buildIncidentFeed).mockResolvedValueOnce({
      rows: [
        {
          kind: 'tracked',
          source: 'breeze',
          sourceId: 'i-1',
          title: 'Test incident',
          severity: 'p1',
          edrStatus: null,
          status: 'detected',
          deviceId: null,
          detectedAt: new Date().toISOString(),
          trackedIncidentId: 'i-1',
          linkOut: null,
          integrationDisconnected: false,
        },
      ],
      total: 1,
    });

    const res = await app.request('/incidents/feed?limit=25', {
      headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      data: expect.any(Array),
      pagination: { page: 1, limit: 25 },
    });
  });

  it('GET /incidents/feed surfaces scope errors as their status', async () => {
    vi.mocked(buildIncidentFeed).mockRejectedValueOnce(
      new FeedScopeError(403, 'Access to this organization denied')
    );

    const res = await app.request('/incidents/feed?orgId=00000000-0000-0000-0000-000000000999', {
      headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(403);
  });

  it.each([[[{ name: 'Alex Doe' }], 'Alex Doe'], [[], null]])('GET /incidents/:id names the assignee when the caller can read them (%j)', async (people, expected) => {
    vi.mocked(db.select)
      .mockReturnValueOnce(mockSelectSingle({
        id: '33333333-3333-4333-8333-333333333333', orgId: '22222222-2222-4222-8222-222222222222',
        title: 'Assigned', timeline: [], assignedTo: '88888888-8888-4888-8888-888888888888',
      }))
      .mockReturnValueOnce(mockOrderedSelect([]))
      .mockReturnValueOnce(mockOrderedSelect([]))
      .mockReturnValueOnce(mockSelectSingle(people[0]));
    const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333', { method: 'GET' });
    expect(res.status).toBe(200);
    expect((await res.json()).incident.assigneeName).toBe(expected);
  });

  it('builds incident report with evidence and action summaries', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(mockSelectSingle({
        id: '33333333-3333-4333-8333-333333333333',
        orgId: '22222222-2222-4222-8222-222222222222',
        title: 'Credential compromise',
        classification: 'identity',
        severity: 'p1',
        status: 'closed',
        summary: 'Resolved',
        detectedAt: new Date('2026-02-26T09:00:00.000Z'),
        containedAt: new Date('2026-02-26T09:15:00.000Z'),
        resolvedAt: new Date('2026-02-26T10:00:00.000Z'),
        closedAt: new Date('2026-02-26T10:10:00.000Z'),
        timeline: [],
      }))
      .mockReturnValueOnce(mockOrderedSelect([
        {
          id: 'ev-1',
          evidenceType: 'log',
        },
        {
          id: 'ev-2',
          evidenceType: 'log',
        },
      ]))
      .mockReturnValueOnce(mockOrderedSelect([
        {
          id: 'ac-1',
          status: 'completed',
          reversible: true,
        },
        {
          id: 'ac-2',
          status: 'failed',
          reversible: false,
        },
      ]));

    const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/report', {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.evidenceSummary.total).toBe(2);
    expect(body.report.actionSummary.completed).toBe(1);
    expect(body.report.actionSummary.failed).toBe(1);
  });

  describe('site-restricted callers see only incidents naming a device in their sites', () => {
    const dialect = new PgDialect();
    const render = (where: unknown) => dialect.sqlToQuery(where as SQL);
    const SITE_A = '55555555-5555-4555-8555-555555555555';

    it('GET /incidents narrows both the count and the page by the caller sites', async () => {
      testAuthExtra.current = { allowedSiteIds: [SITE_A] };
      const countSel = mockCountSelect(0);
      const listSel = mockListSelect([]);
      vi.mocked(db.select).mockReturnValueOnce(countSel).mockReturnValueOnce(listSel);

      const res = await app.request('/incidents', { method: 'GET' });
      expect(res.status).toBe(200);

      const countWhere = countSel.from.mock.results[0].value.where.mock.calls[0][0];
      const listWhere = listSel.from.mock.results[0].value.where.mock.calls[0][0];
      for (const where of [countWhere, listWhere]) {
        const q = render(where);
        expect(q.sql).toMatch(/exists \(select 1 from "devices"/i);
        expect(q.sql).toContain('"devices"."site_id" in');
        expect(q.params).toContain(SITE_A);
      }
    });

    it('GET /incidents for an unrestricted caller adds no device predicate', async () => {
      const countSel = mockCountSelect(0);
      const listSel = mockListSelect([]);
      vi.mocked(db.select).mockReturnValueOnce(countSel).mockReturnValueOnce(listSel);

      const res = await app.request('/incidents', { method: 'GET' });
      expect(res.status).toBe(200);
      const listWhere = listSel.from.mock.results[0].value.where.mock.calls[0][0];
      if (listWhere) expect(render(listWhere).sql).not.toMatch(/"devices"/);
    });

    it('GET /incidents/:id loads the incident through the same site predicate', async () => {
      testAuthExtra.current = { allowedSiteIds: [SITE_A] };
      const single = mockSelectSingle(null);
      vi.mocked(db.select).mockReturnValueOnce(single);

      const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333', { method: 'GET' });
      expect(res.status).toBe(404);
      const where = single.from.mock.results[0].value.where.mock.calls[0][0];
      const q = render(where);
      expect(q.sql).toContain('"devices"."site_id" in');
      expect(q.params).toContain(SITE_A);
    });

    function mockLookupTransaction() {
      const where = vi.fn().mockReturnValue({ limit: vi.fn().mockReturnValue({ for: vi.fn().mockResolvedValue([]) }) });
      vi.mocked(db.transaction).mockImplementationOnce(async (callback: any) =>
        callback({ select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where }) }) }));
      return where;
    }

    it('POST /incidents/:id/close loads the incident through the site predicate', async () => {
      testAuthExtra.current = { allowedSiteIds: [SITE_A] };
      const where = mockLookupTransaction();
      const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ summary: 'Credentials rotated' }),
      });
      expect(res.status).toBe(404);
      const q = render(where.mock.calls[0]![0]);
      expect(q.sql).toContain('"devices"."site_id" in');
      expect(q.params).toContain(SITE_A);
    });

    it('POST /incidents/:id/contain loads the incident through the site predicate', async () => {
      testAuthExtra.current = { allowedSiteIds: [SITE_A] };
      const where = mockLookupTransaction();
      const res = await app.request('/incidents/33333333-3333-4333-8333-333333333333/contain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionType: 'block_ip', description: 'Block the address at the firewall' }),
      });
      expect(res.status).toBe(404);
      const q = render(where.mock.calls[0]![0]);
      expect(q.sql).toContain('"devices"."site_id" in');
      expect(q.params).toContain(SITE_A);
    });

    it('a caller with an empty site list sees no incidents', async () => {
      testAuthExtra.current = { allowedSiteIds: [] };
      const countSel = mockCountSelect(0);
      const listSel = mockListSelect([]);
      vi.mocked(db.select).mockReturnValueOnce(countSel).mockReturnValueOnce(listSel);

      const res = await app.request('/incidents', { method: 'GET' });
      expect(res.status).toBe(200);
      const listWhere = listSel.from.mock.results[0].value.where.mock.calls[0][0];
      expect(render(listWhere).sql).toMatch(/exists \(select 1 from "devices"/i);
    });
  });

  describe('incident create checks related ids belong to the org', () => {
    const DEVICE = '66666666-6666-4666-8666-666666666666';
    const ALERT = '77777777-7777-4777-8777-777777777777';
    const ASSIGNEE = '88888888-8888-4888-8888-888888888888';

    let lookupWheres: SQL[] = [];
    function mockLookup(rows: unknown[]) {
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn((w: SQL) => { lookupWheres.push(w); return Promise.resolve(rows); }),
          innerJoin: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(rows) }),
          }),
        }),
      } as any;
    }

    function mockOrgPartner() {
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([{ partnerId: 'p-1' }]) }),
        }),
      } as any;
    }

    function mockInsertOk() {
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{
              id: '33333333-3333-4333-8333-333333333333',
              orgId: '22222222-2222-4222-8222-222222222222',
              title: 'Suspicious activity',
              classification: 'malware',
              severity: 'p2',
              status: 'detected',
              relatedAlerts: [ALERT],
              affectedDevices: [DEVICE],
            }]),
          }),
        }),
      } as any);
    }

    const base = { title: 'Suspicious activity', classification: 'malware', severity: 'p2' };
    const post = (body: unknown) => app.request('/incidents', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const ORG = '22222222-2222-4222-8222-222222222222';
    const dialect = new PgDialect();
    beforeEach(() => { lookupWheres = []; });

    it('a foreign affectedDevices id is a 400 and inserts nothing', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockLookup([]));
      const res = await post({ ...base, affectedDevices: [DEVICE] });
      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
      const q = dialect.sqlToQuery(lookupWheres[0]!);
      expect(q.sql).toContain('"devices"."org_id" = $1');
      expect(q.params[0]).toBe(ORG);
    });

    it('a site-restricted caller has the device lookup narrowed to its sites', async () => {
      testAuthExtra.current = { allowedSiteIds: ['55555555-5555-4555-8555-555555555555'] };
      vi.mocked(db.select).mockReturnValueOnce(mockLookup([]));
      const res = await post({ ...base, affectedDevices: [DEVICE] });
      expect(res.status).toBe(400);
      const q = dialect.sqlToQuery(lookupWheres[0]!);
      expect(q.sql).toContain('"devices"."site_id" in');
      expect(q.params).toContain('55555555-5555-4555-8555-555555555555');
    });

    it('a foreign relatedAlerts id is a 400 and inserts nothing', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockLookup([]));
      const res = await post({ ...base, relatedAlerts: [ALERT] });
      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
      const q = dialect.sqlToQuery(lookupWheres[0]!);
      expect(q.sql).toContain('"alerts"."org_id" = $1');
      expect(q.params[0]).toBe(ORG);
    });

    it('an assignee the ticket assignment rule refuses is a 400 and inserts nothing', async () => {
      vi.mocked(db.select).mockReturnValueOnce(mockOrgPartner());
      ticketAssignee.assertAssigneeEligible.mockRejectedValueOnce(new ticketAssignee.TicketServiceError('no'));
      const res = await post({ ...base, assignedTo: ASSIGNEE });
      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
      expect(ticketAssignee.assertAssigneeEligible)
        .toHaveBeenCalledWith(ASSIGNEE, 'p-1', '22222222-2222-4222-8222-222222222222');
    });

    it('ids that all belong to the org are stored (201)', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(mockLookup([{ id: ALERT }]))
        .mockReturnValueOnce(mockLookup([{ id: DEVICE }]))
        .mockReturnValueOnce(mockOrgPartner());
      ticketAssignee.assertAssigneeEligible.mockResolvedValueOnce(undefined);
      mockInsertOk();
      const res = await post({ ...base, relatedAlerts: [ALERT], affectedDevices: [DEVICE, DEVICE], assignedTo: ASSIGNEE });
      expect(res.status).toBe(201);
      expect(db.insert).toHaveBeenCalledTimes(1);
    });
  });

});
