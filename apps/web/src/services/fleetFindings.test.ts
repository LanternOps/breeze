/**
 * #13852 — the findings list follows the organization switcher. The URL is
 * built by the REAL `applyOrgId` (the ambient-org injection inside
 * `fetchWithAuth`) so these assert what actually leaves the browser, not which
 * options the service happened to pass.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ ambient: null as string | null, urls: [] as string[] }));

vi.mock('@/stores/auth', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/stores/auth')>();
  return {
    ...real,
    fetchWithAuth: vi.fn(async (rawUrl: string, o: { skipOrgIdInjection?: boolean; orgIdOverride?: string | null } = {}) => {
      h.urls.push(real.applyOrgId(rawUrl, { skipOrgIdInjection: o.skipOrgIdInjection, orgIdOverride: o.orgIdOverride, ambient: h.ambient }));
      return { ok: true, status: 200, json: async () => ({ findings: [], total: 0 }) } as unknown as Response;
    }),
  };
});

import { listFindings } from './fleetFindings';

const SWITCHER_ORG = '11111111-1111-4111-8111-111111111111';
const PAGE_ORG = '22222222-2222-4222-8222-222222222222';

const queryOf = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams);

describe('listFindings org scoping', () => {
  beforeEach(() => {
    h.ambient = null;
    h.urls.length = 0;
  });

  it("carries the switcher's organization when one organization is picked", async () => {
    h.ambient = SWITCHER_ORG;
    await listFindings({ statuses: ['open', 'acknowledged'], limit: 50, offset: 0 });

    expect(h.urls).toHaveLength(1);
    expect(queryOf(h.urls[0])).toEqual({
      orgId: SWITCHER_ORG,
      status: 'open,acknowledged',
      limit: '50',
      offset: '0',
    });
  });

  it('names no organization on "All organizations" (the API answers for every accessible org)', async () => {
    h.ambient = null;
    await listFindings({ statuses: ['open'] });

    expect(h.urls).toEqual(['/fleet/findings?status=open']);
  });

  it("sends the page's own organization choice when the switcher is on All organizations", async () => {
    await listFindings({ orgId: PAGE_ORG });

    expect(h.urls).toEqual([`/fleet/findings?orgId=${PAGE_ORG}`]);
  });
});
