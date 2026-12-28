import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  /** Rows every `reports` read answers with (series children, with their stored scope). */
  reports: [] as Array<Record<string, unknown>>,
  /** When non-empty, successive `reports` reads take from here instead, in order. */
  reportReads: [] as Array<Array<Record<string, unknown>>>,
  /** The contact row every `contacts` read answers with. */
  contacts: [] as Array<Record<string, unknown>>,
  /** Successive `report_schedule_recipients` reads, in order. */
  recipientReads: [] as Array<Array<Record<string, unknown>>>,
  /** The series rules the system-context read returns. */
  rules: [] as Array<{ id: string; recipientRule: unknown }>,
}));

vi.mock('../../db', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => state.rules }) }),
  },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  // A request-scoped writer: the series rules come from the separate system read.
  getCurrentDbAccessContext: () => undefined,
}));

const seriesMocks = vi.hoisted(() => ({ seriesRuleNamesContact: vi.fn(async () => false) }));
// The stored-row match is stubbed; the projected match (pure) runs for real.
vi.mock('../reportSeries/recipients', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../reportSeries/recipients')>()),
  seriesRuleNamesContact: seriesMocks.seriesRuleNamesContact,
}));

const gateMocks = vi.hoisted(() => ({ callerMaySetEmailRecipients: vi.fn(() => false) }));
vi.mock('../../routes/reports/recipientGate', () => gateMocks);

// The re-stamp itself runs for real (recipientRestamp.ts); only the live
// authority lookup behind it is stubbed.
const helperMocks = vi.hoisted(() => ({ resolveReportOwnerAuthority: vi.fn() }));
vi.mock('../../routes/reports/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../routes/reports/helpers')>()),
  resolveReportOwnerAuthority: helperMocks.resolveReportOwnerAuthority,
}));

import { contacts } from '../../db/schema/contacts';
import { reports, reportScheduleRecipients } from '../../db/schema/reports';
import {
  persistedSiteScopeValues,
  siteScopeFingerprint,
  type SiteScopeV1,
} from '../siteScope';
import {
  CONTACT_RECEIVES_REPORTS_OUTSIDE_ACCESS_MESSAGE,
  ContactReceivesScheduledReportsError,
  guardContactAddressChange,
  guardContactSeriesRecipientGrowth,
} from './reportRecipientAddress';
import type { ContactExecutor } from './compat';

const ORG = '11111111-1111-4111-8111-111111111111';
const SITE = '22222222-2222-4222-8222-222222222222';
const OTHER_SITE = '23232323-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const CHILD = '44444444-4444-4444-8444-444444444444';
const SERIES = '55555555-5555-4555-8555-555555555555';
const OWNER = '66666666-6666-4666-8666-666666666666';
const EDITOR = '77777777-7777-4777-8777-777777777777';

const AUTHORITY = { auth: { user: { id: EDITOR } } as never, permissions: undefined };

function scopeColumns(scope: SiteScopeV1) {
  return persistedSiteScopeValues({
    principalKind: 'user',
    principalUserId: OWNER,
    scope,
    capturedAt: new Date('2026-01-01T00:00:00Z'),
    fingerprint: siteScopeFingerprint(scope),
  });
}

const UNRESTRICTED: SiteScopeV1 = { version: 1, kind: 'unrestricted', orgId: ORG };
const RESTRICTED: SiteScopeV1 = { version: 1, kind: 'restricted', orgId: ORG, siteIds: [SITE] };

function seriesChild(scope: SiteScopeV1 = UNRESTRICTED) {
  return { id: CHILD, seriesId: SERIES, orgId: ORG, ...scopeColumns(scope) };
}

function liveAuthority(scope: SiteScopeV1) {
  return {
    ok: true,
    authority: {
      principalKind: 'user', principalUserId: EDITOR, scope,
      capturedAt: new Date(), fingerprint: siteScopeFingerprint(scope),
    },
  };
}

interface Captured { updates: Array<{ table: unknown; set: Record<string, unknown> }>; froms: unknown[] }

function chain(rows: Array<Record<string, unknown>>): Record<string, unknown> {
  const promise = Promise.resolve(rows) as unknown as Record<string, unknown>;
  for (const step of ['where', 'innerJoin', 'limit', 'orderBy', 'for']) {
    promise[step] = () => chain(rows);
  }
  return promise;
}

function makeExec(): { exec: ContactExecutor; captured: Captured } {
  const captured: Captured = { updates: [], froms: [] };
  const exec = {
    select: () => ({
      from: (table: unknown) => {
        captured.froms.push(table);
        if (table === reports) return chain(state.reportReads.length > 0 ? state.reportReads.shift()! : state.reports);
        if (table === contacts) return chain(state.contacts);
        if (table === reportScheduleRecipients) return chain(state.recipientReads.shift() ?? []);
        return chain([]);
      },
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => {
        captured.updates.push({ table, set });
        return { where: async () => [] };
      },
    }),
  };
  return { exec: exec as unknown as ContactExecutor, captured };
}

beforeEach(() => {
  state.reports = [seriesChild()];
  state.reportReads = [];
  state.contacts = [{ id: CONTACT, email: 'jane@acme.example' }];
  state.recipientReads = [];
  state.rules = [{ id: SERIES, recipientRule: { primaryContact: true, roles: ['billing'] } }];
  seriesMocks.seriesRuleNamesContact.mockReset().mockResolvedValue(false);
  gateMocks.callerMaySetEmailRecipients.mockReset().mockReturnValue(false);
  helperMocks.resolveReportOwnerAuthority.mockReset().mockResolvedValue(liveAuthority(UNRESTRICTED));
});

describe('guardContactSeriesRecipientGrowth', () => {
  const planned = { siteId: null, isPrimary: true, roles: [] as string[], email: 'new@acme.example' };

  it('a new org-level primary contact that a series rule names needs the recipient rule', async () => {
    const { exec } = makeExec();
    await expect(guardContactSeriesRecipientGrowth(exec, { orgId: ORG, contactId: null, planned }))
      .rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
  });

  it('granting a role the series rule names to an existing contact needs the recipient rule', async () => {
    const { exec } = makeExec();
    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG, contactId: CONTACT, planned: { ...planned, isPrimary: false, roles: ['billing'] }, authority: AUTHORITY,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
    expect(seriesMocks.seriesRuleNamesContact).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG, contactId: CONTACT }));
  });

  it('a contact the rule already names does not count as a new recipient', async () => {
    seriesMocks.seriesRuleNamesContact.mockResolvedValue(true);
    const { exec } = makeExec();
    await expect(guardContactSeriesRecipientGrowth(exec, { orgId: ORG, contactId: CONTACT, planned }))
      .resolves.toBeUndefined();
  });

  it('a series child that excludes the contact does not count', async () => {
    state.recipientReads = [[{ reportId: CHILD }]];
    const { exec } = makeExec();
    await expect(guardContactSeriesRecipientGrowth(exec, { orgId: ORG, contactId: CONTACT, planned }))
      .resolves.toBeUndefined();
  });

  it('a rule that names neither the primary flag nor a granted role does not count', async () => {
    state.rules = [{ id: SERIES, recipientRule: { primaryContact: false, roles: ['technical'] } }];
    const { exec } = makeExec();
    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG, contactId: null, planned: { ...planned, roles: ['billing'] },
    })).resolves.toBeUndefined();
  });

  it('a site-level contact or one with no address reads nothing and passes', async () => {
    const { exec, captured } = makeExec();
    await guardContactSeriesRecipientGrowth(exec, { orgId: ORG, contactId: null, planned: { ...planned, siteId: SITE } });
    await guardContactSeriesRecipientGrowth(exec, { orgId: ORG, contactId: null, planned: { ...planned, email: null } });
    expect(captured.froms).toEqual([]);
  });

  it('a caller who passes the rule and covers the series child may add the contact', async () => {
    gateMocks.callerMaySetEmailRecipients.mockReturnValue(true);
    const { exec } = makeExec();
    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG, contactId: null, planned, authority: AUTHORITY,
    })).resolves.toBeUndefined();
    expect(helperMocks.resolveReportOwnerAuthority).toHaveBeenCalledWith(AUTHORITY.auth, { orgId: ORG }, 'write');
  });

  it('the portal role a staff invite grants is refused without export rights and allowed with them', async () => {
    state.rules = [{ id: SERIES, recipientRule: { primaryContact: false, roles: ['portal'] } }];
    const portal = { orgId: ORG, contactId: CONTACT, planned: { ...planned, isPrimary: false, roles: ['portal'] }, authority: AUTHORITY };
    await expect(guardContactSeriesRecipientGrowth(makeExec().exec, portal))
      .rejects.toMatchObject({ status: 403, code: 'contact_receives_scheduled_reports' });
    gateMocks.callerMaySetEmailRecipients.mockReturnValue(true);
    await expect(guardContactSeriesRecipientGrowth(makeExec().exec, portal)).resolves.toBeUndefined();
  });

  it('a caller whose site access does not cover the series child is refused', async () => {
    gateMocks.callerMaySetEmailRecipients.mockReturnValue(true);
    helperMocks.resolveReportOwnerAuthority.mockResolvedValue(liveAuthority(RESTRICTED));
    const { exec } = makeExec();
    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG, contactId: null, planned, authority: AUTHORITY,
    })).rejects.toMatchObject({ status: 403, code: 'contact_receives_scheduled_reports' });
  });

  it('a series child limited to sites the caller holds is covered', async () => {
    state.reports = [seriesChild({ version: 1, kind: 'restricted', orgId: ORG, siteIds: [SITE] })];
    gateMocks.callerMaySetEmailRecipients.mockReturnValue(true);
    helperMocks.resolveReportOwnerAuthority.mockResolvedValue(liveAuthority({
      version: 1, kind: 'restricted', orgId: ORG, siteIds: [SITE, OTHER_SITE],
    }));
    const { exec } = makeExec();
    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG, contactId: null, planned, authority: AUTHORITY,
    })).resolves.toBeUndefined();
  });
});

describe('guardContactAddressChange and series children', () => {
  it('refuses an address change when a series child naming the contact reaches beyond the caller', async () => {
    // explicit 'add' rows: none; 'remove' rows on the open children: none.
    state.recipientReads = [[], [], [], []];
    seriesMocks.seriesRuleNamesContact.mockResolvedValue(true);
    gateMocks.callerMaySetEmailRecipients.mockReturnValue(true);
    helperMocks.resolveReportOwnerAuthority.mockResolvedValue(liveAuthority(RESTRICTED));
    const { exec, captured } = makeExec();

    await expect(guardContactAddressChange(exec, {
      orgId: ORG, contactId: CONTACT, nextEmail: 'other@acme.example', authority: AUTHORITY,
    })).rejects.toThrow(CONTACT_RECEIVES_REPORTS_OUTSIDE_ACCESS_MESSAGE);
    expect(captured.updates).toEqual([]);
  });

  it('re-stamps nothing when a later report the contact receives is refused', async () => {
    const first = { id: 'a1111111-1111-4111-8111-111111111111', seriesId: null, orgId: ORG, ...scopeColumns(RESTRICTED) };
    const second = { id: 'b2222222-2222-4222-8222-222222222222', seriesId: null, orgId: ORG, ...scopeColumns(UNRESTRICTED) };
    // explicit 'add' rows before and after the locks: both standalone reports.
    state.recipientReads = [[first, second], [first, second]];
    state.reportReads = [
      [],        // series children before the locks
      [],        // the report locks
      [],        // series children after the locks
      [first],   // the first report, re-read under its lock: covered
      [second],  // the second: wider than the caller's sites
    ];
    gateMocks.callerMaySetEmailRecipients.mockReturnValue(true);
    helperMocks.resolveReportOwnerAuthority.mockResolvedValue(liveAuthority(RESTRICTED));
    const { exec, captured } = makeExec();

    await expect(guardContactAddressChange(exec, {
      orgId: ORG, contactId: CONTACT, nextEmail: 'other@acme.example', authority: AUTHORITY,
    })).rejects.toThrow(CONTACT_RECEIVES_REPORTS_OUTSIDE_ACCESS_MESSAGE);
    expect(captured.updates).toEqual([]);
  });

  it('re-stamps every report the contact receives when the caller covers them all', async () => {
    const first = { id: 'a1111111-1111-4111-8111-111111111111', seriesId: null, orgId: ORG, ...scopeColumns(RESTRICTED) };
    state.recipientReads = [[first], [first]];
    state.reportReads = [[], [], [], [first]];
    gateMocks.callerMaySetEmailRecipients.mockReturnValue(true);
    helperMocks.resolveReportOwnerAuthority.mockResolvedValue(liveAuthority(RESTRICTED));
    const { exec, captured } = makeExec();

    await guardContactAddressChange(exec, {
      orgId: ORG, contactId: CONTACT, nextEmail: 'other@acme.example', authority: AUTHORITY,
    });
    expect(captured.updates).toHaveLength(1);
    expect(captured.updates[0]!.table).toBe(reports);
    expect(captured.updates[0]!.set).toMatchObject({ executionScopeUserId: EDITOR });
  });

  it('lets a caller who covers the series child change the address', async () => {
    state.recipientReads = [[], [], [], []];
    seriesMocks.seriesRuleNamesContact.mockResolvedValue(true);
    gateMocks.callerMaySetEmailRecipients.mockReturnValue(true);
    const { exec } = makeExec();

    await expect(guardContactAddressChange(exec, {
      orgId: ORG, contactId: CONTACT, nextEmail: 'other@acme.example', authority: AUTHORITY,
    })).resolves.toBeUndefined();
  });
});
