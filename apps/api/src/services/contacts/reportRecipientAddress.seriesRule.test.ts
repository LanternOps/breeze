import { beforeEach, describe, expect, it, vi } from 'vitest';

// A query-recording harness for reportRecipientAddress.ts (row-lock modes,
// stored role assignments, per-report execution rows). The fixture-queue
// harness for the same module is reportRecipientAddress.test.ts.

const h = vi.hoisted(() => ({
  passesRule: true,
  live: null as unknown,
  /** Rules of the series the fake system read returns. */
  seriesRules: [] as Array<{ id: string; recipientRule: unknown }>,
  /** Whether a stored rule names the contact as it is stored now (the SQL match). */
  ruleNamesContact: false,
  /** The ambient DB access context. */
  ambient: undefined as { scope: string } | undefined,
  outsideCalls: 0,
}));

vi.mock('../../db', () => ({
  db: {
    select: () => ({
      from: () => ({ where: async () => h.seriesRules }),
    }),
  },
  runOutsideDbContext: (fn: () => unknown) => { h.outsideCalls += 1; return fn(); },
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
  getCurrentDbAccessContext: () => h.ambient,
}));
vi.mock('../reportSeries/recipients', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../reportSeries/recipients')>();
  return {
    ...actual,
    seriesRuleNamesContact: vi.fn(async () => h.ruleNamesContact),
  };
});
vi.mock('../../routes/reports/recipientGate', () => ({
  callerMaySetEmailRecipients: () => h.passesRule,
}));
vi.mock('../../routes/reports/helpers', () => ({
  reportOwnerOfRow: (row: { orgId?: string | null; partnerId?: string | null }) =>
    row.orgId ? { orgId: row.orgId } : row.partnerId ? { partnerId: row.partnerId } : null,
  decodeOwnerKey: (owner: { orgId?: string; partnerId?: string }) => owner.partnerId !== undefined ? owner : owner.orgId,
  reportOwnerCondition: (owner: { orgId?: string }) => ({ owner }),
  resolveReportOwnerAuthority: vi.fn(async () => h.live),
}));

import { contactRoles } from '../../db/schema/contactRoles';
import { contacts } from '../../db/schema/contacts';
import { reports, reportScheduleRecipients, reportSeries } from '../../db/schema/reports';
import { siteScopeFingerprint, type SiteScopeV1 } from '../siteScope';
import {
  ContactReceivesScheduledReportsError,
  guardContactAddressChange,
  guardContactSeriesRecipientGrowth,
} from './reportRecipientAddress';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CONTACT_ID = '22222222-2222-4222-8222-222222222222';
const CREATOR = '33333333-3333-4333-8333-333333333333';
const EDITOR = '44444444-4444-4444-8444-444444444444';
const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REPORT_1 = 'r0000000-0000-4000-8000-000000000001';
const REPORT_2 = 'r0000000-0000-4000-8000-000000000002';
const SERIES_ID = 's0000000-0000-4000-8000-000000000001';

const restrictedTo = (siteIds: string[]): SiteScopeV1 => ({ version: 1, kind: 'restricted', orgId: ORG_ID, siteIds });
const unrestricted: SiteScopeV1 = { version: 1, kind: 'unrestricted', orgId: ORG_ID };

/** The stored execution columns of a report, as the lock read returns them. */
function executionRow(scope: SiteScopeV1, overrides: Record<string, unknown> = {}) {
  return {
    seriesId: null,
    executionScopeVersion: 1,
    executionScopeKind: scope.kind,
    executionScopeSiteIds: scope.kind === 'restricted' ? scope.siteIds : null,
    executionScopeUserId: CREATOR,
    executionScopeFingerprint: siteScopeFingerprint(scope),
    executionScopeCapturedAt: new Date('2026-07-25T12:00:00.000Z'),
    executionScopePrincipalKind: 'user',
    ...overrides,
  };
}

type Query = { table: unknown; join: boolean; forMode?: string; fields: string[] };

/**
 * A query-recording executor. Every select chain resolves, when awaited, to
 * whatever `resolve` answers for the recorded query (table, join, lock mode,
 * selected fields), so a test states the database by query kind.
 */
function makeExec(resolve: (query: Query) => unknown[]) {
  const queries: Query[] = [];
  const updates: Array<{ table: unknown; set: Record<string, unknown> }> = [];
  const exec = {
    select: vi.fn((fields?: Record<string, unknown>) => {
      const query: Query = { table: undefined, join: false, fields: Object.keys(fields ?? {}) };
      queries.push(query);
      const chain: Record<string, unknown> = {
        from: (table: unknown) => { query.table = table; return chain; },
        innerJoin: () => { query.join = true; return chain; },
        where: () => chain,
        limit: () => chain,
        orderBy: () => chain,
        for: (mode: string) => { query.forMode = mode; return chain; },
        then: (onFulfilled: (rows: unknown[]) => unknown, onRejected: (err: unknown) => unknown) =>
          Promise.resolve().then(() => resolve(query)).then(onFulfilled, onRejected),
      };
      return chain;
    }),
    update: vi.fn((table: unknown) => ({
      set: (set: Record<string, unknown>) => ({
        where: async () => { updates.push({ table, set }); },
      }),
    })),
  };
  return { exec: exec as any, queries, updates };
}

const authority = {
  auth: { user: { id: EDITOR }, token: { mfa: true } } as any,
  permissions: { permissions: [{ resource: '*', action: '*' }] } as any,
};

function liveScope(scope: SiteScopeV1) {
  h.live = {
    ok: true,
    authority: { principalKind: 'user', principalUserId: EDITOR, scope, capturedAt: new Date(), fingerprint: 'x' },
  };
}

beforeEach(() => {
  h.ambient = undefined;
  h.outsideCalls = 0;
  h.passesRule = true;
  h.seriesRules = [];
  h.ruleNamesContact = false;
  liveScope(unrestricted);
});

describe('guardContactAddressChange: the address read', () => {
  it('reads the stored address under a row lock, so an unchanged address cannot be written over a concurrent change', async () => {
    const { exec, queries } = makeExec((query) => {
      if (query.table === contacts) return [{ email: 'same@example.test', id: CONTACT_ID }];
      return [];
    });

    await guardContactAddressChange(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, nextEmail: 'Same@Example.test', authority,
    });

    const contactReads = queries.filter((query) => query.table === contacts);
    expect(contactReads.length).toBeGreaterThan(0);
    // The read that decides "the address does not change" holds the row, so
    // a concurrent writer of the address queues behind this one. NO KEY
    // UPDATE: it does not block a recipient writer's foreign-key lock, so the
    // report-then-contact lock order below still holds.
    expect(contactReads[0]!.forMode).toBe('no key update');
  });
});

/**
 * A database where the contact receives `receiving` reports through explicit
 * 'add' rows (and `children` through series rules), and where each report's
 * locked execution row is answered in the order the reports are read.
 */
function receivingDb(input: {
  receiving?: Array<{ id: string; seriesId: string | null }>;
  children?: Array<{ id: string; seriesId: string | null }>;
  executionRows: Record<string, ReturnType<typeof executionRow>>;
  email?: string;
  /** The contact's stored responsibility assignments (`contact_roles`). */
  contactRoleRows?: Array<{ role: string; siteId: string | null; deviceGroupId: string | null }>;
}) {
  const readOrder: string[] = [];
  const pending = [...(input.receiving ?? []), ...(input.children ?? [])];
  const made = makeExec((query) => {
    if (query.table === contacts) return [{ email: input.email ?? 'old@example.test', id: CONTACT_ID }];
    if (query.table === reportScheduleRecipients) return query.join ? (input.receiving ?? []) : [];
    if (query.table === reports && query.fields.includes('executionScopeKind')) {
      // The per-report locked read: answered for the next report in turn.
      const next = pending[readOrder.length % pending.length]!;
      readOrder.push(next.id);
      return [input.executionRows[next.id]];
    }
    if (query.table === reports && query.forMode === undefined) return input.children ?? [];
    if (query.table === contactRoles) return input.contactRoleRows ?? [];
    return [];
  });
  return { ...made, readOrder };
}

describe('guardContactAddressChange: a refusal changes nothing', () => {
  it('re-stamps no report when a later report the contact receives is beyond the caller', async () => {
    liveScope(restrictedTo([SITE_A]));
    const { exec, updates } = receivingDb({
      receiving: [{ id: REPORT_1, seriesId: null }, { id: REPORT_2, seriesId: null }],
      executionRows: {
        // Within the caller's sites: would be re-stamped to the caller.
        [REPORT_1]: executionRow(restrictedTo([SITE_A])),
        // Reaches a site the caller does not have: refused.
        [REPORT_2]: executionRow(restrictedTo([SITE_A, SITE_B])),
      },
    });

    await expect(guardContactAddressChange(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, nextEmail: 'new@example.test', authority,
    })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('beyond your own access') });

    // The refused request is answered inside the request transaction, which
    // commits: no report may have been re-stamped before the refusal.
    expect(updates).toEqual([]);
  });

  it('re-stamps every report the contact receives once all of them are covered', async () => {
    liveScope(restrictedTo([SITE_A, SITE_B]));
    const { exec, updates } = receivingDb({
      receiving: [{ id: REPORT_1, seriesId: null }, { id: REPORT_2, seriesId: null }],
      executionRows: {
        [REPORT_1]: executionRow(restrictedTo([SITE_A])),
        [REPORT_2]: executionRow(restrictedTo([SITE_A, SITE_B])),
      },
    });

    await guardContactAddressChange(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, nextEmail: 'new@example.test', authority,
    });

    expect(updates).toHaveLength(2);
    for (const update of updates) {
      expect(update.table).toBe(reports);
      expect(update.set).toMatchObject({ executionScopeUserId: EDITOR });
    }
  });
});

describe('guardContactAddressChange: series children', () => {
  const orgWideChild = () => executionRow(unrestricted, { seriesId: SERIES_ID, executionScopeUserId: CREATOR });

  it('refuses a caller whose sites do not cover a series child the contact receives by rule', async () => {
    liveScope(restrictedTo([SITE_A]));
    h.seriesRules = [{ id: SERIES_ID, recipientRule: { primaryContact: true, roles: [] } }];
    h.ruleNamesContact = true;
    const { exec, updates } = receivingDb({
      children: [{ id: REPORT_1, seriesId: SERIES_ID }],
      executionRows: { [REPORT_1]: orgWideChild() },
    });

    await expect(guardContactAddressChange(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, nextEmail: 'new@example.test', authority,
    })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('beyond your own access') });
    expect(updates).toEqual([]);
  });

  it('refuses a caller whose sites do not cover a series child the contact receives by an explicit add', async () => {
    liveScope(restrictedTo([SITE_A]));
    const { exec } = receivingDb({
      receiving: [{ id: REPORT_1, seriesId: SERIES_ID }],
      executionRows: { [REPORT_1]: orgWideChild() },
    });

    await expect(guardContactAddressChange(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, nextEmail: 'new@example.test', authority,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
  });

  it('lets a caller who covers the series child through, and leaves its series owner as its execution user', async () => {
    liveScope(unrestricted);
    h.seriesRules = [{ id: SERIES_ID, recipientRule: { primaryContact: true, roles: [] } }];
    h.ruleNamesContact = true;
    const { exec, updates } = receivingDb({
      children: [{ id: REPORT_1, seriesId: SERIES_ID }],
      executionRows: { [REPORT_1]: orgWideChild() },
    });

    await guardContactAddressChange(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, nextEmail: 'new@example.test', authority,
    });
    expect(updates).toEqual([]);
  });
});

describe('guardContactSeriesRecipientGrowth', () => {
  /**
   * An org with one series child whose rule is `rule`. The contact is not
   * named by it as stored (`h.ruleNamesContact` false) unless a test says so.
   */
  function seriesOrg(
    rule: { primaryContact: boolean; roles: string[] },
    childScope: SiteScopeV1 = unrestricted,
    contactRoleRows: Array<{ role: string; siteId: string | null; deviceGroupId: string | null }> = [],
  ) {
    h.seriesRules = [{ id: SERIES_ID, recipientRule: rule }];
    return receivingDb({
      children: [{ id: REPORT_1, seriesId: SERIES_ID }],
      executionRows: { [REPORT_1]: executionRow(childScope, { seriesId: SERIES_ID }) },
      contactRoleRows,
    });
  }
  const becomesOrgPrimary = { email: 'person@example.test', isPrimary: true, siteId: null, roles: null };

  it('refuses a caller without the recipient rule who makes the contact the org primary a series rule names', async () => {
    h.passesRule = false;
    const { exec } = seriesOrg({ primaryContact: true, roles: [] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: becomesOrgPrimary, authority,
    })).rejects.toMatchObject({ status: 403, code: 'contact_receives_scheduled_reports' });
  });

  it('refuses a writer with no person behind it', async () => {
    const { exec } = seriesOrg({ primaryContact: true, roles: [] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: becomesOrgPrimary,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
  });

  it('refuses a caller without the recipient rule who gives an org-level contact a role a series rule names', async () => {
    h.passesRule = false;
    const { exec } = seriesOrg({ primaryContact: false, roles: ['billing'] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID,
      contactId: CONTACT_ID,
      planned: { email: 'person@example.test', isPrimary: false, siteId: null, roles: ['technical', 'billing'], previousSiteId: null },
      authority,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
  });

  it('refuses a new org primary contact created by a caller without the recipient rule', async () => {
    h.passesRule = false;
    const { exec } = seriesOrg({ primaryContact: true, roles: [] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: null, planned: becomesOrgPrimary, authority,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
  });

  it('refuses a caller with the rule whose sites do not cover the series child', async () => {
    liveScope(restrictedTo([SITE_A]));
    const { exec } = seriesOrg({ primaryContact: true, roles: [] }, unrestricted);

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: becomesOrgPrimary, authority,
    })).rejects.toMatchObject({ status: 403, message: expect.stringContaining('beyond your own access') });
  });

  it('lets a caller with the rule who covers the series child through, and re-stamps nothing', async () => {
    liveScope(unrestricted);
    const { exec, updates } = seriesOrg({ primaryContact: true, roles: [] });

    await guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: becomesOrgPrimary, authority,
    });
    expect(updates).toEqual([]);
  });

  it('does not ask when the contact is already named by the rule', async () => {
    h.passesRule = false;
    h.ruleNamesContact = true;
    const { exec } = seriesOrg({ primaryContact: true, roles: [] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: becomesOrgPrimary, authority,
    })).resolves.toBeUndefined();
  });

  it('does not ask when the rule would not name the contact as written', async () => {
    h.passesRule = false;
    const { exec } = seriesOrg({ primaryContact: false, roles: ['billing'] });

    // A site primary, and an org-level contact with an unrelated role.
    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID,
      planned: { email: 'person@example.test', isPrimary: true, siteId: SITE_A, roles: [], previousSiteId: null },
      authority,
    })).resolves.toBeUndefined();
    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID,
      planned: { email: 'person@example.test', isPrimary: true, siteId: null, roles: ['technical'], previousSiteId: null },
      authority,
    })).resolves.toBeUndefined();
  });

  it('does not ask for a contact with no address, which a report cannot reach', async () => {
    h.passesRule = false;
    const { exec } = seriesOrg({ primaryContact: true, roles: [] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: { ...becomesOrgPrimary, email: null }, authority,
    })).resolves.toBeUndefined();
  });

  it('reads the series rules on the caller\'s own executor when it already runs in system scope (no further pool permit)', async () => {
    h.passesRule = false;
    h.ambient = { scope: 'system' };
    h.seriesRules = [];
    const { exec, queries } = receivingDb({
      children: [{ id: REPORT_1, seriesId: SERIES_ID }],
      executionRows: { [REPORT_1]: executionRow(unrestricted, { seriesId: SERIES_ID }) },
    });
    const select = exec.select;
    exec.select = vi.fn((fields?: Record<string, unknown>) => {
      const chain = select(fields);
      const from = chain.from;
      chain.from = (table: unknown) => {
        const next = from(table);
        if (table === reportSeries) {
          next.then = (onFulfilled: (rows: unknown[]) => unknown) =>
            Promise.resolve([{ id: SERIES_ID, recipientRule: { primaryContact: true, roles: [] } }]).then(onFulfilled);
        }
        return next;
      };
      return chain;
    });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: becomesOrgPrimary, authority,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
    expect(queries.some((q) => q.table === reportSeries)).toBe(true);
    expect(h.outsideCalls).toBe(0);
  });

  it('does not ask for a contact whose address the report worker cannot deliver to', async () => {
    h.passesRule = false;
    const { exec } = seriesOrg({ primaryContact: true, roles: [] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: { ...becomesOrgPrimary, email: 'Accounts Payable dept' }, authority,
    })).resolves.toBeUndefined();
  });

  it('does not ask when the series child excludes the contact', async () => {
    h.passesRule = false;
    h.seriesRules = [{ id: SERIES_ID, recipientRule: { primaryContact: true, roles: [] } }];
    const { exec } = makeExec((query) => {
      if (query.table === contacts) return [{ email: 'person@example.test', id: CONTACT_ID }];
      // The 'remove' row on the child, for this contact.
      if (query.table === reportScheduleRecipients) return query.join ? [] : [{ reportId: REPORT_1 }];
      if (query.table === reports && query.forMode === undefined) return [{ id: REPORT_1, seriesId: SERIES_ID }];
      return [];
    });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID, contactId: CONTACT_ID, planned: becomesOrgPrimary, authority,
    })).resolves.toBeUndefined();
  });

  it('does not ask when the write leaves a role where the contact already holds it, whatever the legacy role list says', async () => {
    h.passesRule = false;
    // An org-level contact whose legacy role list carries 'billing' while its
    // assignment is held at a site: re-saving that list moves nothing to
    // Organization scope, so the series rule names it no more than before.
    const { exec } = seriesOrg({ primaryContact: false, roles: ['billing'] }, unrestricted, [
      { role: 'billing', siteId: SITE_A, deviceGroupId: null },
    ]);

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID,
      contactId: CONTACT_ID,
      planned: { email: 'person@example.test', isPrimary: false, siteId: null, roles: ['billing'], previousSiteId: null },
      authority,
    })).resolves.toBeUndefined();
  });

  it('lets a verified person enrolling their own portal login take the portal role a series rule names', async () => {
    h.passesRule = false;
    const { exec } = seriesOrg({ primaryContact: false, roles: ['portal'] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID,
      contactId: null,
      planned: { email: 'person@example.test', isPrimary: false, siteId: null, roles: ['portal'], previousSiteId: null },
      selfProvisionedAddress: true,
    })).resolves.toBeUndefined();
  });

  it('a self-enrollment exempts only the portal role, never the primary contact or another role', async () => {
    h.passesRule = false;
    const portalAndBilling = seriesOrg({ primaryContact: true, roles: ['portal', 'billing'] });

    await expect(guardContactSeriesRecipientGrowth(portalAndBilling.exec, {
      orgId: ORG_ID,
      contactId: null,
      planned: { email: 'person@example.test', isPrimary: false, siteId: null, roles: ['portal', 'billing'], previousSiteId: null },
      selfProvisionedAddress: true,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
    await expect(guardContactSeriesRecipientGrowth(portalAndBilling.exec, {
      orgId: ORG_ID,
      contactId: null,
      planned: { email: 'person@example.test', isPrimary: true, siteId: null, roles: ['portal'], previousSiteId: null },
      selfProvisionedAddress: true,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
  });

  it('a portal role added by staff is held to the rule', async () => {
    h.passesRule = false;
    const { exec } = seriesOrg({ primaryContact: false, roles: ['portal'] });

    await expect(guardContactSeriesRecipientGrowth(exec, {
      orgId: ORG_ID,
      contactId: CONTACT_ID,
      planned: { email: 'person@example.test', isPrimary: false, siteId: null, roles: ['portal'], previousSiteId: null },
      authority,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);
  });

  it('an un-pin that moves a site-held role to Organization scope is held to the rule; dropping a role is not', async () => {
    h.passesRule = false;
    const held = [
      { role: 'billing', siteId: SITE_A, deviceGroupId: null },
      { role: 'portal', siteId: null, deviceGroupId: null },
    ];
    const unpinned = seriesOrg({ primaryContact: false, roles: ['billing'] }, unrestricted, held);
    await expect(guardContactSeriesRecipientGrowth(unpinned.exec, {
      orgId: ORG_ID,
      contactId: CONTACT_ID,
      planned: { email: 'person@example.test', isPrimary: false, siteId: null, roles: ['billing', 'portal'], previousSiteId: SITE_A },
      authority,
    })).rejects.toBeInstanceOf(ContactReceivesScheduledReportsError);

    const dropped = seriesOrg({ primaryContact: false, roles: ['portal'] }, unrestricted, held.slice(1));
    await expect(guardContactSeriesRecipientGrowth(dropped.exec, {
      orgId: ORG_ID,
      contactId: CONTACT_ID,
      planned: { email: 'person@example.test', isPrimary: false, siteId: null, roles: [], previousSiteId: null },
      authority,
    })).resolves.toBeUndefined();
  });
});
