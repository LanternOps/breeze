/**
 * The assistant's incident reads (the same handlers serve MCP) hand incident
 * content through the one shared narrowing (services/incidentAccess.ts
 * `scopeIncidentsForCaller`), as the REST doors do: the timeline and the
 * report return what the narrowing returned and nothing it dropped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: { select: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_c: unknown, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('./aiDispatch', () => ({ aiQueueCommandForExecution: vi.fn() }));
vi.mock('./eventBus', () => ({ publishEvent: vi.fn() }));

const NARROWED_LINE = { at: '2026-11-01T00:01:00.000Z', type: 'containment_failed', actor: 'brain', summary: 'narrowed' };
const scope = vi.hoisted(() => ({ scopeIncidentsForCaller: vi.fn() }));
vi.mock('./incidentAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./incidentAccess')>()),
  scopeIncidentsForCaller: scope.scopeIncidentsForCaller,
}));

import { db } from '../db';
import { registerIncidentTools } from './aiToolsIncident';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';

const OUT_OF_SITE = 'dev-out-of-site';
const INCIDENT = {
  id: 'inc-1', orgId: 'org-1', title: 'M', classification: 'malware', severity: 'p2', status: 'detected',
  summary: 's', relatedAlerts: [], affectedDevices: [OUT_OF_SITE, 'dev-1'],
  timeline: [{ at: '2026-11-01T00:01:00.000Z', type: 'containment_failed', actor: 'brain', summary: `on ${OUT_OF_SITE}` }],
  detectedAt: null, containedAt: null, resolvedAt: null, closedAt: null,
};

/** An unrestricted human: the narrowing is still the one place content passes through. */
const auth = {
  principal: { kind: 'user' }, user: { id: 'u1' }, orgId: 'org-1', scope: 'organization',
  accessibleOrgIds: ['org-1'], orgCondition: () => undefined, canAccessOrg: () => true, canAccessSite: () => true,
} as unknown as AuthContext;

function handlerFor(name: string): AiTool['handler'] {
  const reg = new Map<string, AiTool>();
  registerIncidentTools(reg);
  return reg.get(name)!.handler;
}

function mockReads() {
  (db.select as ReturnType<typeof vi.fn>).mockImplementation(() => {
    const chain: any = {
      from: () => chain,
      where: () => chain,
      orderBy: () => Promise.resolve([]),
      limit: () => Promise.resolve([INCIDENT]),
    };
    return chain;
  });
}

describe('assistant incident reads use the shared narrowing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    scope.scopeIncidentsForCaller.mockImplementation(async (_auth: unknown, rows: any[]) =>
      rows.map((r) => ({ ...r, affectedDevices: ['dev-1'], timeline: [NARROWED_LINE] })));
    mockReads();
  });

  it('get_incident_timeline returns the narrowed devices and timeline', async () => {
    const out = JSON.parse(await handlerFor('get_incident_timeline')({ incidentId: 'inc-1' }, auth));
    expect(out.incident.affectedDevices).toEqual(['dev-1']);
    expect(out.timeline).toEqual([NARROWED_LINE]);
    expect(out.timelineCount).toBe(1);
    expect(JSON.stringify(out)).not.toContain(OUT_OF_SITE);
  });

  it('generate_incident_report returns the narrowed devices and timeline', async () => {
    const out = JSON.parse(await handlerFor('generate_incident_report')({ incidentId: 'inc-1' }, auth));
    expect(out.report.affectedDevices).toEqual(['dev-1']);
    expect(out.timeline).toEqual([NARROWED_LINE]);
    expect(JSON.stringify(out)).not.toContain(OUT_OF_SITE);
  });
});
