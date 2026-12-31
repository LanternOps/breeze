/**
 * The token-gated export of approved patch advisories for the feed publisher workflow (#14138,
 * plan W5b Task 1, spec §10.1). Off (404) until PATCH_ADVISORY_EXPORT_TOKEN is set; a wrong or
 * missing bearer token gets 401 and never reaches the database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loadFeedExport = vi.hoisted(() => vi.fn());
vi.mock('../../services/patchAdvisories/feedEntry', () => ({ loadFeedExport }));

import { Hono } from 'hono';
import { internalPatchAdvisoryExportRoutes, PATCH_ADVISORY_EXPORT_TOKEN_MIN_LENGTH } from './patchAdvisoryExport';

const TOKEN = 'k'.repeat(40);
const EXPORT = {
  schemaVersion: 1,
  generatedAt: '2026-12-20T00:00:00.000Z',
  entries: [{
    source: 'winget', packageId: 'Zoom.Zoom', version: '6.4.1.1234', severity: 'removes_app', failureClass: null,
    state: 'active', issuedAt: '2026-12-14T09:00:00.000Z', expiresAt: '2027-01-13T09:00:00.000Z',
  }],
};

function app() {
  return new Hono().route('/internal/patch-advisories', internalPatchAdvisoryExportRoutes);
}

const get = (headers: Record<string, string> = {}, path = '/internal/patch-advisories/export') =>
  app().request(path, { headers });

describe('GET /internal/patch-advisories/export', () => {
  const saved = process.env.PATCH_ADVISORY_EXPORT_TOKEN;
  beforeEach(() => {
    vi.clearAllMocks();
    loadFeedExport.mockResolvedValue(EXPORT);
    delete process.env.PATCH_ADVISORY_EXPORT_TOKEN;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.PATCH_ADVISORY_EXPORT_TOKEN;
    else process.env.PATCH_ADVISORY_EXPORT_TOKEN = saved;
  });

  it('404 when the token is unset, even with a bearer header', async () => {
    const res = await get({ Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(404);
    expect(loadFeedExport).not.toHaveBeenCalled();
  });

  it('404 when the token is set but blank', async () => {
    process.env.PATCH_ADVISORY_EXPORT_TOKEN = '   ';
    expect((await get({ Authorization: 'Bearer ' })).status).toBe(404);
    expect(loadFeedExport).not.toHaveBeenCalled();
  });

  it(`404 when the configured token is shorter than ${PATCH_ADVISORY_EXPORT_TOKEN_MIN_LENGTH} characters`, async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.PATCH_ADVISORY_EXPORT_TOKEN = 'short-token';
    expect((await get({ Authorization: 'Bearer short-token' })).status).toBe(404);
    expect(loadFeedExport).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(' ')).not.toContain('short-token');
    warn.mockRestore();
  });

  it('401 on a wrong token, a missing header or a non-bearer scheme', async () => {
    process.env.PATCH_ADVISORY_EXPORT_TOKEN = TOKEN;
    expect((await get({ Authorization: `Bearer ${'x'.repeat(40)}` })).status).toBe(401);
    expect((await get({ Authorization: `Bearer ${TOKEN}x` })).status).toBe(401);
    expect((await get({ Authorization: `Bearer ${TOKEN.slice(1)}` })).status).toBe(401);
    expect((await get()).status).toBe(401);
    expect((await get({ Authorization: TOKEN })).status).toBe(401);
    expect((await get({ Authorization: `Basic ${TOKEN}` })).status).toBe(401);
    expect(loadFeedExport).not.toHaveBeenCalled();
  });

  it('200 with the export on the right token, never cached', async () => {
    process.env.PATCH_ADVISORY_EXPORT_TOKEN = TOKEN;
    const res = await get({ Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(EXPORT);
    expect(loadFeedExport).toHaveBeenCalledTimes(1);
  });

  it('accepts surrounding whitespace in the configured token', async () => {
    process.env.PATCH_ADVISORY_EXPORT_TOKEN = `  ${TOKEN}\n`;
    expect((await get({ Authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });

  it('serves only GET /export', async () => {
    process.env.PATCH_ADVISORY_EXPORT_TOKEN = TOKEN;
    const res = await app().request('/internal/patch-advisories/export', {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(404);
    expect((await get({ Authorization: `Bearer ${TOKEN}` }, '/internal/patch-advisories/other')).status).toBe(404);
  });

  it('500 without the error text when the export cannot be built', async () => {
    process.env.PATCH_ADVISORY_EXPORT_TOKEN = TOKEN;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    loadFeedExport.mockRejectedValue(new Error('advisory Zoom.Zoom 6.4 cannot be exported: version: invalid'));
    const res = await get({ Authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('Zoom.Zoom');
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});
