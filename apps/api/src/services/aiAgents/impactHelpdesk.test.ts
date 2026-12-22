/**
 * AI-run helpdesk loop W01 (#4176, #12384) — the helpdesk band's folding,
 * authorization and orchestration. The SQL itself runs against real Postgres
 * as breeze_app in `__tests__/integration/impactHelpdesk.integration.test.ts`.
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

const {
  HelpdeskImpactOrgAccessDeniedError,
  foldApprovalRows,
  foldDraftOutcomeRows,
  loadHelpdeskImpact,
} = await import('./impactHelpdesk');
const { lastCompleteUtcDay } = await import('./impactRollup');

const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-0000000000ff';

function authFor(options: {
  scope?: 'system' | 'partner' | 'organization';
  orgIds?: string[] | null;
  allowedSiteIds?: string[];
} = {}) {
  const accessibleOrgIds = options.orgIds === undefined ? [ORG] : options.orgIds;
  return {
    scope: options.scope ?? 'partner',
    accessibleOrgIds,
    allowedSiteIds: options.allowedSiteIds,
    orgCondition: () => undefined,
    canAccessOrg: (orgId: string) => accessibleOrgIds === null || accessibleOrgIds.includes(orgId),
    user: { id: 'user-1', email: 'a@b.c', name: 'A', isPlatformAdmin: false },
    partnerId: 'partner-1',
    orgId: null,
    token: null,
  } as never;
}

function draftRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    org_id: ORG, agent_id: 'a', agent_name: 'Helpdesk', reply_class: 'info_request',
    sent_unedited: '6', sent_edited: '2', discarded: '2', superseded: '9', pending: '4',
    median_edit_similarity: '0.812',
    ...overrides,
  };
}

function approvalRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    org_id: ORG, agent_id: 'a', agent_name: 'Helpdesk', profile: 'triage',
    ticket_linked_runs: '4', tickets_with_runs: '3', cards: '6', decided_by_person: '2',
    median_minutes_to_decision: '30', p90_minutes_to_decision: '57.25',
    expired_undecided: '1', pending_now: '1',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  executeMock.mockResolvedValue([]);
});

describe('foldDraftOutcomeRows', () => {
  it('computes acceptance over unedited + edited + discarded only', () => {
    const { rows, truncated } = foldDraftOutcomeRows([draftRaw()]);
    expect(truncated).toBe(false);
    expect(rows[0]).toEqual({
      orgId: ORG, agentId: 'a', agentName: 'Helpdesk', replyClass: 'info_request',
      sentUnedited: 6, sentEdited: 2, discarded: 2, superseded: 9, pending: 4,
      acceptanceRate: 0.6, medianEditSimilarity: 0.812,
    });
  });

  it('rounds acceptance to 3 decimals', () => {
    expect(foldDraftOutcomeRows([draftRaw({ sent_unedited: '2', sent_edited: '1', discarded: '0' })]).rows[0]!.acceptanceRate).toBe(0.667);
  });

  it('acceptance is null with no decided draft', () => {
    const raw = draftRaw({ sent_unedited: '0', sent_edited: '0', discarded: '0', superseded: '3', pending: '1', median_edit_similarity: null });
    const row = foldDraftOutcomeRows([raw]).rows[0]!;
    expect(row.acceptanceRate).toBeNull();
    expect(row.medianEditSimilarity).toBeNull();
  });

  it('keeps a run-less draft group under a null agent', () => {
    expect(foldDraftOutcomeRows([draftRaw({ agent_id: null, agent_name: null })]).rows[0]).toMatchObject({ agentId: null, agentName: null });
  });

  it('flags truncation at the 101st row and returns 100', () => {
    const r = foldDraftOutcomeRows(Array.from({ length: 101 }, (_, i) => draftRaw({ agent_id: `a${i}` })));
    expect(r.rows).toHaveLength(100);
    expect(r.truncated).toBe(true);
  });

  it('refuses a non-numeric count rather than reporting it as 0', () => {
    expect(() => foldDraftOutcomeRows([draftRaw({ sent_unedited: 'abc' })])).toThrow(/non-numeric/);
  });

  it('refuses a reply class outside the closed list', () => {
    expect(() => foldDraftOutcomeRows([draftRaw({ reply_class: 'apology' })])).toThrow(/reply class/);
  });
});

describe('foldApprovalRows', () => {
  it('divides cards by runs and by tickets, rounded to 2 decimals', () => {
    const row = foldApprovalRows([approvalRaw()]).rows[0]!;
    expect(row).toEqual({
      orgId: ORG, agentId: 'a', agentName: 'Helpdesk', profile: 'triage',
      ticketLinkedRuns: 4, ticketsWithRuns: 3, cards: 6, cardsPerRun: 1.5, cardsPerTicket: 2,
      decidedByPerson: 2, medianMinutesToDecision: 30, p90MinutesToDecision: 57.3,
      expiredUndecided: 1, pendingNow: 1,
    });
  });

  it('ratios are null on zero, and percentiles null with no human decision', () => {
    const row = foldApprovalRows([approvalRaw({
      ticket_linked_runs: '0', tickets_with_runs: '0', cards: '0', decided_by_person: '0',
      median_minutes_to_decision: null, p90_minutes_to_decision: null,
    })]).rows[0]!;
    expect(row).toMatchObject({ cardsPerRun: null, cardsPerTicket: null, medianMinutesToDecision: null, p90MinutesToDecision: null });
  });

  it('flags truncation at the 101st row', () => {
    const r = foldApprovalRows(Array.from({ length: 101 }, (_, i) => approvalRaw({ agent_id: `a${i}` })));
    expect(r.rows).toHaveLength(100);
    expect(r.truncated).toBe(true);
  });
});

describe('loadHelpdeskImpact', () => {
  it('omits the whole band for a site-restricted caller without querying', async () => {
    const dto = await loadHelpdeskImpact(authFor({ allowedSiteIds: ['s-1'] }), { window: 30 });
    expect(dto).toMatchObject({ omitted: 'site_restricted', draftOutcomes: [], approvals: [], draftOutcomesTruncated: false, approvalsTruncated: false });
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('throws HelpdeskImpactOrgAccessDeniedError for an inaccessible orgId, without querying', async () => {
    await expect(loadHelpdeskImpact(authFor(), { window: 30, orgId: OTHER_ORG })).rejects.toBeInstanceOf(HelpdeskImpactOrgAccessDeniedError);
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('refuses a system caller that names no org', async () => {
    await expect(loadHelpdeskImpact(authFor({ scope: 'system', orgIds: null }), { window: 30 })).rejects.toThrow(/orgId/);
  });

  it('refuses a window outside 7/30/90', async () => {
    await expect(loadHelpdeskImpact(authFor(), { window: 365 as never })).rejects.toThrow(/window/);
  });

  it('runs both reads and reports the last complete UTC day as through', async () => {
    executeMock
      .mockResolvedValueOnce([draftRaw()])
      .mockResolvedValueOnce([approvalRaw()]);
    const dto = await loadHelpdeskImpact(authFor(), { window: 7 });
    expect(executeMock).toHaveBeenCalledTimes(2);
    expect(dto).toMatchObject({ schemaVersion: 1, window: 7, omitted: null, through: lastCompleteUtcDay() });
    expect(dto.draftOutcomes).toHaveLength(1);
    expect(dto.approvals).toHaveLength(1);
  });

  it('an org caller with no accessible orgs reads nothing and returns empty lists', async () => {
    const dto = await loadHelpdeskImpact(authFor({ orgIds: [] }), { window: 30 });
    expect(executeMock).not.toHaveBeenCalled();
    expect(dto).toMatchObject({ omitted: null, draftOutcomes: [], approvals: [] });
  });
});

it('never escalates to a system context (source check)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(path.join(here, 'impactHelpdesk.ts'), 'utf8');
  expect(src).not.toMatch(/withSystemDbAccessContext|runOutsideDbContext/);
});
