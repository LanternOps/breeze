import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const selectMock = vi.fn();
const insertMock = vi.fn();
const updateMock = vi.fn();
const queueAddMock = vi.fn(async (..._args: unknown[]) => undefined);

// Only the queued-path test (Redis available) ever constructs a Queue; a real
// bullmq Queue would try to actually connect using the fake `{}` connection
// object `getBullMQConnection()` returns below, so it's faked the same way
// every other worker test file in this directory fakes it (see alertQueue.test.ts).
vi.mock('bullmq', () => ({
  Queue: class {
    add = queueAddMock;
    close = vi.fn();
  },
  Worker: class {
    close = vi.fn();
    on = vi.fn();
  },
  Job: class {},
}));

vi.mock('../db', () => ({
  db: {
    select: (...args: unknown[]) => selectMock(...(args as [])),
    insert: (...args: unknown[]) => insertMock(...(args as [])),
    update: (...args: unknown[]) => updateMock(...(args as [])),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  withDbTransaction: vi.fn(async (fn: () => unknown) => fn()),
}));

// #13138: the scheduled run checks the report's device groups. Defaults to the
// real resolver over the db stub; a test can make it refuse or fail.
const resolveReportDeviceGroupsMock = vi.hoisted(() => vi.fn());
vi.mock('../services/reportDeviceGroups', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/reportDeviceGroups')>();
  resolveReportDeviceGroupsMock.mockImplementation(actual.resolveReportDeviceGroups);
  return { ...actual, resolveReportDeviceGroups: resolveReportDeviceGroupsMock };
});

vi.mock('../services/reportSeries/reconcile', () => ({
  reconcileAllSeries: vi.fn(async () => undefined),
  seriesChildGate: vi.fn(async () => 'run'),
}));

vi.mock('../db/schema', () => ({
  reportSeries: { id: 'report_series.id', recipientRule: 'report_series.recipient_rule' },
  reports: {
    seriesId: 'reports.series_id',
    seriesRevision: 'reports.series_revision',
    archivedAt: 'reports.archived_at',
    id: 'reports.id',
    orgId: 'reports.org_id',
    partnerId: 'reports.partner_id',
    // P2-3 (#4190) — the column A7's exclusion predicate names.
    type: 'reports.type',
    createdBy: 'reports.created_by',
    schedule: 'reports.schedule',
    lastGeneratedAt: 'reports.last_generated_at',
    config: 'reports.config',
    updatedAt: 'reports.updated_at',
    executionScopeVersion: 'reports.execution_scope_version',
    executionScopeKind: 'reports.execution_scope_kind',
    executionScopeSiteIds: 'reports.execution_scope_site_ids',
    executionScopeUserId: 'reports.execution_scope_user_id',
    executionScopeFingerprint: 'reports.execution_scope_fingerprint',
    executionScopeCapturedAt: 'reports.execution_scope_captured_at',
    executionScopePrincipalKind: 'reports.execution_scope_principal_kind',
  },
  reportRuns: {
    id: 'report_runs.id',
    reportId: 'report_runs.report_id',
    status: 'report_runs.status',
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partner_id',
    settings: 'organizations.settings',
  },
  // #13138: the device group check of a scheduled run (reportDeviceGroups.ts).
  deviceGroups: {
    id: 'device_groups.id',
    orgId: 'device_groups.org_id',
    partnerId: 'device_groups.partner_id',
    siteId: 'device_groups.site_id',
    name: 'device_groups.name',
    type: 'device_groups.type',
    filterConditions: 'device_groups.filter_conditions',
    filterRevision: 'device_groups.filter_revision',
    evaluatedRevision: 'device_groups.evaluated_revision',
    evaluatedAt: 'device_groups.evaluated_at',
    evaluationFailedOrgs: 'device_groups.evaluation_failed_orgs',
    evaluationFailedAt: 'device_groups.evaluation_failed_at',
  },
  partners: {
    id: 'partners.id',
    timezone: 'partners.timezone',
    settings: 'partners.settings',
  },
  contacts: {
    id: 'contacts.id',
    orgId: 'contacts.org_id',
    email: 'contacts.email',
  },
  reportScheduleRecipients: {
    mode: 'report_schedule_recipients.mode',
    reportId: 'report_schedule_recipients.report_id',
    orgId: 'report_schedule_recipients.org_id',
    contactId: 'report_schedule_recipients.contact_id',
  },
}));

type PreviousBaseline = { generatedAt: string | null; summary?: Record<string, unknown> } | undefined;

const generateReportMock = vi.fn();
const reportExecutionPreflightMock = vi.fn();
const previousBaselineForMock = vi.fn<
  (reportId: string, fingerprint: string) => Promise<PreviousBaseline>
>(async () => undefined);
// Same shape as the real class (the worker branches on `instanceof`).
const { UnsupportedReportScopeErrorMock } = vi.hoisted(() => ({
  UnsupportedReportScopeErrorMock: class UnsupportedReportScopeError extends Error {
    readonly code = 'unsupported_report_scope';
    constructor(readonly reportType: string, readonly scope: 'organization' | 'partner') {
      super(`${reportType} cannot run at ${scope} scope`);
      this.name = 'UnsupportedReportScopeError';
    }
  },
}));
vi.mock('../services/reportGenerationService', () => ({
  UnsupportedReportScopeError: UnsupportedReportScopeErrorMock,
  generateReport: (...args: unknown[]) => generateReportMock(...(args as [])),
  assertReportExecutionPreflight: (...args: unknown[]) =>
    reportExecutionPreflightMock(...args),
  previousBaselineFor: (...args: unknown[]) =>
    previousBaselineForMock(...(args as [string, string])),
}));

const realSiteScope = vi.hoisted(() => ({
  intersectSiteScopes: null as null | ((a: any, b: any) => any),
}));
const scopeState = vi.hoisted(() => ({
  partnerLiveResult: null as any,
  liveResult: null as any,
  decodedScope: null as any,
  intersection: null as any,
  decodeError: null as Error | null,
}));
const resolveLiveReportAuthorityMock = vi.fn(
  async (_userId: string, _orgId: string, _action: 'read' | 'export') => scopeState.liveResult,
);
const decodeSiteScopeMock = vi.fn((_row: unknown, _orgId: string) => {
  if (scopeState.decodeError) throw scopeState.decodeError;
  return scopeState.decodedScope;
});
const intersectSiteScopesMock = vi.fn(
  (_persistedScope: unknown, _currentScope: unknown) => scopeState.intersection,
);
// #3198 W01 — partner-owned definitions reauthorize through the partner resolver.
const resolveLivePartnerReportAuthorityMock = vi.fn(
  async (_userId: string, _partnerId: string, _action: 'read' | 'export') => scopeState.partnerLiveResult,
);
// #3198 W02 (ruling P8) — the business-type permission re-check.
const resolveLiveReportTypePermissionsMock = vi.fn(
  async (_userId: string, _owner: unknown, _required: unknown) => true,
);
// #3198 W02 — the generator's scope. The partner org list is a DB read in
// reportScope.ts (covered by reportScope.test.ts); stubbed here.
const reportScopeFromAuthorityMock = vi.fn(
  async (owner: { orgId?: string; partnerId?: string }, _authority: unknown) =>
    owner.partnerId !== undefined
      ? { kind: 'partner', partnerId: owner.partnerId, orgIds: ['77777777-7777-4777-8777-777777777777'] }
      : { kind: 'organization', orgId: owner.orgId },
);
vi.mock('../services/reportScope', () => ({
  organizationScope: (orgId: string) => ({ kind: 'organization', orgId }),
  reportScopeFromAuthority: (...args: unknown[]) =>
    reportScopeFromAuthorityMock(...(args as [{ orgId?: string; partnerId?: string }, unknown])),
}));
vi.mock('../services/siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/siteScope')>();
  realSiteScope.intersectSiteScopes = actual.intersectSiteScopes;
  return {
  resolveLiveReportTypePermissions: (...args: unknown[]) =>
    resolveLiveReportTypePermissionsMock(...(args as [string, unknown, unknown])),
  // The REAL owner-axis decision: the worker's branch is only as good as it.
  reportOwnerOf: actual.reportOwnerOf,
  partnerWideScope: actual.partnerWideScope,
  resolveLivePartnerReportAuthority: (...args: unknown[]) =>
    resolveLivePartnerReportAuthorityMock(...(args as [string, string, 'read' | 'export'])),
  resolveLiveReportAuthority: (...args: unknown[]) =>
    resolveLiveReportAuthorityMock(...(args as [string, string, 'read' | 'export'])),
  decodeSiteScope: (...args: unknown[]) =>
    decodeSiteScopeMock(...(args as [unknown, string])),
  intersectSiteScopes: (...args: unknown[]) =>
    intersectSiteScopesMock(...(args as [unknown, unknown])),
  siteScopeFingerprint: vi.fn((scope: { kind: string }) =>
    scope.kind === 'restricted' ? 'a'.repeat(64) : 'f'.repeat(64)
  ),
  persistedSiteScopeValues: vi.fn((authority: any) => ({
    executionScopeVersion: 1,
    executionScopeKind: authority.scope.kind,
    executionScopeSiteIds:
      authority.scope.kind === 'restricted' ? authority.scope.siteIds : null,
    executionScopeUserId: authority.principalUserId,
    executionScopeFingerprint: authority.fingerprint,
    executionScopeCapturedAt: authority.capturedAt,
    executionScopePrincipalKind: 'user',
  })),
  };
});

const sendEmailMock = vi.fn();
vi.mock('../services/email', () => ({
  getEmailService: vi.fn(() => ({ sendEmail: sendEmailMock })),
}));

const loadReportBrandingForOrgMock = vi.fn(async () => ({
  name: 'Olive MSP',
  logoDataUrl: null,
  logoAspect: null,
}));
const loadReportBrandingForPartnerMock = vi.fn(async (_partnerId: string) => ({
  name: 'Partner MSP',
  logoDataUrl: null,
  logoAspect: null,
}));
vi.mock('../services/reportBranding', () => ({
  loadReportBrandingForOrg: (...args: unknown[]) => loadReportBrandingForOrgMock(...(args as [])),
  loadReportBrandingForPartner: (...args: unknown[]) =>
    loadReportBrandingForPartnerMock(...(args as [string])),
}));

// Passthrough mock of the shared PDF renderer with a failure switch: by default
// it delegates to the REAL buildReportPdf (so the %PDF magic-byte test stays a
// genuine end-to-end Node render proof); flipping `shouldThrow` simulates a
// render bug to verify delivery degrades to a link-only email instead of failing.
const pdfRender = vi.hoisted(() => ({ shouldThrow: false }));
vi.mock('@breeze/shared/reportPdf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared/reportPdf')>();
  return {
    ...actual,
    buildReportPdf: (...args: Parameters<typeof actual.buildReportPdf>) => {
      if (pdfRender.shouldThrow) throw new Error('render exploded');
      return actual.buildReportPdf(...args);
    },
  };
});

vi.mock('../services/redis', () => ({
  isRedisAvailable: vi.fn(() => false),
  getBullMQConnection: vi.fn(() => ({})),
}));

// Defaults to 'all' so every pre-existing test (written against the
// single-process shape) keeps exercising the inline path unchanged; role-gate
// tests below flip this per-test and restore it in their own finally.
const breezeRoleState = vi.hoisted(() => ({ role: 'all' as 'all' | 'api' | 'worker' }));
vi.mock('../config/env', () => ({
  breezeRole: () => breezeRoleState.role,
}));

vi.mock('./workerObservability', () => ({
  attachWorkerObservability: vi.fn(),
}));

const captureExceptionMock = vi.fn();
vi.mock('../services/sentry', () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...(args as [])),
  captureMessage: vi.fn(),
}));

import {
  lastOccurrenceKey,
  isDue,
  wallClockIn,
  findDueReports,
  processCheckSchedules,
  processRunScheduledReport,
  buildOccurrenceClaimCas,
  resolveScheduledReportRecipients,
  resolveScheduledReportRecipientSets,
  resolveScheduledDeliveryContext,
  trendLineOf,
} from './reportScheduleWorker';
import { seriesChildGate } from '../services/reportSeries/reconcile';
import { persistedSiteScopeValues } from '../services/siteScope';
import { getEmailService } from '../services/email';
import { ReportTooManyRowsError } from '../services/reportErrors';

const REPORT_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID = '22222222-2222-2222-2222-222222222222';
const RUN_ID = '33333333-3333-3333-3333-333333333333';

function selectChain(rows: unknown[]) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.limit = vi.fn(async () => rows);
  // findDueReports awaits the chain after .where() (no .limit()).
  chain.then = (resolve: (v: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
  return chain;
}

function insertChain(rows: unknown[]) {
  const chain = {
    values: vi.fn(),
    returning: vi.fn(async () => rows),
  };
  chain.values.mockReturnValue(chain);
  return chain;
}

function updateChain() {
  const chain: Record<string, unknown> = {};
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(async () => []);
  return chain;
}

/** For the CAS claim: `.update().set().where().returning()` — `rows` mimics
 * what Postgres would RETURNING: one row on a won claim, none on a lost one. */
function claimUpdateChain(rows: Array<{ id: string }>) {
  const chain: Record<string, unknown> = {};
  chain.set = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.returning = vi.fn(async () => rows);
  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
  breezeRoleState.role = 'all';
  selectMock.mockReset();
  selectMock.mockReturnValue(selectChain([]));
  insertMock.mockReset();
  updateMock.mockReset();
  // Multi-org series W01: a completed scheduled run makes one more update (its
  // delivery summary); unqueued updates get a harmless chain.
  updateMock.mockReturnValue(updateChain());
  generateReportMock.mockReset();
  reportExecutionPreflightMock.mockReset();
  resolveLiveReportTypePermissionsMock.mockReset();
  resolveLiveReportTypePermissionsMock.mockResolvedValue(true);
  previousBaselineForMock.mockReset();
  sendEmailMock.mockReset();
  loadReportBrandingForOrgMock.mockReset();
  loadReportBrandingForOrgMock.mockResolvedValue({
    name: 'Olive MSP',
    logoDataUrl: null,
    logoAspect: null,
  });
  pdfRender.shouldThrow = false;
  previousBaselineForMock.mockResolvedValue(undefined);
  scopeState.decodeError = null;
  scopeState.decodedScope = {
    version: 1,
    kind: 'unrestricted',
    orgId: ORG_ID,
  };
  scopeState.intersection = {
    version: 1,
    kind: 'unrestricted',
    orgId: ORG_ID,
  };
  scopeState.liveResult = {
    ok: true,
    authority: {
      principalKind: 'user',
      scope: {
        version: 1,
        kind: 'unrestricted',
        orgId: ORG_ID,
      },
      principalUserId: '44444444-4444-4444-8444-444444444444',
      capturedAt: new Date('2026-07-25T12:00:00.000Z'),
      fingerprint: 'f'.repeat(64),
    },
  };
});

// ─── Occurrence math (pure) ──────────────────────────────────────────────────

describe('lastOccurrenceKey', () => {
  // 2026-07-01T15:00:00Z = 10:00 in America/Chicago (CDT, UTC-5), a Wednesday.
  const now = new Date('2026-07-01T15:00:00Z');

  it('daily: uses today when the scheduled time has passed', () => {
    const key = lastOccurrenceKey(now, 'daily', { time: '09:00' }, 'America/Chicago');
    expect(key).toBe(202607010900);
  });

  it('daily: falls back to yesterday when the scheduled time is still ahead', () => {
    const key = lastOccurrenceKey(now, 'daily', { time: '17:30' }, 'America/Chicago');
    expect(key).toBe(202606301730);
  });

  it('daily: respects the timezone (same instant, different wall clock)', () => {
    // 15:00 UTC — a 16:00 UTC schedule hasn't happened yet today in UTC.
    const key = lastOccurrenceKey(now, 'daily', { time: '16:00' }, 'UTC');
    expect(key).toBe(202606301600);
  });

  it('weekly: most recent scheduled weekday, honoring time-of-day on the same day', () => {
    // now is Wednesday 10:00 Chicago.
    expect(lastOccurrenceKey(now, 'weekly', { time: '09:00', day: 'wednesday' }, 'America/Chicago')).toBe(202607010900);
    // Wednesday 11:00 hasn't happened yet → previous Wednesday.
    expect(lastOccurrenceKey(now, 'weekly', { time: '11:00', day: 'wednesday' }, 'America/Chicago')).toBe(202606241100);
    expect(lastOccurrenceKey(now, 'weekly', { time: '09:00', day: 'monday' }, 'America/Chicago')).toBe(202606290900);
  });

  it('monthly: clamps the 31st to short months', () => {
    // Feb 2026 has 28 days; asking for the 31st on Mar 1 resolves to Feb 28.
    const marchFirst = new Date('2026-03-01T12:00:00Z');
    const key = lastOccurrenceKey(marchFirst, 'monthly', { time: '09:00', date: '31' }, 'UTC');
    expect(key).toBe(202602280900);
  });

  it('monthly: rolls to the previous year in January', () => {
    const janFirst = new Date('2026-01-01T00:30:00Z');
    const key = lastOccurrenceKey(janFirst, 'monthly', { time: '09:00', date: '15' }, 'UTC');
    expect(key).toBe(202512150900);
  });

  it('defaults invalid time strings to 09:00 and invalid zones to UTC', () => {
    expect(lastOccurrenceKey(now, 'daily', { time: 'bogus' }, 'UTC')).toBe(202607010900);
    expect(lastOccurrenceKey(now, 'daily', { time: '09:00' }, 'Not/AZone')).toBe(202607010900);
  });
});

describe('isDue', () => {
  const occurrence = 202607010900; // Jul 1 2026, 09:00 wall clock

  it('never-generated reports are due', () => {
    expect(isDue(null, occurrence, 'UTC')).toBe(true);
  });

  it('due when last generation predates the occurrence', () => {
    expect(isDue(new Date('2026-06-30T09:05:00Z'), occurrence, 'UTC')).toBe(true);
  });

  it('not due when last generation is at/after the occurrence', () => {
    expect(isDue(new Date('2026-07-01T09:00:00Z'), occurrence, 'UTC')).toBe(false);
    expect(isDue(new Date('2026-07-01T12:00:00Z'), occurrence, 'UTC')).toBe(false);
  });

  it('compares in the schedule timezone, not UTC', () => {
    // 2026-07-01T13:30:00Z is 08:30 in Chicago — before the 09:00 occurrence.
    expect(isDue(new Date('2026-07-01T13:30:00Z'), occurrence, 'America/Chicago')).toBe(true);
    // 14:30Z is 09:30 Chicago — after it.
    expect(isDue(new Date('2026-07-01T14:30:00Z'), occurrence, 'America/Chicago')).toBe(false);
  });
});

describe('trendLineOf (executive summary, #12045)', () => {
  const windowed = (pct: number) => ({ devices: { total: 12, online: 4, healthPercentage: 33, recentWindowDays: 7, recentlySeen: 11, recentlySeenPercentage: pct } });

  it('reports the windowed availability the PDF headlines, not the share online at generation', () => {
    expect(trendLineOf({ summary: windowed(92) })).toBe('Fleet availability (seen in last 7 days) 92%.');
  });

  it('compares only against a previous run that measured the same thing', () => {
    expect(trendLineOf({ summary: windowed(92), previous: { generatedAt: null, summary: windowed(83) } }))
      .toBe('Fleet availability (seen in last 7 days) 92% — up from 83% last run.');
    // A pre-#12045 baseline only knows the point-in-time share: no delta.
    expect(trendLineOf({ summary: windowed(92), previous: { generatedAt: null, summary: { devices: { healthPercentage: 33 } } } }))
      .toBe('Fleet availability (seen in last 7 days) 92%.');
  });

  it('does not compare against a previous run that had no devices', () => {
    // That run's 100 is a default, not a measurement.
    const empty = { devices: { total: 0, healthPercentage: 100, recentWindowDays: 7, recentlySeen: 0, recentlySeenPercentage: 100 } };
    expect(trendLineOf({ summary: windowed(92), previous: { generatedAt: null, summary: empty } }))
      .toBe('Fleet availability (seen in last 7 days) 92%.');
    expect(trendLineOf({ summary: { devices: { total: 12, healthPercentage: 33 } }, previous: { generatedAt: null, summary: { devices: { total: 0, healthPercentage: 100 } } } }))
      .toBe('Fleet health 33%.');
  });

  it('reports no fleet figure for an empty fleet', () => {
    expect(trendLineOf({ summary: { devices: { total: 0, healthPercentage: 100, recentWindowDays: 7, recentlySeen: 0, recentlySeenPercentage: 100 } } })).toBeNull();
  });

  it('drops the up/down clause when the windowed figure is unchanged', () => {
    expect(trendLineOf({ summary: windowed(92), previous: { generatedAt: null, summary: windowed(92) } }))
      .toBe('Fleet availability (seen in last 7 days) 92%.');
  });

  it('keeps the legacy wording for a snapshot without the windowed figure', () => {
    expect(trendLineOf({ summary: { devices: { healthPercentage: 33 } }, previous: { generatedAt: null, summary: { devices: { healthPercentage: 50 } } } }))
      .toBe('Fleet health 33% — down from 50% last run.');
  });
});

describe('wallClockIn', () => {
  it('falls back to UTC for unknown zones', () => {
    const wc = wallClockIn(new Date('2026-07-01T15:04:00Z'), 'Invalid/Zone');
    expect(wc).toMatchObject({ y: 2026, m: 7, d: 1, hh: 15, mm: 4 });
  });
});

describe('resolveScheduledReportRecipients', () => {
  it('unions contact and legacy recipients, logs null emails, and dedupes case-insensitively', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    selectMock.mockReturnValueOnce(selectChain([
      { contactId: 'contact-a', email: 'Ops@Example.test' },
      { contactId: 'contact-b', email: null },
      ...Array.from({ length: 45 }, (_, index) => ({
        contactId: `contact-${index}`,
        email: `user${index}@example.test`,
      })),
    ]));

    try {
      const recipients = await resolveScheduledReportRecipients({
        reportId: 'report-1',
        orgId: '11111111-1111-4111-8111-111111111111',
        config: {
          emailRecipients: [
            'ops@example.test',
            'legacy@example.test',
            'invalid',
          ],
        },
      });

      expect(recipients).toHaveLength(47);
      expect(
        recipients.filter((email) => email.toLowerCase() === 'ops@example.test'),
      ).toHaveLength(1);
      expect(recipients).toContain('legacy@example.test');
      expect(warn).toHaveBeenCalledWith(
        '[ReportScheduleWorker] Recipient contact has no email; skipping',
        expect.objectContaining({
          reportId: 'report-1',
          contactId: 'contact-b',
        }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('caps the union at 50 addresses in first-seen order (contacts before legacy) and warns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    selectMock.mockReturnValueOnce(selectChain(
      Array.from({ length: 60 }, (_, index) => ({
        contactId: `contact-${index}`,
        email: `user${index}@example.test`,
      })),
    ));

    try {
      const recipients = await resolveScheduledReportRecipients({
        reportId: 'report-1',
        orgId: '11111111-1111-4111-8111-111111111111',
        config: { emailRecipients: ['legacy@example.test'] },
      });

      expect(recipients).toHaveLength(50);
      expect(recipients[0]).toBe('user0@example.test');
      expect(recipients).not.toContain('legacy@example.test');
      expect(warn).toHaveBeenCalledWith(
        '[ReportScheduleWorker] Recipient union exceeds 50; truncating',
        expect.objectContaining({ reportId: 'report-1', requested: 61 }),
      );
    } finally {
      warn.mockRestore();
    }
  });
});

describe('resolveScheduledReportRecipientSets (multi-org report series W01)', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';

  it('treats contacts and valid typed addresses alike as customers of a non-series report (no CC), counting every dropped address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    selectMock.mockReturnValueOnce(selectChain([
      { contactId: 'contact-a', email: 'Ops@Example.test' },
      { contactId: 'contact-b', email: null },
      { contactId: 'contact-c', email: 'not-an-email' },
      { contactId: 'contact-d', email: 'owner@example.test' },
    ]));

    try {
      const sets = await resolveScheduledReportRecipientSets({
        reportId: 'report-1',
        orgId: ORG,
        config: {
          emailRecipients: ['ops@example.test', 'typed@customer.test', 'invalid', 42],
        },
      });

      // Coordinator ruling: a non-series report has no internal CC.
      expect(sets.customer).toEqual(['Ops@Example.test', 'owner@example.test', 'typed@customer.test']);
      expect(sets.cc).toEqual([]);
      // A typed address that is also a contact is delivered (and counted) once.
      expect(sets.recipients).toEqual(sets.customer);
      // contact-b (no email), contact-c (invalid), 'invalid', 42 — a duplicate is not a drop.
      expect(sets.dropped).toBe(4);
    } finally {
      warn.mockRestore();
    }
  });

  it('counts recipients cut by the 50-address cap as dropped, contacts kept first', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    selectMock.mockReturnValueOnce(selectChain(
      Array.from({ length: 48 }, (_, index) => ({
        contactId: `contact-${index}`,
        email: `user${index}@example.test`,
      })),
    ));

    try {
      const sets = await resolveScheduledReportRecipientSets({
        reportId: 'report-1',
        orgId: ORG,
        config: { emailRecipients: ['a@typed.test', 'b@typed.test', 'c@typed.test', 'd@typed.test'] },
      });

      expect(sets.customer).toHaveLength(50);
      expect(sets.customer.slice(48)).toEqual(['a@typed.test', 'b@typed.test']);
      expect(sets.cc).toEqual([]);
      expect(sets.recipients).toHaveLength(50);
      expect(sets.dropped).toBe(2);
      expect(warn).toHaveBeenCalledWith(
        '[ReportScheduleWorker] Recipient union exceeds 50; truncating',
        expect.objectContaining({ reportId: 'report-1', requested: 52 }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('resolves only the typed addresses for a partner-owned definition: no contact query', async () => {
    const sets = await resolveScheduledReportRecipientSets({
      reportId: 'report-1',
      orgId: null,
      config: { emailRecipients: ['cfo@msp.test'] },
    });

    expect(selectMock).not.toHaveBeenCalled();
    expect(sets).toEqual({
      customer: ['cfo@msp.test'],
      cc: [],
      recipients: ['cfo@msp.test'],
      dropped: 0,
    });
  });
});

// ─── Due discovery ───────────────────────────────────────────────────────────

describe('findDueReports', () => {
  it('flags never-run schedules and skips fresh ones, resolving org tz', async () => {
    const now = new Date('2026-07-01T15:00:00Z'); // 10:00 Chicago
    selectMock.mockReturnValueOnce(
      selectChain([
        {
          id: REPORT_ID,
          schedule: 'daily',
          lastGeneratedAt: null, // never ran, saved before today's 09:00 → due
          createdAt: new Date('2026-06-20T12:00:00Z'),
          config: { schedule: { time: '09:00' } },
          orgSettings: { timezone: 'America/Chicago' },
          partnerTimezone: 'UTC',
          partnerSettings: {},
        },
        {
          id: ORG_ID,
          schedule: 'daily',
          // 09:30 Chicago → already ran. `reports.last_generated_at` is an
          // offsetless `timestamp`; Drizzle decodes it as UTC, so this is the
          // Date the worker receives on any host.
          lastGeneratedAt: new Date('2026-07-01T14:30:00Z'),
          config: { schedule: { time: '09:00' } },
          orgSettings: { timezone: 'America/Chicago' },
          partnerTimezone: 'UTC',
          partnerSettings: {},
        },
      ]),
    );
    selectMock.mockReturnValueOnce(selectChain([{ count: 0 }]));

    const due = await findDueReports(now);
    // lastGeneratedAt is the OBSERVED value at discovery time — the inline CAS
    // claim (processCheckSchedules) uses it to detect a concurrent claim.
    expect(due).toEqual([{ id: REPORT_ID, occurrenceKey: 202607010900, lastGeneratedAt: null }]);
  });

  it('falls back to the partner timezone when the org has none', async () => {
    // 03:00 UTC = 22:00 previous day in Chicago: a daily 09:00 Chicago report
    // last run yesterday 09:05 Chicago is NOT due yet.
    const now = new Date('2026-07-01T03:00:00Z');
    selectMock.mockReturnValueOnce(
      selectChain([
        {
          id: REPORT_ID,
          schedule: 'daily',
          // 09:05 Chicago Jun 30.
          lastGeneratedAt: new Date('2026-06-30T14:05:00Z'),
          config: { schedule: { time: '09:00' } },
          orgSettings: {},
          partnerTimezone: 'America/Chicago',
          partnerSettings: {},
        },
      ]),
    );
    selectMock.mockReturnValueOnce(selectChain([{ count: 0 }]));

    expect(await findDueReports(now)).toEqual([]);
  });

  describe('a stored schedule that is not of the shape the builder writes', () => {
    const NOW = new Date('2026-07-01T15:00:00Z'); // a Wednesday
    const row = (id: string, over: Record<string, unknown> = {}) => ({
      id, schedule: 'weekly', lastGeneratedAt: null, createdAt: new Date('2026-06-01T12:00:00Z'),
      config: { schedule: { time: '09:00', day: 'monday' } }, orgSettings: {}, partnerTimezone: 'UTC', partnerSettings: {}, ...over,
    });
    const scan = (rows: unknown[]) => {
      selectMock.mockReturnValueOnce(selectChain(rows)).mockReturnValueOnce(selectChain([{ count: 0 }]));
      return findDueReports(NOW);
    };

    it.each([
      [{ time: '09:00', day: 1 }], [{ time: 900, day: 'monday' }], [{ time: null, day: null }], [{ time: '09:00', day: ['monday'] }],
      [[]], ['weekly'], [null],
    ])('%j is due at the defaults: monday, 09:00', async (schedule) => {
      expect(await scan([row('report-a', { config: { schedule } })])).toEqual([
        { id: 'report-a', occurrenceKey: 202606290900, lastGeneratedAt: null },
      ]);
    });

    it('a report that cannot be evaluated is skipped and named once a day', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      // Every schedule value has a default, so this takes a date JavaScript cannot hold.
      const rows = [row('report-a'), row('report-b', { createdAt: new Date(Number.NaN) }), row('report-c')];
      try {
        expect((await scan(rows)).map((due) => due.id)).toEqual(['report-a', 'report-c']);
        await scan(rows);
        expect(error.mock.calls).toEqual([[
          '[Schedules] report report-b: the stored schedule cannot be evaluated (malformed_schedule); it does not run until it is corrected',
        ]]);
      } finally {
        error.mockRestore();
      }
    });
  });

  it('observes legacy/null schedules skipped by the complete-scope polling gate', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ count: 2 }]));
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      expect(await findDueReports(new Date('2026-07-01T15:00:00Z')))
        .toEqual([]);
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining('scope reauthorization'),
        expect.objectContaining({ count: 2 }),
      );
    } finally {
      consoleWarn.mockRestore();
    }
  });
});

// ─── Occurrence CAS + all-role gating (inline fallback) ─────────────────────

describe('processCheckSchedules inline fallback (occurrence CAS + role gate)', () => {
  function dueRow(overrides: Partial<{ id: string; lastGeneratedAt: Date | null }> = {}) {
    return {
      id: REPORT_ID,
      schedule: 'daily',
      lastGeneratedAt: null,
      config: { schedule: { time: '09:00' } },
      orgSettings: null,
      partnerTimezone: null,
      partnerSettings: null,
      ...overrides,
    };
  }

  it.each(['worker', 'api'] as const)(
    "role %s: skips the inline fallback entirely (even with Redis down) — never claims, never generates",
    async (role) => {
      breezeRoleState.role = role;
      selectMock.mockReturnValueOnce(selectChain([dueRow()]));
      selectMock.mockReturnValueOnce(selectChain([{ count: 0 }]));
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        await expect(processCheckSchedules()).resolves.toBeUndefined();
        expect(consoleWarn).toHaveBeenCalledWith(
          expect.stringContaining(`Redis unavailable outside 'all' role`),
        );
      } finally {
        consoleWarn.mockRestore();
      }

      expect(updateMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(generateReportMock).not.toHaveBeenCalled();
    },
  );

  it("'all' role claims the occurrence via CAS before running it", async () => {
    selectMock.mockReturnValueOnce(selectChain([dueRow({ lastGeneratedAt: null })]));
    selectMock.mockReturnValueOnce(selectChain([{ count: 0 }]));
    const claim = claimUpdateChain([{ id: REPORT_ID }]);
    updateMock.mockReturnValueOnce(claim);
    // processRunScheduledReport's own path after the claim.
    selectMock.mockReturnValueOnce(selectChain([{
      id: REPORT_ID,
      orgId: ORG_ID,
      name: 'Nightly inventory',
      type: 'device_inventory',
      format: 'csv',
      schedule: 'daily',
      config: {},
      lastGeneratedAt: null,
      executionScopeVersion: 1,
      executionScopeKind: 'unrestricted',
      executionScopeSiteIds: null,
      executionScopeUserId: '44444444-4444-4444-8444-444444444444',
      executionScopeFingerprint: 'f'.repeat(64),
      executionScopeCapturedAt: new Date('2026-07-24T12:00:00.000Z'),
    }]));
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain()); // reportRuns -> completed
    generateReportMock.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await expect(processCheckSchedules()).resolves.toBeUndefined();

    expect(claim.where).toHaveBeenCalledTimes(1);
    expect(generateReportMock).toHaveBeenCalledTimes(1);
    // Two updates happened inside processRunScheduledReport (the reportRuns
    // completion, then its W01 delivery summary) — the claim's own update
    // already stamped lastGeneratedAt, so processRunScheduledReport must not
    // have stamped it again (that would make four).
    expect(updateMock).toHaveBeenCalledTimes(3);
  });

  it("'all' role threads a NON-NULL observed lastGeneratedAt into the claim (not a hardcoded null)", async () => {
    // Every other CAS test in this describe block uses `lastGeneratedAt: null`,
    // so a mutation that hardcodes `claimReportOccurrence(item.id, null)` in
    // processCheckSchedules would pass them unnoticed (null replaced with null
    // is a no-op there). This case observes a previously-generated report and
    // asserts the CAS predicate actually threads that observed Date through —
    // as opposed to always claiming via `IS NULL`.
    const observed = new Date('2026-06-30T09:00:00.000Z');
    selectMock.mockReturnValueOnce(selectChain([dueRow({ lastGeneratedAt: observed })]));
    selectMock.mockReturnValueOnce(selectChain([{ count: 0 }]));
    const claim = claimUpdateChain([{ id: REPORT_ID }]);
    updateMock.mockReturnValueOnce(claim);
    // processRunScheduledReport's own path after the claim.
    selectMock.mockReturnValueOnce(selectChain([{
      id: REPORT_ID,
      orgId: ORG_ID,
      name: 'Nightly inventory',
      type: 'device_inventory',
      format: 'csv',
      schedule: 'daily',
      config: {},
      lastGeneratedAt: observed,
      executionScopeVersion: 1,
      executionScopeKind: 'unrestricted',
      executionScopeSiteIds: null,
      executionScopeUserId: '44444444-4444-4444-8444-444444444444',
      executionScopeFingerprint: 'f'.repeat(64),
      executionScopeCapturedAt: new Date('2026-07-24T12:00:00.000Z'),
    }]));
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain()); // reportRuns -> completed
    generateReportMock.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await expect(processCheckSchedules()).resolves.toBeUndefined();

    expect(claim.where).toHaveBeenCalledTimes(1);
    const casArg = (claim.where as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    // The predicate actually used must equal the CAS built from the OBSERVED
    // value (equality against the timestamp) and must NOT equal the CAS built
    // from null (an IS NULL claim) — that distinguishes a genuine thread from
    // a hardcoded-null mutation.
    expect(casArg).toEqual(buildOccurrenceClaimCas(REPORT_ID, observed));
    expect(casArg).not.toEqual(buildOccurrenceClaimCas(REPORT_ID, null));
  });

  it("a lost claim (concurrent tick already won it) skips the report without generating", async () => {
    selectMock.mockReturnValueOnce(selectChain([dueRow({ lastGeneratedAt: null })]));
    selectMock.mockReturnValueOnce(selectChain([{ count: 0 }]));
    updateMock.mockReturnValueOnce(claimUpdateChain([])); // lost the race — no row returned
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(processCheckSchedules()).resolves.toBeUndefined();
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining('already claimed by a concurrent check'),
      );
    } finally {
      consoleWarn.mockRestore();
    }

    expect(insertMock).not.toHaveBeenCalled();
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  it('the queued (Redis-available) path stays byte-identical: no claim, jobId dedup, real retry attempts', async () => {
    const { isRedisAvailable } = await import('../services/redis');
    vi.mocked(isRedisAvailable).mockReturnValue(true);

    try {
      selectMock.mockReturnValueOnce(selectChain([dueRow({ id: REPORT_ID, lastGeneratedAt: null })]));
      selectMock.mockReturnValueOnce(selectChain([{ count: 0 }]));

      await expect(processCheckSchedules()).resolves.toBeUndefined();

      // No CAS claim, no inline execution — the queue absorbs the dedup/retry.
      expect(updateMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
      expect(generateReportMock).not.toHaveBeenCalled();
      // occurrenceKey is computed from the real current time (findDueReports
      // is called with `new Date()`), so it isn't hard-coded here — only its
      // presence and consistent use in both the payload and the jobId matter.
      expect(queueAddMock).toHaveBeenCalledTimes(1);
      const [name, payload, opts] = queueAddMock.mock.calls[0]!;
      expect(name).toBe('run-scheduled-report');
      expect(payload).toMatchObject({ type: 'run-scheduled-report', reportId: REPORT_ID });
      const occurrenceKey = (payload as { occurrenceKey: number }).occurrenceKey;
      expect(opts).toEqual(
        expect.objectContaining({
          jobId: `report-sched-run-${REPORT_ID}-${occurrenceKey}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 30_000 },
        }),
      );
    } finally {
      vi.mocked(isRedisAvailable).mockReturnValue(false);
    }
  });
});

// ─── Execution ───────────────────────────────────────────────────────────────

describe('processRunScheduledReport', () => {
  const report = {
    id: REPORT_ID,
    orgId: ORG_ID,
    name: 'Nightly inventory',
    type: 'device_inventory',
    format: 'csv',
    schedule: 'daily',
    config: { schedule: { time: '09:00' }, emailRecipients: ['ops@example.com', 'not-an-email'] },
    lastGeneratedAt: null,
    executionScopeVersion: 1,
    executionScopeKind: 'unrestricted',
    executionScopeSiteIds: null,
    executionScopeUserId: '44444444-4444-4444-8444-444444444444',
    executionScopeFingerprint: 'f'.repeat(64),
    executionScopeCapturedAt: new Date('2026-07-24T12:00:00.000Z'),
  };

  // #3198 W02 ruling F1: an org-owned msp_staff (business) report is re-checked
  // on the PARTNER axis only — an execution user who reaches the org through
  // an org membership alone (a customer user) is denied.
  it('re-checks an org-owned ar_aging report on the partner axis only, and denies scope_permission_missing', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ ...report, type: 'ar_aging', config: { schedule: { time: '09:00' } } }]));
    resolveLiveReportTypePermissionsMock.mockResolvedValueOnce(false);
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(resolveLiveReportTypePermissionsMock).toHaveBeenCalledWith(
      report.executionScopeUserId,
      { orgId: ORG_ID },
      [{ resource: 'invoices', action: 'read' }],
      { partnerAxisOnly: true },
    );
    expect(failedInsert.values).toHaveBeenCalledWith(
      // #4247: a denial run carries its parent's owner like every other run.
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'scope_permission_missing',
        orgId: ORG_ID,
        partnerId: null,
      }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  // #4247: the series gate records its skip run BEFORE any authority
  // resolution — it must still carry the (org-owned) child's owner.
  it('records a series-gate skip run on the child report\'s org owner', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ ...report, seriesId: 'series-1', seriesRevision: 1 }]));
    vi.mocked(seriesChildGate).mockResolvedValueOnce('skip_disabled');
    const skipInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(skipInsert);

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(skipInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        reportId: REPORT_ID,
        status: 'failed',
        errorMessage: 'series_skip_disabled',
        orgId: ORG_ID,
        partnerId: null,
      }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  it('stores a completed run, stamps lastGeneratedAt, and emails valid recipients with a CSV', async () => {
    selectMock.mockReturnValueOnce(selectChain([report]));
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(selectChain([])); // org/partner timezone lookup
    const runInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(runInsert);
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'pc-1' }], rowCount: 1 });

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(resolveLiveReportAuthorityMock).toHaveBeenCalledWith(
      report.executionScopeUserId,
      ORG_ID,
      'export',
    );
    // #3198 W01 — the org owner axis is threaded into decode and preflight.
    expect(decodeSiteScopeMock).toHaveBeenCalledWith(expect.anything(), { orgId: ORG_ID });
    expect(reportExecutionPreflightMock).toHaveBeenCalledWith(
      { orgId: ORG_ID },
      report.config,
      expect.anything(),
      'device_inventory',
    );
    // A legacy type declares no extra permissions: no re-check query.
    expect(resolveLiveReportTypePermissionsMock).not.toHaveBeenCalled();
    expect(generateReportMock).toHaveBeenCalledWith(
      'device_inventory',
      { kind: 'organization', orgId: ORG_ID },
      report.config,
      expect.objectContaining({
        principalKind: 'user',
        scope: expect.objectContaining({ kind: 'unrestricted', orgId: ORG_ID }),
        principalUserId: report.executionScopeUserId,
        fingerprint: 'f'.repeat(64),
      }),
    );
    expect(runInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        partnerId: null,
        executionScopeVersion: 1,
        executionScopeKind: 'unrestricted',
        executionScopeSiteIds: null,
        executionScopeUserId: report.executionScopeUserId,
        executionScopeFingerprint: 'f'.repeat(64),
        executionScopeCapturedAt: expect.any(Date),
        requestedByKind: 'user',
        requestedByUserId: report.executionScopeUserId,
        requestedByPortalUserId: null,
      }),
    );
    // First update stamps reports.lastGeneratedAt, second completes the run.
    expect(updates[0]!.set).toHaveBeenCalledWith(expect.objectContaining({ lastGeneratedAt: expect.any(Date) }));
    expect(updates[1]!.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed', rowCount: 1, result: { rows: [{ hostname: 'pc-1' }], rowCount: 1 } }),
    );
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const mail = sendEmailMock.mock.calls[0]![0] as {
      to: string[];
      subject: string;
      attachments: Array<{ filename: string }>;
    };
    expect(mail.to).toEqual(['ops@example.com']); // invalid recipient filtered out
    expect(mail.subject).toContain('Nightly inventory');
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments[0]!.filename).toMatch(/device_inventory-report-.*\.csv/);
  });

  it('skips its own lastGeneratedAt stamp when the caller already claimed the occurrence', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ ...report, config: {} }]));
    const runInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(runInsert);
    const runCompleteUpdate = updateChain();
    updateMock.mockReturnValueOnce(runCompleteUpdate);
    generateReportMock.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await processRunScheduledReport(
      { type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 },
      { occurrenceClaimed: true },
    );

    // Two updates — the run completion, then its delivery summary (W01). If
    // the stamp update also fired there would be three, like the unclaimed
    // test above.
    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(runCompleteUpdate.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed' }),
    );
    expect(updateMock.mock.results[1]!.value.set).toHaveBeenCalledWith({
      deliveryStatus: 'no_recipients',
      recipientCount: 0,
    });
  });

  it('rejects an out-of-authority saved config before running insert, baseline, generation, update, or delivery', async () => {
    const restricted = {
      version: 1 as const,
      kind: 'restricted' as const,
      orgId: ORG_ID,
      siteIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    };
    const scopedReport = {
      ...report,
      config: {
        filters: { siteIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'] },
      },
      executionScopeKind: 'restricted',
      executionScopeSiteIds: restricted.siteIds,
    };
    selectMock.mockReturnValueOnce(selectChain([scopedReport]));
    scopeState.decodedScope = restricted;
    scopeState.intersection = restricted;
    scopeState.liveResult = {
      ok: true,
      authority: {
        ...scopeState.liveResult.authority,
        scope: restricted,
      },
    };
    reportExecutionPreflightMock.mockImplementationOnce(() => {
      throw new Error('outside authority');
    });
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    });

    expect(reportExecutionPreflightMock).toHaveBeenCalled();
    expect(failedInsert.values).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      errorMessage: 'scope_config_outside_authority',
    }));
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(previousBaselineForMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  describe('device groups (#13138)', () => {
    const GROUP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const scopedReport = { ...report, config: { filters: { groupIds: [GROUP_ID] }, emailRecipients: ['ops@example.com'] } };
    let realResolver: typeof import('../services/reportDeviceGroups').resolveReportDeviceGroups;

    beforeEach(async () => {
      realResolver = (await vi.importActual<typeof import('../services/reportDeviceGroups')>('../services/reportDeviceGroups'))
        .resolveReportDeviceGroups;
      resolveReportDeviceGroupsMock.mockReset();
      resolveReportDeviceGroupsMock.mockImplementation(realResolver);
    });

    function expectDeniedBeforeGeneration(failedInsert: ReturnType<typeof insertChain>, reason: string) {
      expect(failedInsert.values).toHaveBeenCalledWith(expect.objectContaining({
        status: 'failed',
        errorMessage: reason,
        orgId: ORG_ID,
      }));
      expect(insertMock).toHaveBeenCalledTimes(1);
      expect(generateReportMock).not.toHaveBeenCalled();
      expect(previousBaselineForMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
      expect(sendEmailMock).not.toHaveBeenCalled();
    }

    it('a deleted group denies scope_group_unavailable before generation', async () => {
      selectMock.mockReturnValueOnce(selectChain([scopedReport]));
      selectMock.mockReturnValueOnce(selectChain([])); // the group read: no row
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

      expect(resolveReportDeviceGroupsMock).toHaveBeenCalledWith(ORG_ID, [GROUP_ID], scopeState.intersection);
      expectDeniedBeforeGeneration(failedInsert, 'scope_group_unavailable');
    });

    it('a restricted principal whose group site left the scope is denied', async () => {
      const restricted = { version: 1 as const, kind: 'restricted' as const, orgId: ORG_ID, siteIds: [SITE_A] };
      selectMock.mockReturnValueOnce(selectChain([{ ...scopedReport, executionScopeKind: 'restricted', executionScopeSiteIds: [SITE_A, SITE_B] }]));
      // The group still exists in the org, but at SITE_B, which the live scope lost.
      selectMock.mockReturnValueOnce(selectChain([{
        id: GROUP_ID, orgId: ORG_ID, partnerId: null, siteId: SITE_B, name: 'Kiosks', type: 'static',
        filterConditions: null, filterRevision: 1, evaluatedRevision: 1, evaluatedAt: null,
        evaluationFailedOrgs: 0, evaluationFailedAt: null, orgPartnerId: null,
      }]));
      scopeState.decodedScope = { ...restricted, siteIds: [SITE_A, SITE_B] };
      scopeState.intersection = restricted;
      scopeState.liveResult = { ok: true, authority: { ...scopeState.liveResult.authority, scope: restricted } };
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

      expect(resolveReportDeviceGroupsMock).toHaveBeenCalledWith(ORG_ID, [GROUP_ID], restricted);
      expectDeniedBeforeGeneration(failedInsert, 'scope_group_unavailable');
    });

    it('a failed group read is scope_unverifiable, not a group refusal', async () => {
      selectMock.mockReturnValueOnce(selectChain([scopedReport]));
      resolveReportDeviceGroupsMock.mockRejectedValueOnce(new Error('connection reset'));
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

      expectDeniedBeforeGeneration(failedInsert, 'scope_unverifiable');
    });

    it('available groups run the report and the email names them', async () => {
      const deviceGroups = [{ id: GROUP_ID, name: 'Kiosks', owner: 'organization', evaluationState: 'current', evaluatedAt: null, static: true }];
      resolveReportDeviceGroupsMock.mockResolvedValueOnce(deviceGroups);
      selectMock.mockReturnValueOnce(selectChain([scopedReport]));
      selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
      selectMock.mockReturnValueOnce(selectChain([])); // org/partner timezone lookup
      insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
      generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'pc-1' }], rowCount: 1, deviceGroups });

      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

      expect(generateReportMock).toHaveBeenCalledTimes(1);
      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      const mail = sendEmailMock.mock.calls[0]![0] as { text: string };
      expect(mail.text).toContain('Device group: Kiosks');
    });
  });

  it('marks the run failed (and still stamps lastGeneratedAt) when generation throws', async () => {
    selectMock.mockReturnValueOnce(selectChain([report]));
    // No org/partner timezone select here: generateReport throws before the
    // recipients branch (where the tz lookup now lives) is ever reached.
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockRejectedValueOnce(new Error('boom'));

    await expect(
      processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 }),
    ).rejects.toThrow('boom');

    expect(updates[1]!.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'boom' }),
    );
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('no-ops when the report was deleted or switched to one_time', async () => {
    selectMock.mockReturnValueOnce(selectChain([]));

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(insertMock).not.toHaveBeenCalled();
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  // Series W04 final review F2: Combine archives ordinary (non-series) rows. A
  // job enqueued before the combine, or retried with backoff, must not send
  // for the archived duplicate — its contacts now also sit on the adopted row.
  it('returns early for an ARCHIVED non-series row: no run row, generation or delivery', async () => {
    /** SQL-faithful load: the mocked table returns the archived row unless the
     *  load predicate carries `archived_at IS NULL` (what Postgres would do). */
    const archivedRow = { ...report, seriesId: null, archivedAt: new Date('2026-09-29T07:00:00.000Z') };
    const excludesArchived = (condition: unknown): boolean => {
      const seen = new Set<unknown>();
      const walk = (node: unknown): boolean => {
        if (node === null || typeof node !== 'object' || seen.has(node)) return false;
        seen.add(node);
        const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
        if (Array.isArray(chunks)
          && chunks.includes('reports.archived_at')
          && chunks.some((c) => JSON.stringify((c as { value?: unknown })?.value ?? null).includes('is null'))) {
          return true;
        }
        return Object.values(node as Record<string, unknown>).some(walk);
      };
      return walk(condition);
    };
    const load: Record<string, unknown> = {};
    load.from = vi.fn(() => load);
    load.where = vi.fn((condition: unknown) => {
      load.rows = excludesArchived(condition) ? [] : [archivedRow];
      return load;
    });
    load.limit = vi.fn(async () => load.rows);
    selectMock.mockReturnValueOnce(load);
    insertMock.mockReturnValue(insertChain([{ id: RUN_ID }]));
    generateReportMock.mockResolvedValue({ rows: [{ hostname: 'pc-1' }], rowCount: 1 });

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(load.where).toHaveBeenCalledTimes(1);
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('refuses a system-principal definition before resolving any authority', async () => {
    // P2-3 (#4190): the report scheduler has no acting user to reauthorize a
    // system-authored definition against, and must never invent one. A7 also
    // excludes the type from findDueReports; this is the defence in depth.
    selectMock.mockReturnValueOnce(
      selectChain([
        {
          ...report,
          executionScopeUserId: null,
          executionScopePrincipalKind: 'system',
        },
      ]),
    );
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    });

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        reportId: REPORT_ID,
        status: 'failed',
        errorMessage: 'system_principal_definition',
        requestedByKind: 'system',
        requestedByUserId: null,
        requestedByPortalUserId: null,
      }),
    );
    expect(decodeSiteScopeMock).not.toHaveBeenCalled();
    expect(resolveLiveReportAuthorityMock).not.toHaveBeenCalled();
    expect(intersectSiteScopesMock).not.toHaveBeenCalled();
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(previousBaselineForMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('refuses a portal-user definition before decoding or inventing a staff principal', async () => {
    selectMock.mockReturnValueOnce(selectChain([{
      ...report,
      executionScopeUserId: null,
      executionScopePrincipalKind: 'portal_user',
    }]));
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    });

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        reportId: REPORT_ID,
        status: 'failed',
        errorMessage: 'portal_user_principal_definition',
        requestedByKind: 'portal_user',
        requestedByUserId: null,
        requestedByPortalUserId: null,
      }),
    );
    expect(decodeSiteScopeMock).not.toHaveBeenCalled();
    expect(resolveLiveReportAuthorityMock).not.toHaveBeenCalled();
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  it.each([
    ['legacy scope', { decodedScope: { version: 1, kind: 'legacy_unscoped', orgId: ORG_ID } }],
    ['unverifiable scope', { decodeError: new Error('partial scope') }],
  ])('does not forge user provenance when denying a definition with no execution user for %s', async (_name, state) => {
    selectMock.mockReturnValueOnce(selectChain([{
      ...report,
      executionScopeUserId: null,
      executionScopePrincipalKind: null,
    }]));
    if ('decodedScope' in state) scopeState.decodedScope = state.decodedScope;
    if ('decodeError' in state) scopeState.decodeError = state.decodeError;
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    });

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        requestedByKind: null,
        requestedByUserId: null,
        requestedByPortalUserId: null,
      }),
    );
    expect(resolveLiveReportAuthorityMock).not.toHaveBeenCalled();
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  it.each([
    ['inactive creator', { ok: false, reason: 'user_inactive' }],
    ['removed membership', { ok: false, reason: 'membership_removed' }],
    ['removed report permission', { ok: false, reason: 'permission_removed' }],
    ['restricted-empty live scope', { ok: false, reason: 'empty_scope' }],
  ])('fails closed for %s before generation, baseline, storage, delivery, or success audit', async (_name, liveResult) => {
    selectMock.mockReturnValueOnce(selectChain([report]));
    scopeState.liveResult = liveResult;
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    });

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        reportId: REPORT_ID,
        status: 'failed',
        errorMessage: expect.stringMatching(/^scope_[a-z_]+$/),
        requestedByKind: 'user',
        requestedByUserId: report.executionScopeUserId,
        requestedByPortalUserId: null,
      }),
    );
    const failedValues = failedInsert.values.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(failedValues).not.toHaveProperty('result');
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(previousBaselineForMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(loadReportBrandingForOrgMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it.each([
    ['legacy_unscoped definition', { decodedScope: { version: 1, kind: 'legacy_unscoped', orgId: ORG_ID } }],
    ['malformed partial definition scope', { decodeError: new Error('partial scope') }],
    ['empty persisted/current intersection', { intersection: { version: 1, kind: 'restricted', orgId: ORG_ID, siteIds: [] } }],
  ])('fails closed for %s before generation or delivery', async (_name, state) => {
    selectMock.mockReturnValueOnce(selectChain([report]));
    if ('decodedScope' in state) scopeState.decodedScope = state.decodedScope;
    if ('decodeError' in state) scopeState.decodeError = state.decodeError;
    if ('intersection' in state) scopeState.intersection = state.intersection;
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    });

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(previousBaselineForMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('after a recipient change re-stamps the report, the run is judged against the new execution user', async () => {
    const EDITOR = '99999999-9999-4999-8999-999999999999';
    const restamped = { ...report, executionScopeUserId: EDITOR, executionScopeCapturedAt: new Date('2026-07-26T12:00:00.000Z') };
    selectMock.mockReturnValueOnce(selectChain([restamped]));
    scopeState.liveResult = { ok: false, reason: 'permission_removed' };
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(resolveLiveReportAuthorityMock).toHaveBeenCalledWith(EDITOR, ORG_ID, 'export');
    expect(resolveLiveReportAuthorityMock).not.toHaveBeenCalledWith(report.executionScopeUserId, ORG_ID, 'export');
    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', requestedByUserId: EDITOR }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('records a suspended tenant as a permanent scope_tenant_inactive failure, not a retry (#6699)', async () => {
    selectMock.mockReturnValueOnce(selectChain([report]));
    scopeState.liveResult = { ok: false, reason: 'tenant_inactive' };
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    // Resolves (no throw), so BullMQ never schedules a retry attempt.
    await expect(processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    })).resolves.toBeUndefined();

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'scope_tenant_inactive' }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('fails closed when live authority cannot be verified', async () => {
    selectMock.mockReturnValueOnce(selectChain([report]));
    resolveLiveReportAuthorityMock.mockRejectedValueOnce(new Error('database unavailable'));
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    });

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'scope_unverifiable' }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(previousBaselineForMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('uses the narrowed immutable intersection for the run, baseline, and generator', async () => {
    const restricted = {
      version: 1 as const,
      kind: 'restricted' as const,
      orgId: ORG_ID,
      siteIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    };
    scopeState.decodedScope = {
      ...restricted,
      siteIds: [
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      ],
    };
    scopeState.liveResult = {
      ok: true,
      authority: {
        ...scopeState.liveResult.authority,
        scope: restricted,
        fingerprint: 'a'.repeat(64),
      },
    };
    scopeState.intersection = restricted;
    selectMock.mockReturnValueOnce(selectChain([{ ...report, config: {} }]));
    const runInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(runInsert);
    updateMock.mockReturnValueOnce(updateChain()).mockReturnValueOnce(updateChain());
    generateReportMock.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await processRunScheduledReport({
      type: 'run-scheduled-report',
      reportId: REPORT_ID,
      occurrenceKey: 202607010900,
    });

    expect(runInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        executionScopeKind: 'restricted',
        executionScopeSiteIds: restricted.siteIds,
        executionScopeFingerprint: 'a'.repeat(64),
      }),
    );
    expect(previousBaselineForMock).toHaveBeenCalledWith(REPORT_ID, 'a'.repeat(64));
    expect(generateReportMock).toHaveBeenCalledWith(
      'device_inventory',
      { kind: 'organization', orgId: ORG_ID },
      {},
      expect.objectContaining({ scope: restricted, fingerprint: 'a'.repeat(64) }),
    );
  });

  it('includes a trend line in the email when a previous baseline exists', async () => {
    const postureReport = {
      ...report,
      type: 'security_compliance_posture',
      config: { emailRecipients: ['ops@example.com'] },
    };
    selectMock.mockReturnValueOnce(selectChain([postureReport]));
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(selectChain([])); // org/partner timezone lookup
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockResolvedValueOnce({
      rows: [{ hostname: 'PC-1' }],
      rowCount: 1,
      summary: { postureScore: 79 },
    });
    previousBaselineForMock.mockResolvedValueOnce({
      generatedAt: '2026-06-01T09:00:00Z',
      summary: { postureScore: 74 },
    });

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(previousBaselineForMock).toHaveBeenCalledWith(
      REPORT_ID,
      'f'.repeat(64),
    );
    // The stored snapshot carries the baseline forward so the download path
    // (and any future re-render) reflects the same trend as this email.
    expect(updates[1]!.set).toHaveBeenCalledWith(
      expect.objectContaining({
        result: expect.objectContaining({
          previous: { generatedAt: '2026-06-01T09:00:00Z', summary: { postureScore: 74 } },
        }),
      }),
    );
    const mail = sendEmailMock.mock.calls[0]![0] as { html: string; text: string };
    expect(mail.html).toContain('up from 74');
    expect(mail.text).toContain('up from 74');
  });

  it('attaches a real branded PDF for pdf-format reports (end-to-end Node render, not mocked)', async () => {
    selectMock.mockReturnValueOnce(
      selectChain([{ ...report, format: 'pdf', config: { emailRecipients: ['a@b.co'] } }]),
    );
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(
      selectChain([{ orgSettings: {}, partnerTimezone: 'UTC', partnerSettings: {} }]), // org/partner timezone lookup
    );
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain()).mockReturnValueOnce(updateChain());
    generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'PC-1' }], rowCount: 1 });

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(loadReportBrandingForOrgMock).toHaveBeenCalledWith(ORG_ID);
    const mail = sendEmailMock.mock.calls[0]![0] as {
      attachments: Array<{ filename: string; content: Buffer; contentType?: string }>;
    };
    expect(mail.attachments).toHaveLength(1);
    const attachment = mail.attachments[0]!;
    expect(attachment.filename).toMatch(/device_inventory-report-.*\.pdf$/);
    expect(attachment.contentType).toBe('application/pdf');
    expect(Buffer.isBuffer(attachment.content)).toBe(true);
    expect(attachment.content.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('falls back to a link-only email (run still completed) when the PDF render throws', async () => {
    pdfRender.shouldThrow = true;
    selectMock.mockReturnValueOnce(
      selectChain([{ ...report, format: 'pdf', config: { emailRecipients: ['a@b.co'] } }]),
    );
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(
      selectChain([{ orgSettings: {}, partnerTimezone: 'UTC', partnerSettings: {} }]), // org/partner timezone lookup
    );
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'PC-1' }], rowCount: 1 });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });
      // Prove the render actually failed (vs. silently succeeding): the catch
      // block logs the fallback before sending the link-only email.
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('PDF render failed; sending link-only email'),
        expect.any(Error),
      );
    } finally {
      consoleError.mockRestore();
    }

    // A render failure must not block delivery: the email still goes out,
    // link-only, and the run row is still marked completed.
    expect(updates[1]!.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const mail = sendEmailMock.mock.calls[0]![0] as { attachments: unknown[]; html: string; text: string };
    expect(mail.attachments).toHaveLength(0);
    expect(mail.html).toContain('Open Breeze to view and download the formatted report.');
    expect(mail.text).toContain('Open Breeze to view and download the formatted report.');
  });

  it('does not query branding when there are no valid recipients', async () => {
    selectMock.mockReturnValueOnce(
      selectChain([{ ...report, format: 'pdf', config: { emailRecipients: ['not-an-email'] } }]),
    );
    // No org/partner timezone select here either: with zero valid recipients
    // the recipients branch (where both the tz lookup and branding load now
    // live) never runs.
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain()).mockReturnValueOnce(updateChain());
    generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'pc-1' }], rowCount: 1 });

    await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

    expect(loadReportBrandingForOrgMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('still emails (unbranded) when the branding load throws', async () => {
    selectMock.mockReturnValueOnce(
      selectChain([{ ...report, format: 'csv', config: { emailRecipients: ['a@b.co'] } }]),
    );
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(
      selectChain([{ orgSettings: {}, partnerTimezone: 'UTC', partnerSettings: {} }]), // org/partner timezone lookup
    );
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain()).mockReturnValueOnce(updateChain());
    generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'PC-1' }], rowCount: 1 });
    loadReportBrandingForOrgMock.mockRejectedValueOnce(new Error('branding query failed'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('Branding load failed; sending unbranded'),
        expect.any(Error),
      );
    } finally {
      consoleError.mockRestore();
    }

    // A branding lookup failure must not drop the whole email — it still
    // goes out (unbranded), same as a PDF render failure degrading to link-only.
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const mail = sendEmailMock.mock.calls[0]![0] as { attachments: Array<{ filename: string }> };
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments[0]!.filename).toMatch(/device_inventory-report-.*\.csv/);
  });

  // #3198 W02 fix round (minor): a delivery failure keeps the stored run, but
  // it must reach error tracking, not only stderr.
  it('reports an email delivery failure to error tracking without failing the run', async () => {
    selectMock.mockReturnValueOnce(
      selectChain([{ ...report, format: 'csv', config: { emailRecipients: ['a@b.co'] } }]),
    );
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(
      selectChain([{ orgSettings: {}, partnerTimezone: 'UTC', partnerSettings: {} }]),
    );
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'PC-1' }], rowCount: 1 });
    const smtpDown = new Error('smtp down');
    sendEmailMock.mockRejectedValueOnce(smtpDown);
    captureExceptionMock.mockClear();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });
    } finally {
      consoleError.mockRestore();
    }
    expect(updates[1]!.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
    expect(captureExceptionMock).toHaveBeenCalledWith(smtpDown);
  });

  // #12249: a held send is a deliberate drop with one structured log line, not
  // an error-tracking event per hold.
  it('logs a held send as dropped and does not report it to error tracking', async () => {
    selectMock.mockReturnValueOnce(
      selectChain([{ ...report, format: 'csv', config: { emailRecipients: ['a@b.co'] } }]),
    );
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(
      selectChain([{ orgSettings: {}, partnerTimezone: 'UTC', partnerSettings: {} }]),
    );
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'PC-1' }], rowCount: 1 });
    sendEmailMock.mockRejectedValueOnce(Object.assign(new Error('held'), {
      name: 'EmailSendHeldError', reason: 'over_cap', partnerId: 'p1', purpose: 'report.delivery', retryAt: new Date(Date.now() + 3_600_000),
    }));
    captureExceptionMock.mockClear();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });
      expect(warn).toHaveBeenCalledWith('[email] held send dropped', expect.objectContaining({ site: 'reportScheduleWorker', reason: 'over_cap' }));
    } finally {
      warn.mockRestore();
    }
    expect(updates[1]!.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('warns when an attachment exceeds 5MB and sends link-only', async () => {
    const bigHostname = 'x'.repeat(6 * 1024 * 1024);
    selectMock.mockReturnValueOnce(
      selectChain([{ ...report, format: 'csv', config: { emailRecipients: ['a@b.co'] } }]),
    );
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(
      selectChain([{ orgSettings: {}, partnerTimezone: 'UTC', partnerSettings: {} }]), // org/partner timezone lookup
    );
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain()).mockReturnValueOnce(updateChain());
    generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: bigHostname }], rowCount: 1 });
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining('Attachment exceeds 5MB; sending link-only'),
        expect.objectContaining({ reportName: report.name, bytes: expect.any(Number) }),
      );
    } finally {
      consoleWarn.mockRestore();
    }

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const mail = sendEmailMock.mock.calls[0]![0] as { attachments: unknown[] };
    expect(mail.attachments).toHaveLength(0);
  });

  describe('delivery summary on the run (multi-org report series W01)', () => {
    /** stamp lastGeneratedAt, complete the run, then the delivery summary. */
    function queueRunUpdates() {
      const updates = [updateChain(), updateChain(), updateChain()];
      updateMock
        .mockReturnValueOnce(updates[0])
        .mockReturnValueOnce(updates[1])
        .mockReturnValueOnce(updates[2]);
      return updates;
    }

    function startRun(config: Record<string, unknown>, contacts: unknown[] = []) {
      selectMock.mockReturnValueOnce(selectChain([{ ...report, config }]));
      selectMock.mockReturnValueOnce(selectChain(contacts)); // scheduled contact recipients
      insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
      generateReportMock.mockResolvedValueOnce({ rows: [{ hostname: 'pc-1' }], rowCount: 1 });
    }

    const run = () =>
      processRunScheduledReport({
        type: 'run-scheduled-report',
        reportId: REPORT_ID,
        occurrenceKey: 202607010900,
      });

    it('records no_recipients, and sends nothing, when the schedule resolves nobody', async () => {
      startRun({ schedule: { time: '09:00' } });
      const updates = queueRunUpdates();

      await run();

      expect(sendEmailMock).not.toHaveBeenCalled();
      expect(updates[1]!.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
      expect(updates[2]!.set).toHaveBeenCalledWith({
        deliveryStatus: 'no_recipients',
        recipientCount: 0,
      });
    });

    it('records no_recipients (not partial) when every configured address was unusable', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      startRun({ schedule: { time: '09:00' } }, [{ contactId: 'contact-1', email: null }]);
      const updates = queueRunUpdates();

      try {
        await run();
      } finally {
        warn.mockRestore();
      }

      expect(sendEmailMock).not.toHaveBeenCalled();
      expect(updates[2]!.set).toHaveBeenCalledWith({
        deliveryStatus: 'no_recipients',
        recipientCount: 0,
      });
    });

    it('records sent and counts contacts and typed addresses alike (a non-series report has no CC)', async () => {
      startRun(
        { schedule: { time: '09:00' }, emailRecipients: ['typed@customer.test'] },
        [
          { contactId: 'contact-1', email: 'a@customer.test' },
          { contactId: 'contact-2', email: 'b@customer.test' },
        ],
      );
      const updates = queueRunUpdates();

      await run();

      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      expect((sendEmailMock.mock.calls[0]![0] as { to: string[] }).to).toEqual([
        'a@customer.test',
        'b@customer.test',
        'typed@customer.test',
      ]);
      expect(updates[2]!.set).toHaveBeenCalledWith({ deliveryStatus: 'sent', recipientCount: 3 });
    });

    it('records sent with recipient_count = N for a legacy report that emails only typed addresses', async () => {
      startRun({
        schedule: { time: '09:00' },
        emailRecipients: ['ops@acme.test', 'owner@acme.test', 'billing@acme.test'],
      });
      const updates = queueRunUpdates();

      await run();

      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      // Coordinator ruling (2026-09-28): typed addresses are the non-series
      // report's customers — never 0 just because no contact row exists.
      expect(updates[2]!.set).toHaveBeenCalledWith({ deliveryStatus: 'sent', recipientCount: 3 });
    });

    it('records partial when a configured address was dropped but the email left', async () => {
      startRun({ schedule: { time: '09:00' }, emailRecipients: ['ops@example.com', 'not-an-email'] });
      const updates = queueRunUpdates();

      await run();

      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      expect(updates[2]!.set).toHaveBeenCalledWith({ deliveryStatus: 'partial', recipientCount: 1 });
    });

    it('records failed when the transport throws, and still completes the run', async () => {
      startRun({ schedule: { time: '09:00' }, emailRecipients: ['ops@example.com'] });
      const updates = queueRunUpdates();
      sendEmailMock.mockRejectedValueOnce(new Error('smtp down'));
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        await run();
      } finally {
        consoleError.mockRestore();
      }

      expect(updates[1]!.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
      expect(updates[2]!.set).toHaveBeenCalledWith({ deliveryStatus: 'failed', recipientCount: 1 });
    });

    it('records failed when no email service is configured (nothing left the platform)', async () => {
      startRun({ schedule: { time: '09:00' }, emailRecipients: ['ops@example.com'] });
      const updates = queueRunUpdates();
      vi.mocked(getEmailService).mockReturnValueOnce(null as never);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        await run();
      } finally {
        warn.mockRestore();
      }

      expect(sendEmailMock).not.toHaveBeenCalled();
      expect(updates[2]!.set).toHaveBeenCalledWith({ deliveryStatus: 'failed', recipientCount: 1 });
    });

    it('keeps the run completed and does not throw when the summary write fails', async () => {
      startRun({ schedule: { time: '09:00' }, emailRecipients: ['ops@example.com'] });
      const updates = queueRunUpdates();
      const blip = new Error('db blip');
      updates[2]!.where = vi.fn(async () => {
        throw blip;
      });
      captureExceptionMock.mockClear();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        // A throw here would mark a DELIVERED run failed and let BullMQ retry
        // the occurrence — re-sending the email.
        await expect(run()).resolves.toBeUndefined();
      } finally {
        consoleError.mockRestore();
      }

      expect(sendEmailMock).toHaveBeenCalledTimes(1);
      expect(updateMock).toHaveBeenCalledTimes(3);
      expect(updates[1]!.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
      expect(captureExceptionMock).toHaveBeenCalledWith(blip);
    });
  });
});

// ─── Failure handling ────────────────────────────────────────────────────────

describe('scheduled report failure handling', () => {
  const report = {
    id: REPORT_ID,
    orgId: ORG_ID,
    name: 'Nightly inventory',
    type: 'device_inventory',
    format: 'csv',
    schedule: 'daily',
    config: { schedule: { time: '09:00' }, emailRecipients: ['ops@example.com'] },
    lastGeneratedAt: null,
    executionScopeVersion: 1,
    executionScopeKind: 'unrestricted',
    executionScopeSiteIds: null,
    executionScopeUserId: '44444444-4444-4444-8444-444444444444',
    executionScopeFingerprint: 'f'.repeat(64),
    executionScopeCapturedAt: new Date('2026-07-24T12:00:00.000Z'),
  };

  const arrangeFailingRun = () => {
    selectMock.mockReturnValueOnce(selectChain([report]));
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain()).mockReturnValueOnce(updateChain());
    generateReportMock.mockRejectedValueOnce(new Error('boom'));
  };

  it('tells recipients when the last attempt fails, without leaking the raw error', async () => {
    arrangeFailingRun();

    await expect(
      processRunScheduledReport(
        { type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 },
        { finalAttempt: true },
      ),
    ).rejects.toThrow('boom');

    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    const mail = sendEmailMock.mock.calls[0]![0] as { to: string[]; subject: string; html: string };
    expect(mail.to).toEqual(['ops@example.com']);
    expect(mail.subject).toContain('Nightly inventory');
    // The run row keeps the raw message for operators; the customer-facing
    // email must not carry it (it can hold Zod/PG internals).
    expect(mail.html).not.toContain('boom');
  });

  // #14914: a deterministic refusal. The reason is safe to show, and a retry
  // could only write the same failed row again.
  it('a report with too many rows fails once, with its reason in the run and in the email', async () => {
    const failed = updateChain();
    selectMock.mockReturnValueOnce(selectChain([{ ...report, type: 'software_inventory' }]));
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const stamp = updateChain();
    updateMock.mockReturnValueOnce(stamp).mockReturnValueOnce(failed);
    generateReportMock.mockRejectedValueOnce(new ReportTooManyRowsError(300_000));

    // First attempt of several, and it resolves: BullMQ does not retry it.
    await processRunScheduledReport(
      { type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 },
      { finalAttempt: false },
    );

    const reason = 'too many rows: narrow it with a device group';
    expect(failed.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', errorMessage: expect.stringContaining(reason) }));
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect((sendEmailMock.mock.calls[0]![0] as { html: string }).html).toContain(reason);
    // The occurrence is stamped, so the next one is due as usual; nothing pauses the schedule.
    expect(stamp.set).toHaveBeenCalledWith(expect.objectContaining({ lastGeneratedAt: expect.any(Date) }));
    expect(updateMock).toHaveBeenCalledTimes(2);
  });

  it('stays quiet on a non-final attempt so a retry can still succeed', async () => {
    arrangeFailingRun();

    await expect(
      processRunScheduledReport(
        { type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 },
        { finalAttempt: false },
      ),
    ).rejects.toThrow('boom');

    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('keeps running the rest of the due batch when one inline report throws', async () => {
    const second = { ...report, id: '44444444-4444-4444-4444-444444444444', name: 'Second' };
    // findDueReports: both reports due (never generated).
    selectMock.mockReturnValueOnce(
      selectChain([
        { id: report.id, schedule: 'daily', lastGeneratedAt: null, config: report.config, orgSettings: null, partnerTimezone: null, partnerSettings: null },
        { id: second.id, schedule: 'daily', lastGeneratedAt: null, config: second.config, orgSettings: null, partnerTimezone: null, partnerSettings: null },
      ]),
    );
    selectMock.mockReturnValueOnce(selectChain([{ count: 0 }]));
    // report 1: CAS claim wins, then load -> throws during generation
    updateMock.mockReturnValueOnce(claimUpdateChain([{ id: report.id }]));
    selectMock.mockReturnValueOnce(selectChain([report]));
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients after failure
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain());
    generateReportMock.mockRejectedValueOnce(new Error('boom'));
    // report 2: CAS claim wins, then load -> succeeds
    updateMock.mockReturnValueOnce(claimUpdateChain([{ id: second.id }]));
    selectMock.mockReturnValueOnce(selectChain([second]));
    selectMock.mockReturnValueOnce(selectChain([])); // scheduled contact recipients
    selectMock.mockReturnValueOnce(selectChain([])); // timezone lookup
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValueOnce(updateChain());
    generateReportMock.mockResolvedValueOnce({ rows: [], rowCount: 0 });

    await expect(processCheckSchedules()).resolves.toBeUndefined();

    // The throwing report must not starve its neighbour.
    expect(generateReportMock).toHaveBeenCalledTimes(2);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
  });
});

// ─── P2-3 (#4190): the report scheduler never touches a system-managed AI
//     narrative definition ────────────────────────────────────────────────────

/**
 * A narrative definition lives in `reports` with `schedule = 'weekly'`, so it
 * matches this worker's polling predicate on shape alone. It must not: its
 * occurrences are owned by the AGENT scheduler, it has no acting user to
 * reauthorize against, and its type has no generator at all.
 *
 * Two exclusions, and both are asserted here because they fail differently.
 * `findDueReports` keeps it out of the polling result AND out of the
 * "requires scope reauthorization" warning count — that warning is an operator
 * signal, and a narrative definition (execution_scope_user_id IS NULL by
 * construction) would inflate it forever with rows nobody can or should
 * reauthorize. `processRunScheduledReport` refuses it too, for a job already
 * on the queue when the exclusion shipped.
 */
describe('system-managed narrative definitions are outside this worker (P2-3)', () => {
  const report = {
    id: REPORT_ID,
    orgId: ORG_ID,
    name: 'Weekly AI operations narrative',
    type: 'device_inventory',
    format: 'csv',
    schedule: 'weekly',
    config: {},
    lastGeneratedAt: null,
    executionScopeVersion: 1,
    executionScopeKind: 'unrestricted',
    executionScopeSiteIds: null,
    executionScopeUserId: '44444444-4444-4444-8444-444444444444',
    executionScopeFingerprint: 'f'.repeat(64),
    executionScopeCapturedAt: new Date('2026-07-24T12:00:00.000Z'),
    executionScopePrincipalKind: 'user',
  };

  /** `selectChain` deliberately drops the condition; this variant keeps it. */
  function capturingSelectChain(rows: unknown[], sink: unknown[]) {
    const chain: Record<string, unknown> = {};
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.leftJoin = vi.fn(() => chain);
    chain.where = vi.fn((condition: unknown) => { sink.push(condition); return chain; });
    chain.limit = vi.fn(async () => rows);
    chain.then = (resolve: (v: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
    return chain;
  }

  function mentions(condition: unknown, needle: string): boolean {
    const seen = new Set<unknown>();
    const walk = (node: unknown): boolean => {
      if (node === needle) return true;
      if (node === null || typeof node !== 'object') return false;
      if (seen.has(node)) return false;
      seen.add(node);
      return Object.values(node as Record<string, unknown>).some(walk);
    };
    return walk(condition);
  }

  it('excludes the narrative type from BOTH the due query and the reauthorization warning count', async () => {
    const wheres: unknown[] = [];
    selectMock
      .mockReturnValueOnce(capturingSelectChain([], wheres))
      .mockReturnValueOnce(capturingSelectChain([{ count: 0 }], wheres));

    await findDueReports(new Date('2026-07-01T15:00:00Z'));

    expect(wheres).toHaveLength(2);
    for (const [index, condition] of wheres.entries()) {
      expect(mentions(condition, 'reports.type'), `query ${index} must name reports.type`).toBe(true);
      expect(mentions(condition, 'ai_org_narrative'), `query ${index} must exclude the narrative type`)
        .toBe(true);
      // Non-vacuity: the pre-existing one_time exclusion is still there, so
      // this is an ADDED predicate rather than a replaced one.
      expect(mentions(condition, 'one_time')).toBe(true);
    }
  });

  it('refuses a stale queued narrative job WITHOUT writing a failed run row', async () => {
    // A failed `report_runs` row here would be worse than the no-op: it renders
    // in the org's report history under the narrative definition, next to the
    // real weekly artifacts, saying the weekly narrative failed. It did not —
    // this worker simply is not its owner.
    selectMock.mockReturnValueOnce(selectChain([{ ...report, type: 'ai_org_narrative' }]));
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await processRunScheduledReport({
        type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900,
      });

      expect(insertMock).not.toHaveBeenCalled();
      expect(updateMock).not.toHaveBeenCalled();
      expect(generateReportMock).not.toHaveBeenCalled();
      expect(decodeSiteScopeMock).not.toHaveBeenCalled();
      expect(resolveLiveReportAuthorityMock).not.toHaveBeenCalled();
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining('agent scheduler'),
        expect.objectContaining({ reportId: REPORT_ID }),
      );
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it('CONTROL: an ordinary weekly definition still runs', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ ...report, schedule: 'weekly' }]));
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    updateMock.mockReturnValue(updateChain());
    generateReportMock.mockResolvedValue({ rows: [], rowCount: 0 });

    await processRunScheduledReport({
      type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900,
    });

    expect(generateReportMock).toHaveBeenCalled();
  });
});

// ─── #3198 W01: partner-owned definitions (spec §3.1a) ──────────────────────

describe('partner-owned scheduled definitions (#3198 W01/W02)', () => {
  const PARTNER_ID = '55555555-5555-4555-8555-555555555555';
  const OTHER_PARTNER_ID = '66666666-6666-4666-8666-666666666666';
  const USER_ID = '44444444-4444-4444-8444-444444444444';
  const partnerScope = { version: 1 as const, kind: 'partner_wide' as const, partnerId: PARTNER_ID };

  const partnerReport = {
    id: REPORT_ID,
    orgId: null,
    partnerId: PARTNER_ID,
    name: 'Monthly AR aging',
    type: 'ar_aging',
    format: 'pdf',
    schedule: 'monthly',
    config: { schedule: { time: '09:00', date: '1' }, emailRecipients: ['books@msp.example'] },
    lastGeneratedAt: null,
    executionScopeVersion: 1,
    executionScopeKind: 'partner_wide',
    executionScopeSiteIds: null,
    executionScopeUserId: USER_ID,
    executionScopeFingerprint: 'f'.repeat(64),
    executionScopeCapturedAt: new Date('2026-07-24T12:00:00.000Z'),
    executionScopePrincipalKind: 'user',
  };

  const liveFor = (partnerId: string) => ({
    ok: true,
    authority: {
      principalKind: 'user',
      scope: { version: 1, kind: 'partner_wide', partnerId },
      principalUserId: USER_ID,
      capturedAt: new Date('2026-07-25T12:00:00.000Z'),
      fingerprint: 'f'.repeat(64),
    },
  });

  beforeEach(() => {
    scopeState.decodedScope = partnerScope;
    scopeState.partnerLiveResult = liveFor(PARTNER_ID);
    // The REAL intersection: partner_wide meets only itself, same partner.
    intersectSiteScopesMock.mockImplementation((a, b) => realSiteScope.intersectSiteScopes!(a, b));
    resolveLivePartnerReportAuthorityMock.mockClear();
  });

  afterEach(() => {
    intersectSiteScopesMock.mockImplementation(() => scopeState.intersection);
  });

  const run = () =>
    processRunScheduledReport({ type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 });

  it('reauthorizes a partner-owned definition through resolveLivePartnerReportAuthority and stamps a partner_wide run', async () => {
    selectMock.mockReturnValueOnce(selectChain([partnerReport]));
    const runInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(runInsert);
    updateMock.mockReturnValueOnce(updateChain()).mockReturnValueOnce(updateChain());
    generateReportMock.mockResolvedValueOnce({ rows: [] });

    await run();

    expect(decodeSiteScopeMock).toHaveBeenCalledWith(partnerReport, { partnerId: PARTNER_ID });
    expect(resolveLivePartnerReportAuthorityMock).toHaveBeenCalledWith(USER_ID, PARTNER_ID, 'export');
    expect(resolveLiveReportAuthorityMock).not.toHaveBeenCalled();
    expect(reportExecutionPreflightMock).toHaveBeenCalledWith(
      { partnerId: PARTNER_ID },
      partnerReport.config,
      expect.objectContaining({ principalKind: 'user', scope: partnerScope, principalUserId: USER_ID }),
      'ar_aging',
    );
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(runInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: null,
        partnerId: PARTNER_ID,
        status: 'running',
        executionScopeKind: 'partner_wide',
        executionScopeSiteIds: null,
        executionScopeUserId: USER_ID,
        requestedByKind: 'user',
        requestedByUserId: USER_ID,
        requestedByPortalUserId: null,
      }),
    );
  });

  it('generates a partner-owned definition under a partner scope and completes the run (#3198 W02)', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, config: { schedule: { time: '09:00', date: '1' } } }]));
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockResolvedValueOnce({ rows: [], summary: { kind: 'ar_aging' } });

    await expect(run()).resolves.toBeUndefined();

    expect(resolveLiveReportTypePermissionsMock).toHaveBeenCalledWith(
      USER_ID, { partnerId: PARTNER_ID }, [{ resource: 'invoices', action: 'read' }], { partnerAxisOnly: true },
    );
    expect(reportScopeFromAuthorityMock).toHaveBeenCalledWith(
      { partnerId: PARTNER_ID },
      expect.objectContaining({ scope: partnerScope }),
    );
    expect(generateReportMock).toHaveBeenCalledWith(
      'ar_aging',
      { kind: 'partner', partnerId: PARTNER_ID, orgIds: ['77777777-7777-4777-8777-777777777777'] },
      expect.any(Object),
      expect.objectContaining({ principalKind: 'user', scope: partnerScope, principalUserId: USER_ID }),
    );
    expect(updates[1]!.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' }));
  });

  it('still records the stable unsupported_report_scope code when a partner-owned type cannot run at partner scope', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, type: 'device_inventory' }]));
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockRejectedValueOnce(new UnsupportedReportScopeErrorMock('device_inventory', 'partner'));

    // Deterministic refusal: resolves (no BullMQ retry, no second failed row)
    // even on the final attempt, and never tells recipients a report "failed"
    // that cannot be produced at all.
    await expect(
      processRunScheduledReport(
        { type: 'run-scheduled-report', reportId: REPORT_ID, occurrenceKey: 202607010900 },
        { finalAttempt: true },
      ),
    ).resolves.toBeUndefined();

    expect(updates[0]!.set).toHaveBeenCalledWith(expect.objectContaining({ lastGeneratedAt: expect.any(Date) }));
    expect(updates[1]!.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'unsupported_report_scope' }),
    );
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('denies scope_permission_missing when the execution user lost invoices:read (ruling P8)', async () => {
    selectMock.mockReturnValueOnce(selectChain([partnerReport]));
    resolveLiveReportTypePermissionsMock.mockResolvedValueOnce(false);
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await expect(run()).resolves.toBeUndefined();

    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'scope_permission_missing',
        requestedByKind: 'user',
        requestedByUserId: USER_ID,
      }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('denies scope_permission_missing without Sentry for a real "not granted" answer', async () => {
    selectMock.mockReturnValueOnce(selectChain([partnerReport]));
    resolveLiveReportTypePermissionsMock.mockResolvedValueOnce(false);
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    captureExceptionMock.mockClear();

    await run();

    expect(captureExceptionMock).not.toHaveBeenCalled();
  });

  it('denies scope_unverifiable (not scope_permission_missing) and reports to Sentry when the permission re-check cannot run', async () => {
    selectMock.mockReturnValueOnce(selectChain([partnerReport]));
    const dbDown = new Error('connection reset');
    resolveLiveReportTypePermissionsMock.mockRejectedValueOnce(dbDown);
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);
    captureExceptionMock.mockClear();

    await expect(run()).resolves.toBeUndefined();

    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'scope_unverifiable' }),
    );
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).toHaveBeenCalledWith(dbDown);
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it('denies scope_unverifiable (does not throw out of the job) for a stored report type the registry does not know', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, type: 'not_a_real_type' }]));
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);
    captureExceptionMock.mockClear();

    await expect(run()).resolves.toBeUndefined();

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'scope_unverifiable' }),
    );
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(resolveLiveReportTypePermissionsMock).not.toHaveBeenCalled();
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  it('denies scope_config_outside_authority (not a failed run) when the preflight refuses the config', async () => {
    selectMock.mockReturnValueOnce(selectChain([partnerReport]));
    reportExecutionPreflightMock.mockImplementationOnce(() => {
      throw new Error('partner-scope report config is not valid for report type ar_aging');
    });
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await run();
      // Fix round (minor): the refusal reason is logged with its key context,
      // not swallowed by a bare catch.
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining('preflight refused'),
        expect.objectContaining({
          reportId: partnerReport.id,
          reportType: partnerReport.type,
          reason: 'partner-scope report config is not valid for report type ar_aging',
        }),
      );
    } finally {
      consoleWarn.mockRestore();
    }

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'scope_config_outside_authority' }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  it('maps an org-owned UnsupportedReportScopeError from generateReport to the same stable reason', async () => {
    scopeState.decodedScope = { version: 1, kind: 'unrestricted', orgId: ORG_ID };
    intersectSiteScopesMock.mockImplementation(() => scopeState.intersection);
    selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, orgId: ORG_ID, partnerId: null, executionScopeKind: 'unrestricted' }]));
    insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));
    const updates = [updateChain(), updateChain()];
    updateMock.mockReturnValueOnce(updates[0]).mockReturnValueOnce(updates[1]);
    generateReportMock.mockRejectedValueOnce(new UnsupportedReportScopeErrorMock('ar_aging', 'organization'));

    await expect(run()).resolves.toBeUndefined();

    expect(generateReportMock).toHaveBeenCalledWith('ar_aging', { kind: 'organization', orgId: ORG_ID }, expect.any(Object), expect.any(Object));
    // An org owner of an msp_staff type re-checks on the partner axis only (ruling F1).
    expect(resolveLiveReportTypePermissionsMock).toHaveBeenCalledWith(
      USER_ID, { orgId: ORG_ID }, [{ resource: 'invoices', action: 'read' }], { partnerAxisOnly: true },
    );
    expect(updates[1]!.set).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'unsupported_report_scope' }),
    );
  });

  it('denies scope_no_intersection when the live partner authority is for a different partner', async () => {
    selectMock.mockReturnValueOnce(selectChain([partnerReport]));
    scopeState.partnerLiveResult = liveFor(OTHER_PARTNER_ID);
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await run();

    expect(resolveLivePartnerReportAuthorityMock).toHaveBeenCalledWith(USER_ID, PARTNER_ID, 'export');
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        errorMessage: 'scope_no_intersection',
        requestedByKind: 'user',
        requestedByUserId: USER_ID,
      }),
    );
    expect(reportExecutionPreflightMock).not.toHaveBeenCalled();
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('surfaces a partner resolver refusal reason (partner_access_not_all) as the deny reason', async () => {
    selectMock.mockReturnValueOnce(selectChain([partnerReport]));
    scopeState.partnerLiveResult = { ok: false, reason: 'partner_access_not_all' };
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await run();

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'scope_partner_access_not_all' }),
    );
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  // #3198 W02 (addendum B3): a partner-owned deny row carries the owner's
  // partner_wide envelope, so the run list / by-id read (which only admit
  // complete partner_wide rows for a partner owner) can show the refusal.
  describe('partner-owner deny rows carry a partner_wide envelope (B3)', () => {
    const partnerWideEnvelope = {
      executionScopeVersion: 1,
      executionScopeKind: 'partner_wide',
      executionScopeSiteIds: null,
      executionScopeUserId: USER_ID,
      executionScopeFingerprint: 'f'.repeat(64),
      executionScopeCapturedAt: expect.any(Date),
      executionScopePrincipalKind: 'user',
    };

    it.each([
      ['scope_partner_access_not_all', () => { scopeState.partnerLiveResult = { ok: false, reason: 'partner_access_not_all' }; }],
      ['scope_permission_missing', () => { resolveLiveReportTypePermissionsMock.mockResolvedValueOnce(false); }],
      ['scope_no_intersection', () => { scopeState.partnerLiveResult = liveFor(OTHER_PARTNER_ID); }],
      ['scope_config_outside_authority', () => {
        reportExecutionPreflightMock.mockImplementationOnce(() => { throw new Error('config outside authority'); });
      }],
    ])('stamps the envelope on a %s deny', async (reason, arrange) => {
      selectMock.mockReturnValueOnce(selectChain([partnerReport]));
      arrange();
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);
      vi.mocked(persistedSiteScopeValues).mockClear();

      await run();

      expect(failedInsert.values).toHaveBeenCalledWith({
        reportId: REPORT_ID,
        orgId: null,
        partnerId: PARTNER_ID,
        status: 'failed',
        completedAt: expect.any(Date),
        errorMessage: reason,
        requestedByKind: 'user',
        requestedByUserId: USER_ID,
        requestedByPortalUserId: null,
        ...partnerWideEnvelope,
      });
      // Built from the OWNER's partner and the definition's execution user —
      // never from the live result (which may name another partner).
      expect(persistedSiteScopeValues).toHaveBeenCalledWith({
        principalKind: 'user',
        scope: partnerScope,
        principalUserId: USER_ID,
        capturedAt: expect.any(Date),
        fingerprint: 'f'.repeat(64),
      });
      expect(generateReportMock).not.toHaveBeenCalled();
    });

    it('stamps nothing when the owner is not known yet (corrupt owner axes)', async () => {
      selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, orgId: ORG_ID }]));
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await run();

      const values = vi.mocked(failedInsert.values).mock.calls[0]![0] as Record<string, unknown>;
      expect(values).toMatchObject({ status: 'failed', errorMessage: 'scope_unverifiable' });
      expect(values).not.toHaveProperty('executionScopeKind');
    });

    it('stamps nothing when the definition has no execution user (the CHECK arm needs one)', async () => {
      selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, executionScopeUserId: null }]));
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await run();

      const values = vi.mocked(failedInsert.values).mock.calls[0]![0] as Record<string, unknown>;
      expect(values).toMatchObject({ status: 'failed', errorMessage: 'scope_unverifiable', requestedByKind: null });
      expect(values).not.toHaveProperty('executionScopeKind');
    });

    it('leaves an ORG-owned deny row without an envelope (org lists admit the all-NULL legacy shape)', async () => {
      scopeState.decodedScope = { version: 1, kind: 'unrestricted', orgId: ORG_ID };
      selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, orgId: ORG_ID, partnerId: null, executionScopeKind: 'unrestricted' }]));
      resolveLiveReportTypePermissionsMock.mockResolvedValueOnce(false);
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await run();

      const values = vi.mocked(failedInsert.values).mock.calls[0]![0] as Record<string, unknown>;
      expect(values).toMatchObject({ status: 'failed', errorMessage: 'scope_permission_missing' });
      expect(values).not.toHaveProperty('executionScopeKind');
    });
  });

  it('refuses a row with no (or two) owner axes as scope_unverifiable before any authority read', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, orgId: ORG_ID }]));
    const failedInsert = insertChain([{ id: RUN_ID }]);
    insertMock.mockReturnValueOnce(failedInsert);

    await run();

    expect(failedInsert.values).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorMessage: 'scope_unverifiable' }),
    );
    expect(decodeSiteScopeMock).not.toHaveBeenCalled();
    expect(resolveLivePartnerReportAuthorityMock).not.toHaveBeenCalled();
    expect(resolveLiveReportAuthorityMock).not.toHaveBeenCalled();
  });

  // #3198 W02 (B4): each fail-closed catch still denies with the same reason,
  // but reports the underlying error instead of swallowing it.
  describe('scope_unverifiable catches log + capture (B4)', () => {
    let errorSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      captureExceptionMock.mockClear();
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => errorSpy.mockRestore());

    function expectReported(stage: string, err?: unknown) {
      expect(errorSpy).toHaveBeenCalledWith(
        '[ReportScheduleWorker] Execution scope could not be verified',
        expect.objectContaining({ reportId: REPORT_ID, stage, err: err ?? expect.anything() }),
      );
      expect(captureExceptionMock).toHaveBeenCalledTimes(1);
      if (err) expect(captureExceptionMock).toHaveBeenCalledWith(err);
    }

    it('corrupt owner axes', async () => {
      selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, orgId: ORG_ID }]));
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await run();

      expect(failedInsert.values).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', errorMessage: 'scope_unverifiable' }),
      );
      expectReported('owner');
    });

    it('persisted scope decode failure', async () => {
      const err = new Error('partial scope');
      scopeState.decodeError = err;
      selectMock.mockReturnValueOnce(selectChain([partnerReport]));
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await run();

      expect(failedInsert.values).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', errorMessage: 'scope_unverifiable' }),
      );
      expectReported('decode', err);
    });

    it('live authority resolver throw', async () => {
      const err = new Error('database unavailable');
      resolveLivePartnerReportAuthorityMock.mockRejectedValueOnce(err);
      selectMock.mockReturnValueOnce(selectChain([partnerReport]));
      const failedInsert = insertChain([{ id: RUN_ID }]);
      insertMock.mockReturnValueOnce(failedInsert);

      await run();

      expect(failedInsert.values).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'failed', errorMessage: 'scope_unverifiable' }),
      );
      expectReported('live_authority', err);
      expect(generateReportMock).not.toHaveBeenCalled();
    });

    it('a missing execution user is an ordinary denial, not reported', async () => {
      selectMock.mockReturnValueOnce(selectChain([{ ...partnerReport, executionScopeUserId: null }]));
      insertMock.mockReturnValueOnce(insertChain([{ id: RUN_ID }]));

      await run();

      expect(errorSpy).not.toHaveBeenCalled();
      expect(captureExceptionMock).not.toHaveBeenCalled();
    });
  });

  it('delivers a partner-owned report on the owner partner lane: partner timezone + partner branding, no org reads', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ partnerTimezone: 'Europe/Berlin', partnerSettings: {} }]));

    const ctx = await resolveScheduledDeliveryContext({ partnerId: PARTNER_ID });

    expect(ctx).toEqual({
      timeZone: 'Europe/Berlin',
      branding: { name: 'Partner MSP', logoDataUrl: null, logoAspect: null },
      partnerId: PARTNER_ID,
    });
    expect(loadReportBrandingForPartnerMock).toHaveBeenCalledWith(PARTNER_ID);
    expect(loadReportBrandingForOrgMock).not.toHaveBeenCalled();
    expect(selectMock).toHaveBeenCalledTimes(1); // the partner tz row only
  });

  it('keeps the org lane for an org owner (org timezone chain, org branding, org partner id)', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([{ orgSettings: { timezone: 'America/Chicago' }, partnerTimezone: 'UTC', partnerSettings: {} }]))
      .mockReturnValueOnce(selectChain([{ partnerId: PARTNER_ID }]));

    const ctx = await resolveScheduledDeliveryContext({ orgId: ORG_ID });

    expect(ctx).toEqual({
      timeZone: 'America/Chicago',
      branding: { name: 'Olive MSP', logoDataUrl: null, logoAspect: null },
      partnerId: PARTNER_ID,
    });
    expect(loadReportBrandingForOrgMock).toHaveBeenCalledWith(ORG_ID);
    expect(loadReportBrandingForPartnerMock).not.toHaveBeenCalled();
  });

  it('resolves only config.emailRecipients for a partner owner (no contact-recipient query)', async () => {
    const recipients = await resolveScheduledReportRecipients({
      reportId: REPORT_ID,
      orgId: null,
      config: { emailRecipients: ['books@msp.example', 'not-an-email'] },
    });

    expect(recipients).toEqual(['books@msp.example']);
    expect(selectMock).not.toHaveBeenCalled();
  });
});
