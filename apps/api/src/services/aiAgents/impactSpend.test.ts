/**
 * #16113 — authorization, folding and orchestration of the spend breakdown.
 * The SQL runs against real Postgres as breeze_app in
 * `__tests__/integration/impactSpend.integration.test.ts`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const executeMock = vi.fn();
vi.mock('../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db')>()),
  db: { execute: (...args: unknown[]) => executeMock(...args) },
}));

import { buildOrgAccessClosures, type AuthContext } from '../../middleware/auth';
import { lastCompleteUtcDay, shiftUtcDay } from './impactRollup';
import { ImpactSpendOrgAccessDeniedError, foldSpendRows, loadImpactSpend } from './impactSpend';

const ORG = '00000000-0000-4000-8000-0000000000b1';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000b2';

function authFor(over: { scope?: AuthContext['scope']; orgIds?: string[] | null; allowedSiteIds?: string[] } = {}): AuthContext {
  const orgIds = over.orgIds === undefined ? [ORG] : over.orgIds;
  return {
    scope: over.scope ?? 'partner',
    accessibleOrgIds: orgIds,
    allowedSiteIds: over.allowedSiteIds,
    ...buildOrgAccessClosures(orgIds),
  } as unknown as AuthContext;
}

const raw = (over: Record<string, unknown> = {}) => ({
  work: 'assessment', runs: '10', cost_cents: '700', no_result_runs: '6', no_result_cost_cents: '300', unchanged_skips: '4', ...over,
});
const wispRaw = { concerns_raised: '3', nudges_sent: '2' };

beforeEach(() => executeMock.mockReset());

describe('foldSpendRows', () => {
  it('keeps the no-result figures for assessments only', () => {
    const { rows } = foldSpendRows([raw(), raw({ work: 'alert_investigation', runs: '2', cost_cents: '90', no_result_runs: '0', no_result_cost_cents: '0', unchanged_skips: '0' })]);
    expect(rows).toEqual([
      { work: 'assessment', runs: 10, costCents: 700, noResultRuns: 6, noResultCostCents: 300 },
      { work: 'alert_investigation', runs: 2, costCents: 90, noResultRuns: null, noResultCostCents: null },
    ]);
  });

  it('drops work whose every run was skipped, but still counts its skips', () => {
    const folded = foldSpendRows([raw({ runs: '0', cost_cents: '0', no_result_runs: '0', no_result_cost_cents: '0', unchanged_skips: '9' })]);
    expect(folded).toEqual({ rows: [], unchangedSkips: 9 });
  });

  it('refuses a non-numeric cost rather than reporting it as 0', () => {
    expect(() => foldSpendRows([raw({ cost_cents: 'abc' })])).toThrow(/non-numeric/);
  });
});

describe('loadImpactSpend', () => {
  it('omits everything for a site-restricted caller without querying', async () => {
    const dto = await loadImpactSpend(authFor({ allowedSiteIds: ['s-1'] }), { window: 30 });
    expect(dto).toMatchObject({ omitted: 'site_restricted', rows: [] });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('refuses an inaccessible org, a system caller with no org, and an unsupported window', async () => {
    await expect(loadImpactSpend(authFor(), { window: 30, orgId: OTHER_ORG })).rejects.toBeInstanceOf(ImpactSpendOrgAccessDeniedError);
    await expect(loadImpactSpend(authFor({ scope: 'system', orgIds: null }), { window: 30 })).rejects.toThrow(/orgId/);
    await expect(loadImpactSpend(authFor(), { window: 365 as never })).rejects.toThrow(/window/);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('reads nothing for a caller with no organizations', async () => {
    expect(await loadImpactSpend(authFor({ orgIds: [] }), { window: 30 })).toMatchObject({ omitted: null, rows: [] });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('ends on the newest day the roll-up has, and starts where the page starts', async () => {
    const through = lastCompleteUtcDay();
    const built = shiftUtcDay(through, -1);
    executeMock.mockResolvedValueOnce([{ day: built }]).mockResolvedValueOnce([raw()]).mockResolvedValueOnce([wispRaw]);
    const dto = await loadImpactSpend(authFor(), { window: 7 });
    expect(dto).toMatchObject({
      schemaVersion: 1, window: 7, from: shiftUtcDay(through, -6), through: built, omitted: null,
      wisp: { concernsRaised: 3, nudgesSent: 2, unchangedSkips: 4 },
    });
    expect(dto.rows).toHaveLength(1);
  });

  it('ends yesterday when the roll-up has no day in the window', async () => {
    executeMock.mockResolvedValueOnce([{ day: null }]).mockResolvedValueOnce([]).mockResolvedValueOnce([wispRaw]);
    expect((await loadImpactSpend(authFor(), { window: 7 })).through).toBe(lastCompleteUtcDay());
  });
});

it('never escalates to a system context (source check)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  expect(readFileSync(path.join(here, 'impactSpend.ts'), 'utf8')).not.toMatch(/withSystemDbAccessContext|runOutsideDbContext/);
});
