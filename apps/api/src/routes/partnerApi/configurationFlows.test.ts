/**
 * W04b (#12444): GET /partner-api/flows, the read-only flows export.
 *
 * Unit half: the route's authentication, scope, query and envelope behaviour,
 * the SQL it renders, and the classification of every flows / flow_versions
 * column. The tenancy and watermark half runs on real Postgres in
 * __tests__/integration/partnerApiFlowsExport.integration.test.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import { PgDialect, type PgTable } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
const FLOW_A = '44444444-4444-4444-8444-444444444444';
const FLOW_B = '55555555-5555-4555-8555-555555555555';
const DELEGATOR = '66666666-6666-4666-8666-666666666666';
const CREATED_AT = new Date('2026-07-10T12:00:00.000Z');
const UPDATED_AT = new Date('2026-07-12T12:00:00.000Z');

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  accessibleOrgIds: [] as string[],
  queryResults: [] as Array<unknown[] | Error>,
}));

vi.mock('../../db', () => ({
  db: { execute: mocks.execute },
  hasDbAccessContext: () => true,
}));
vi.mock('../../config/env', () => ({
  PARTNER_API_CURSOR_SIGNING_KEY: Buffer.from('0123456789abcdef0123456789abcdef', 'utf8'),
}));
vi.mock('../../middleware/partnerApiAuth', () => ({
  partnerApiAuthMiddleware: async (c: any, next: any) => {
    if (c.req.header('X-API-Key') !== 'test-key') return c.json({ error: 'authentication required' }, 401);
    c.set('partnerApiPrincipal', {
      partnerId: PARTNER_ID,
      accessibleOrgIds: mocks.accessibleOrgIds,
      scopes: (c.req.header('X-Test-Scopes') ?? '').split(',').filter(Boolean),
    });
    return next();
  },
  requirePartnerApiScope: (...required: string[]) => async (c: any, next: any) =>
    required.every((scope) => c.get('partnerApiPrincipal').scopes.includes(scope))
      ? next()
      : c.json({ error: 'scope required' }, 403),
}));

import { flows } from '../../db/schema/flows';
import { flowVersions } from '../../db/schema/flowRuns';
import { partnerApiRoutes } from './index';
import { flowExportEnvelopeSchema } from './schemas';

const MIGRATION = join(__dirname, '../../../migrations/2027-02-28-180000-partner-export-flows.sql');
const documentOf = (tool: string) => ({
  version: 1, name: 'Disk cleanup', trigger: { type: 'manual' }, inputs: [], steps: [{ id: 'cleanup', tool, input: {} }],
});

function record(over: Record<string, unknown> = {}) {
  return {
    sourceScope: 'organization',
    draft: {
      name: 'Disk cleanup', description: null, definition: documentOf('list_devices'), definitionVersion: 2, status: 'enabled',
    },
    live: { sequence: 1, enabledAt: '2026-07-11T12:00:00.000Z', delegatorId: DELEGATOR, definition: documentOf('get_device') },
    ...over,
  };
}
const row = (id: string, orgId: string, definition: Record<string, unknown>) =>
  ({ id, orgId, siteId: null, createdAt: CREATED_AT, updatedAt: UPDATED_AT, definition });

let app: Hono;
const request = (path: string, scope = 'configuration:read', init: RequestInit & { key?: string } = {}) =>
  app.request(`/partner-api${path}`, {
    method: init.method, headers: { 'X-API-Key': init.key ?? 'test-key', 'X-Test-Scopes': scope },
  });
const rendered = () => {
  const query = new PgDialect().sqlToQuery(mocks.execute.mock.calls[1]![0]);
  return { sql: query.sql.replace(/\s+/g, ' ').toLowerCase(), params: query.params };
};

// Cursor expiry derives from the mocked snapshot; pin Date (and only Date).
beforeAll(() => { vi.useFakeTimers({ now: new Date('2026-07-14T12:30:00.000Z'), toFake: ['Date'] }); });
afterAll(() => { vi.useRealTimers(); });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.accessibleOrgIds = [ORG_A, ORG_B];
  mocks.queryResults = [];
  mocks.execute.mockImplementation(async () => {
    if (mocks.execute.mock.calls.length % 2 === 1) return [{ snapshotAt: new Date('2026-07-14T12:00:00.000Z') }];
    const result = mocks.queryResults.shift() ?? [];
    if (result instanceof Error) throw result;
    return result;
  });
  app = new Hono().route('/partner-api', partnerApiRoutes);
});

describe('partner flows export (#12444)', () => {
  it("the flows export is read-only and scoped to the partner's orgs", async () => {
    expect((await request('/flows')).status).toBe(200);
    const query = rendered();
    expect(query.sql).toContain('from public.flows f');
    // The owner rule of the sibling exports: the org's own rows, plus this
    // partner's partner-wide rows, over the key's accessible organizations.
    expect(query.sql).toMatch(/f\.org_id = eo\.id or \(f\.org_id is null and f\.partner_id = \$\d+::uuid\)/);
    expect(query.sql).toMatch(/where o\.partner_id = \$\d+::uuid and o\.id = any\(array\[/);
    expect(query.params).toEqual(expect.arrayContaining([PARTNER_ID, ORG_A, ORG_B, 'flows']));

    // Read-only: no write method answers on the collection or an item.
    for (const path of ['/flows', `/flows/${FLOW_A}`]) {
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        expect((await request(path, 'configuration:read', { method })).status, `${method} ${path}`).toBe(404);
      }
    }
    const methods = partnerApiRoutes.routes.filter((r) => /^\/flows(?:\/|$)/.test(r.path)).map((r) => r.method);
    expect(new Set(methods)).toEqual(new Set(['GET']));
  });

  it('requires authentication and configuration:read, before any database work', async () => {
    expect((await request('/flows', 'configuration:read', { key: 'missing' })).status).toBe(401);
    expect((await request('/flows', 'scripts:read')).status).toBe(403);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('rejects invalid queries and an organization the key cannot reach, before any database work', async () => {
    for (const suffix of ['?orgId=nope', `?siteId=${ORG_A}`, '?limit=0', '?updatedSince=nope', '?cursor=nope']) {
      expect((await request(`/flows${suffix}`)).status, suffix).toBe(400);
    }
    expect((await request('/flows?orgId=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')).status).toBe(404);
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('exports the draft and the live publication as separate objects, and null when nothing is published', async () => {
    mocks.queryResults.push([
      row(FLOW_A, ORG_A, record()),
      row(FLOW_B, ORG_A, record({ sourceScope: 'partner', live: null })),
    ]);
    const response = await request('/flows');
    expect(response.status).toBe(200);
    const body = flowExportEnvelopeSchema.parse(await response.json());
    expect(body.data[0]).toMatchObject({ id: FLOW_A, orgId: ORG_A, siteId: null, ...record() });
    expect(body.data[1]).toMatchObject({ id: FLOW_B, sourceScope: 'partner', live: null });
  });

  it('blocks a flow whose draft or published definition carries a secret, and returns the others', async () => {
    const withSecret = { ...documentOf('list_devices'), steps: [{ id: 's', tool: 't', input: { password: 'hunter2' } }] };
    mocks.queryResults.push([
      row(FLOW_A, ORG_A, record({ draft: { ...record().draft as object, definition: withSecret } })),
      row(FLOW_A, ORG_B, record({ live: { ...record().live as object, definition: withSecret } })),
      row(FLOW_B, ORG_A, record()),
    ]);
    const body = await (await request('/flows')).json();
    expect(body.data.map((r: { id: string }) => r.id)).toEqual([FLOW_B]);
    expect(body.blocked).toEqual([
      expect.objectContaining({ resource: 'flows', id: FLOW_A, orgId: ORG_A, reason: 'secret_detected', fieldPaths: ['draft.definition.steps[0].input.password'] }),
      expect.objectContaining({ resource: 'flows', id: FLOW_A, orgId: ORG_B, reason: 'secret_detected', fieldPaths: ['live.definition.steps[0].input.password'] }),
    ]);
    expect(JSON.stringify(body)).not.toContain('hunter2');
  });

  it('returns a stable 500 when the query fails', async () => {
    mocks.queryResults.push(new Error('relation "flows" is on fire'));
    const response = await request('/flows');
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Partner flow export failed.', code: 'partner_export_failed' });
  });
});

/**
 * Every column of the two source tables. `export` columns appear in the DTO or
 * decide which rows and values do, so a change to one must advance the export
 * clock. Anything else names why it is not exported.
 */
const FLOW_COLUMNS: Record<string, 'export' | 'identity' | { notExported: string }> = {
  id: 'identity',
  created_at: 'identity',
  org_id: 'export',
  partner_id: 'export',
  name: 'export',
  description: 'export',
  definition: 'export',
  definition_version: 'export',
  status: 'export',
  enabled_publication_seq: 'export',
  enabled_at: 'export',
  slug: { notExported: 'derived tool name, not part of the document' },
  effective_tier: { notExported: 'derived from the document by the validator' },
  paused_reason: { notExported: 'operational reason, not desired configuration' },
  enabled_by_user_id: { notExported: 'the delegator comes from the live publication' },
  created_by_user_id: { notExported: 'authorship' },
  ai_session_id: { notExported: 'never exported: chat provenance' },
  managed_by_agent_id: { notExported: 'internal ownership link' },
  schedule_last_occurrence_key: { notExported: 'run-time cursor' },
  webhook_secret_encrypted: { notExported: 'never exported: secret' },
  webhook_secret_fingerprint: { notExported: 'never exported: secret' },
  webhook_secret_rotated_at: { notExported: 'never exported: secret metadata' },
  webhook_last_auth_failure_at: { notExported: 'never exported: run-time failure state' },
  webhook_last_auth_failure_reason: { notExported: 'never exported: run-time failure state' },
  // Archive (#14905): the export keeps an archived flow, and its status says that it is off.
  archived_at: { notExported: 'a list state, not desired configuration' },
  archived_by_user_id: { notExported: 'authorship' },
  last_admission_refusal_at: { notExported: 'never exported: run-time refusal state' },
  last_admission_refusal_code: { notExported: 'never exported: run-time refusal state' },
  updated_at: { notExported: 'sourceUpdatedAt is the export clock, not the row stamp' },
};
const FLOW_VERSION_COLUMNS: typeof FLOW_COLUMNS = {
  id: 'identity',
  created_at: { notExported: 'enabledAt comes from the flow' },
  flow_id: 'export',
  org_id: 'export',
  partner_id: 'export',
  publication_seq: 'export',
  definition: 'export',
  enabled_by_user_id: 'export',
  definition_version: { notExported: 'bookkeeping of the draft revision that was published' },
  effective_tier: { notExported: 'derived from the document by the validator' },
  step_pins: { notExported: 'internal tool pins' },
  pre_approvals: { notExported: 'internal approval bindings' },
};
const columnsOf = (table: PgTable) => Object.values(getTableColumns(table)).map((c) => c.name).sort();
const exported = (map: typeof FLOW_COLUMNS) => Object.keys(map).filter((k) => map[k] === 'export').sort();
/** The columns a trigger function of the migration compares between OLD and NEW. */
function comparedColumns(fn: string, alias: string): string[] {
  const sqlText = readFileSync(MIGRATION, 'utf8');
  const body = sqlText.split(`FUNCTION public.${fn}()`)[1]!.split('$$;')[0]!;
  return [...body.matchAll(new RegExp(`old_${alias}\\.(\\w+) IS DISTINCT FROM new_${alias}\\.(\\w+)`, 'g'))]
    .map((m) => { expect(m[1]).toBe(m[2]); return m[1]!; }).sort();
}

describe('flows export column classification (#12444)', () => {
  it('every column is classified', () => {
    expect(columnsOf(flows)).toEqual(Object.keys(FLOW_COLUMNS).sort());
    expect(columnsOf(flowVersions)).toEqual(Object.keys(FLOW_VERSION_COLUMNS).sort());
  });

  it('the export reads exactly the exported columns', async () => {
    await request('/flows');
    const { sql } = rendered();
    const read = (alias: string) => [...new Set([...sql.matchAll(new RegExp(`\\b${alias}\\.(\\w+)`, 'g'))].map((m) => m[1]!))].sort();
    expect(read('f')).toEqual([...exported(FLOW_COLUMNS), 'created_at', 'id'].sort());
    // The publication is joined by (flow_id, publication_seq); its owner columns are the flow's.
    expect(read('live')).toEqual([...exported(FLOW_VERSION_COLUMNS).filter((c) => c !== 'org_id' && c !== 'partner_id'), 'id'].sort());
  });

  it('the export clock moves on exactly the exported columns', () => {
    expect(comparedColumns('breeze_partner_export_flows_update', 'flow')).toEqual(exported(FLOW_COLUMNS));
    expect(comparedColumns('breeze_partner_export_flow_versions_update', 'version')).toEqual(exported(FLOW_VERSION_COLUMNS));
  });

  it('the webhook secret is never in the export', async () => {
    await request('/flows');
    const { sql } = rendered();
    expect(sql).toContain('from public.flows f');
    expect(sql).not.toMatch(/webhook|secret|fingerprint|auth_failure|admission|ai_session/);
    expect(sql).not.toMatch(/\bf\.\*|\blive\.\*|to_jsonb\(f\)|row_to_json/);
    // The record schema is strict, so a stray column cannot pass through either.
    for (const extra of [{ webhookSecretFingerprint: 'abcd1234' }, { aiSessionId: FLOW_A }]) {
      const base = {
        id: FLOW_A, orgId: ORG_A, siteId: null, sourceUpdatedAt: UPDATED_AT.toISOString(), revision: 'a'.repeat(64),
      };
      const envelope = (data: unknown) => ({ schemaVersion: '1', snapshotAt: UPDATED_AT.toISOString(), data: [data], nextCursor: null, hasMore: false });
      expect(flowExportEnvelopeSchema.safeParse(envelope({ ...base, ...record() })).success).toBe(true);
      expect(flowExportEnvelopeSchema.safeParse(envelope({ ...base, ...record(), ...extra })).success).toBe(false);
      expect(flowExportEnvelopeSchema.safeParse(envelope({ ...base, ...record({ draft: { ...record().draft as object, ...extra } }) })).success).toBe(false);
      expect(flowExportEnvelopeSchema.safeParse(envelope({ ...base, ...record({ live: { ...record().live as object, ...extra } }) })).success).toBe(false);
    }
  });
});
