import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const { selectMock, insertMock, updateMock, systemContextCalls } = vi.hoisted(() => ({
  selectMock: vi.fn(),
  insertMock: vi.fn(),
  updateMock: vi.fn(),
  // Counts how many separate system contexts (= transactions) were opened, so a
  // test can assert each row got its OWN failure boundary.
  systemContextCalls: { count: 0 },
}));

const reportRecipientAddressMocks = vi.hoisted(() => ({
  guardContactAddressChange: vi.fn(async () => undefined),
  guardContactSeriesRecipientGrowth: vi.fn(async () => undefined),
  ContactReceivesScheduledReportsError: class ContactReceivesScheduledReportsError extends Error {},
  ContactRecipientsChangedError: class ContactRecipientsChangedError extends Error {
    readonly status = 409;
    constructor() { super('The scheduled reports this contact receives changed while saving. Try again.'); }
  },
}));
vi.mock('./reportRecipientAddress', () => reportRecipientAddressMocks);
vi.mock('../callerVerification/destinations', () => ({ recordDestinationChangeWithExecutor: vi.fn().mockResolvedValue(undefined) }));
const responsibilityMocks = vi.hoisted(() => ({
  syncLegacyContactRoles: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./responsibilities', () => responsibilityMocks);
vi.mock('../callerVerification/subjects', () => ({ upsertDirectorySyncBinding: vi.fn(), attestBinding: vi.fn(), bindingsForContact: vi.fn() }));
vi.mock('../../db', () => ({
  db: { select: selectMock, insert: insertMock, update: updateMock },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  // The real helper runs its callback in ONE transaction, which is what gives
  // each row its own failure boundary; the pass-through here means a rejection
  // propagates exactly as a rollback would, and the counter makes the boundary
  // itself assertable.
  withSystemDbAccessContext: (fn: () => unknown) => {
    systemContextCalls.count += 1;
    return fn();
  },
}));

import { commitContactImport, previewContactImport } from './import';
import { recordDestinationChangeWithExecutor } from '../callerVerification/destinations';
import { upsertDirectorySyncBinding } from '../callerVerification/subjects';
import { MAX_IMPORT_ROWS } from './types';
import type { CommitContactRowInput, ContactImportRow } from './types';
import { contacts, contactExternalLinks } from '../../db/schema/contacts';
import { organizations, sites } from '../../db/schema/orgs';

const PARTNER = 'aaaaaaaa-1111-4111-8111-111111111111';
const ORG = '11111111-1111-4111-8111-111111111111';
const ORG_B = '1b1b1b1b-1111-4111-8111-111111111111';
const FOREIGN_ORG = 'ffffffff-1111-4111-8111-111111111111';
const SITE = '22222222-2222-4222-8222-222222222222';
const BARRED_SITE = '2b2b2b2b-2222-4222-8222-222222222222';
const EXISTING = '33333333-3333-4333-8333-333333333333';
const OTHER_EXISTING = '44444444-4444-4444-8444-444444444444';
const ACTOR = { userId: '55555555-5555-4555-8555-555555555555' };
const CTX = { partnerId: PARTNER };

interface StateRow { [key: string]: unknown }

/**
 * The importer loads its snapshot with four reads in a fixed order:
 * organizations, sites, contacts, contact_external_links. `then` seeds any
 * later reads in order — a primary re-projection adds two (its own lookup,
 * then compat's re-read of the same row), preceded by the parent pre-locks
 * crud.lockProjectionScopes takes (one for the org, one more when a site scope
 * is involved) and then crud's re-read of the TARGET row under those locks,
 * which must echo the stored `isPrimary`/`siteId` or crud treats the row as
 * concurrently moved and recomputes the scope set.
 */
function stubState(state: {
  orgs?: StateRow[];
  sites?: StateRow[];
  contacts?: StateRow[];
  links?: StateRow[];
  then?: StateRow[][];
} = {}) {
  const queue: StateRow[][] = [
    state.orgs ?? [{ id: ORG, name: 'Acme Co' }],
    state.sites ?? [],
    state.contacts ?? [],
    state.links ?? [],
    ...(state.then ?? []),
  ];
  selectWheres.length = 0;
  selectMock.mockImplementation(() => ({
    from: () => {
      const rows = queue.shift() ?? [];
      // Every builder step returns the SAME settled shape, so any order of
      // .limit / .orderBy / .for chains — crud takes `FOR NO KEY UPDATE` after
      // a .limit(1) read, and after an .orderBy on the parent pre-locks.
      const settle = (visible: StateRow[]): Promise<unknown[]> & Record<string, unknown> => {
        const promise = Promise.resolve(visible) as Promise<unknown[]> & Record<string, unknown>;
        promise.limit = (n?: number) => settle(visible.slice(0, n ?? 1));
        promise.orderBy = () => settle(visible);
        promise.for = () => settle(visible);
        return promise;
      };
      // The fake cannot APPLY a WHERE, so tenancy filters are asserted on the
      // compiled condition instead of inferred from the rows it returns.
      return { where: (condition: unknown) => { selectWheres.push(condition); return settle(rows); } };
    },
  }));
}

/**
 * The two reads updateContact adds for an ORG-LEVEL contact after `getContact`:
 * the organization pre-lock, then the target re-read under it (which decides
 * whether the row feeds organizations.billing_contact).
 */
function lockedReread(overrides: StateRow = {}): StateRow[][] {
  return [[], [{ isPrimary: false, siteId: null, roles: [], ...overrides }]];
}

/** The projection `crud.getContact` selects, which updateContact reads first. */
function storedContact(overrides: StateRow = {}): StateRow {
  return {
    id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example',
    phone: null, mobile: null, title: null, roles: [], isPrimary: false, notes: null,
    ...overrides,
  };
}

const selectWheres: unknown[] = [];
const dialect = new PgDialect();
function compile(condition: unknown): { sql: string; params: unknown[] } {
  const query = dialect.sqlToQuery(condition as never);
  return { sql: query.sql, params: query.params };
}

const inserted: Array<{ table: unknown; values: Record<string, unknown>; contextAt: number }> = [];
const updated: Array<{ table: unknown; set: Record<string, unknown> }> = [];

function stubWrites(options: { failOn?: (values: Record<string, unknown>) => Error | null } = {}) {
  let n = 0;
  insertMock.mockImplementation((table: unknown) => ({
    values: (values: Record<string, unknown>) => {
      const failure = options.failOn?.(values) ?? null;
      // Which system context (= transaction) this write rode in.
      inserted.push({ table, values, contextAt: systemContextCalls.count });
      n += 1;
      const row = { id: `new-contact-${n}`, ...values };
      if (failure) {
        const rejected = Promise.reject(failure);
        rejected.catch(() => {}); // no unhandled-rejection noise
        return Object.assign(rejected, { returning: () => Promise.reject(failure) });
      }
      return Object.assign(Promise.resolve([row]), { returning: () => Promise.resolve([row]) });
    },
  }));
  updateMock.mockImplementation((table: unknown) => ({
    set: (set: Record<string, unknown>) => {
      updated.push({ table, set });
      const row = { id: EXISTING, orgId: ORG, ...set };
      return {
        where: () => Object.assign(Promise.resolve([row]), {
          returning: () => Promise.resolve([row]),
        }),
      };
    },
  }));
}

const contactInserts = () => inserted.filter((i) => i.table === contacts);
const linkInserts = () => inserted.filter((i) => i.table === contactExternalLinks);

beforeEach(() => {
  vi.clearAllMocks();
  inserted.length = 0;
  updated.length = 0;
  systemContextCalls.count = 0;
  stubWrites();
});

describe('MAX_IMPORT_ROWS', () => {
  it('matches the org importer cap the routes enforce', () => {
    expect(MAX_IMPORT_ROWS).toBe(1000);
  });
});

describe('previewContactImport', () => {
  it('annotates a fresh row as create and resolves the org by name', async () => {
    stubState();
    const [row] = await previewContactImport([{ organization: 'acme co', name: 'Jane Ops' }], CTX);
    expect(row).toMatchObject({
      annotation: 'create',
      organizationId: ORG,
      organizationName: 'Acme Co',
      contactId: null,
    });
  });

  it('resolves an externalId through contact_external_links as link-match', async () => {
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
      links: [{ contactId: EXISTING, orgId: ORG, system: 'datto_rmm', externalId: 'CT-9' }],
    });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, name: 'Jane Renamed', externalId: 'CT-9', externalSystem: 'datto_rmm' }],
      CTX,
    );
    expect(row).toMatchObject({ annotation: 'link-match', contactId: EXISTING });
  });

  it('refuses a row naming the ticket import\'s reserved link system, even when that link exists (#8313 W4b)', async () => {
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
      links: [{ contactId: EXISTING, orgId: ORG, system: 'ticket-import:src-1', externalId: '812' }],
    });
    const rows = await previewContactImport([
      { organizationId: ORG, name: 'Jane Renamed', externalId: '812', externalSystem: 'ticket-import:src-1' },
      { organizationId: ORG, name: 'New Person', externalId: '9', externalSystem: ' Ticket-Import:other ' },
    ], CTX);
    for (const row of rows) {
      expect(row).toMatchObject({ annotation: 'conflict', contactId: null });
      expect(row.conflictReason).toMatch(/reserved for ticket imports/);
    }
  });

  it('flags a single email hit as email-match, case-insensitively', async () => {
    stubState({ contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }] });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, name: 'J. Ops', email: 'JANE@Acme.Example' }],
      CTX,
    );
    expect(row).toMatchObject({ annotation: 'email-match', contactId: EXISTING });
  });

  it('flags a single name hit as name-match when the row carries no email', async () => {
    stubState({ contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: null }] });
    const [row] = await previewContactImport([{ organizationId: ORG, name: '  jane   ops ' }], CTX);
    expect(row).toMatchObject({ annotation: 'name-match', contactId: EXISTING });
  });

  it('imports a shared mailbox cleanly: three people, one address, all create', async () => {
    stubState();
    const rows = await previewContactImport([
      { organizationId: ORG, name: 'Ann Payable', email: 'accounts@acme.example' },
      { organizationId: ORG, name: 'Bob Ledger', email: 'accounts@acme.example' },
      { organizationId: ORG, name: 'Cy Auditor', email: 'accounts@acme.example' },
    ], CTX);
    expect(rows.map((r) => r.annotation)).toEqual(['create', 'create', 'create']);
  });

  it('refuses to guess when an address is already shared by several contacts', async () => {
    stubState({
      contacts: [
        { id: EXISTING, orgId: ORG, siteId: null, name: 'Ann Payable', email: 'accounts@acme.example' },
        { id: OTHER_EXISTING, orgId: ORG, siteId: null, name: 'Bob Ledger', email: 'accounts@acme.example' },
      ],
    });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, name: 'Cy Auditor', email: 'accounts@acme.example' }],
      CTX,
    );
    expect(row!.annotation).toBe('conflict');
    expect(row!.conflictReason).toMatch(/accounts@acme.example/);
  });

  it('allows one source contact id to appear under two different customers', async () => {
    // contact_external_links_uniq is (org_id, system, external_id), and the
    // schema comment is explicit that one person can work for two of an MSP's
    // customers. A partner-wide in-file duplicate check would refuse both rows.
    stubState({ orgs: [{ id: ORG, name: 'Acme Co' }, { id: ORG_B, name: 'Beta Ltd' }] });
    const rows = await previewContactImport([
      { organizationId: ORG, name: 'Jane Ops', externalId: 'CT-9', externalSystem: 'datto_rmm' },
      { organizationId: ORG_B, name: 'Jane Ops', externalId: 'CT-9', externalSystem: 'datto_rmm' },
    ], CTX);
    expect(rows.map((r) => r.annotation)).toEqual(['create', 'create']);
    expect(rows.map((r) => r.organizationId)).toEqual([ORG, ORG_B]);
  });

  it('still conflicts when one source contact id repeats under the SAME customer', async () => {
    stubState();
    const rows = await previewContactImport([
      { organizationId: ORG, name: 'Jane Ops', externalId: 'CT-9', externalSystem: 'datto_rmm' },
      { organizationId: ORG, name: 'Someone Else', externalId: 'CT-9', externalSystem: 'datto_rmm' },
    ], CTX);
    expect(rows.map((r) => r.annotation)).toEqual(['conflict', 'conflict']);
    expect(rows[0]!.conflictReason).toMatch(/more than one row/);
  });

  it('resolves the duplicate check by NAME too, not only by organizationId', async () => {
    stubState({ orgs: [{ id: ORG, name: 'Acme Co' }, { id: ORG_B, name: 'Beta Ltd' }] });
    const rows = await previewContactImport([
      { organization: 'Acme Co', name: 'Jane Ops', externalId: 'CT-9' },
      { organization: 'Beta Ltd', name: 'Jane Ops', externalId: 'CT-9' },
    ], CTX);
    expect(rows.map((r) => r.annotation)).toEqual(['create', 'create']);
  });

  it('reports an unknown organization name as org-not-found', async () => {
    stubState();
    const [row] = await previewContactImport([{ organization: 'Nowhere Ltd', name: 'Jane' }], CTX);
    expect(row).toMatchObject({ annotation: 'org-not-found', organizationId: null });
  });

  it('reports another partner organization id as org-not-found, never as a match', async () => {
    stubState();
    const [row] = await previewContactImport([{ organizationId: FOREIGN_ORG, name: 'Jane' }], CTX);
    expect(row).toMatchObject({ annotation: 'org-not-found', organizationId: null });
    // The snapshot query is bound to the caller's partner, so a foreign org is
    // never even a candidate.
    expect(row!.conflictReason).not.toMatch(new RegExp(FOREIGN_ORG));
  });

  it('does not confuse two link identities whose parts concatenate alike', async () => {
    // ('a b', 'c') and ('a', 'b c') must never resolve to the same contact.
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: null }],
      links: [{ contactId: EXISTING, orgId: ORG, system: 'a', externalId: 'b c' }],
    });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, name: 'Someone Else', externalSystem: 'a b', externalId: 'c' }],
      CTX,
    );
    expect(row).toMatchObject({ annotation: 'create', contactId: null });
  });

  it('creates rather than conflicts when an ambiguous hint is backed by an externalId', async () => {
    // The source vouches for a distinct person and the link row makes that
    // durable, so a shared mailbox must not make the row unimportable.
    stubState({
      contacts: [
        { id: EXISTING, orgId: ORG, siteId: null, name: 'Ann Payable', email: 'accounts@acme.example' },
        { id: OTHER_EXISTING, orgId: ORG, siteId: null, name: 'Bob Ledger', email: 'accounts@acme.example' },
      ],
    });
    const [row] = await previewContactImport([{
      organizationId: ORG, name: 'Cy Auditor', email: 'accounts@acme.example',
      externalId: 'CT-77', externalSystem: 'datto_rmm',
    }], CTX);
    expect(row).toMatchObject({ annotation: 'create', contactId: null });
  });

  it('discloses the ambiguity it overrode as a non-fatal warning', async () => {
    // The row still applies, but the operator has to be told that the address
    // they imported is shared — otherwise the second Cy Auditor looks like a
    // clean create rather than a deliberate near-duplicate.
    stubState({
      contacts: [
        { id: EXISTING, orgId: ORG, siteId: null, name: 'Ann Payable', email: 'accounts@acme.example' },
        { id: OTHER_EXISTING, orgId: ORG, siteId: null, name: 'Bob Ledger', email: 'accounts@acme.example' },
      ],
    });
    const [row] = await previewContactImport([{
      organizationId: ORG, name: 'Cy Auditor', email: 'accounts@acme.example',
      externalId: 'CT-77', externalSystem: 'datto_rmm',
    }], CTX);
    expect(row!.annotation).toBe('create');
    expect(row!.warning).toMatch(/2 existing contacts/);
    expect(row!.warning).toMatch(/accounts@acme\.example/);
  });

  it('warns on an overridden ambiguous NAME too', async () => {
    stubState({
      contacts: [
        { id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: null },
        { id: OTHER_EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: null },
      ],
    });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, name: 'Jane Ops', externalId: 'CT-77' }], CTX,
    );
    expect(row!.annotation).toBe('create');
    expect(row!.warning).toMatch(/2 existing contacts/);
  });

  it('carries no warning on an ordinary create', async () => {
    stubState();
    const [row] = await previewContactImport([{ organizationId: ORG, name: 'Jane Ops' }], CTX);
    expect(row!.annotation).toBe('create');
    expect(row).not.toHaveProperty('warning');
  });

  it('still adopts an unambiguous existing contact on a first linked import', async () => {
    stubState({ contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }] });
    const [row] = await previewContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example',
      externalId: 'CT-9', externalSystem: 'datto_rmm',
    }], CTX);
    expect(row).toMatchObject({ annotation: 'email-match', contactId: EXISTING });
  });

  it('bounds the organization snapshot to the caller\'s allowlist, not just the partner', async () => {
    // Import writes run in a SYSTEM context, so this query IS the tenancy
    // boundary for a partner user restricted to a subset of their orgs.
    stubState();
    await previewContactImport(
      [{ organizationId: ORG_B, name: 'Sam' }],
      { partnerId: PARTNER, accessibleOrgIds: [ORG_B] },
    );
    const { sql, params } = compile(selectWheres[0]);
    expect(sql).toContain('"partner_id"');
    expect(sql).toContain('"id" in ');
    // Breeze-managed org types are never import targets.
    expect(sql).toContain('"type" not in ');
    expect(params).toEqual([PARTNER, 'quick_support', 'unassigned_pool', ORG_B]);
  });

  it('applies no organization filter for system scope', async () => {
    stubState();
    await previewContactImport([{ organizationId: ORG, name: 'Jane' }], { partnerId: PARTNER, accessibleOrgIds: null });
    const { sql, params } = compile(selectWheres[0]);
    expect(sql).not.toContain('"id" in ');
    expect(params).toEqual([PARTNER, 'quick_support', 'unassigned_pool']);
  });

  it('reaches nothing when the caller\'s allowlist is empty', async () => {
    stubState();
    const rows = await previewContactImport(
      [{ organizationId: ORG, name: 'Jane' }],
      { partnerId: PARTNER, accessibleOrgIds: [] },
    );
    expect(rows[0]).toMatchObject({ annotation: 'org-not-found', organizationId: null });
    // An empty allowlist must never degrade into an unfiltered query.
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('reports an ambiguous organization name as conflict', async () => {
    stubState({ orgs: [{ id: ORG, name: 'Acme Co' }, { id: ORG_B, name: 'ACME  Co' }] });
    const [row] = await previewContactImport([{ organization: 'Acme Co', name: 'Jane' }], CTX);
    expect(row).toMatchObject({ annotation: 'conflict', organizationId: null });
  });

  it('resolves a site by name within the organization', async () => {
    stubState({ sites: [{ id: SITE, orgId: ORG, name: 'HQ' }] });
    const [row] = await previewContactImport([{ organizationId: ORG, site: 'hq', name: 'Sam' }], CTX);
    expect(row).toMatchObject({ annotation: 'create', siteId: SITE });
  });

  it('conflicts rather than silently dropping an unknown site pin', async () => {
    stubState();
    const [row] = await previewContactImport([{ organizationId: ORG, site: 'Depot', name: 'Sam' }], CTX);
    expect(row!.annotation).toBe('conflict');
    expect(row!.conflictReason).toMatch(/Depot/);
  });

  it('conflicts on a row with no identifying field at all', async () => {
    stubState();
    const [row] = await previewContactImport([{ organizationId: ORG, title: 'Nobody' } as ContactImportRow], CTX);
    expect(row!.annotation).toBe('conflict');
  });

  it('writes nothing', async () => {
    stubState();
    await previewContactImport([{ organizationId: ORG, name: 'Jane' }], CTX);
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });
});

describe('site confinement (allowedSiteIds)', () => {
  // The importer writes in a SYSTEM db context and RLS never covered the site
  // axis anyway, so `ctx.allowedSiteIds` is the ONLY thing keeping a
  // sub-org-restricted caller out of a sibling site's contacts.
  const CONFINED = { partnerId: PARTNER, allowedSiteIds: [SITE] };

  it('refuses a row pinned to a barred site as a conflict, not org-not-found', async () => {
    stubState({ sites: [{ id: BARRED_SITE, orgId: ORG, name: 'Depot' }] });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, site: 'Depot', name: 'Sam' }], CONFINED,
    );
    // org-not-found is the ORG axis; using it here would misreport which
    // boundary refused the row.
    expect(row!.annotation).toBe('conflict');
    expect(row!.organizationId).toBe(ORG);
    expect(row!.conflictReason).toMatch(/site access/i);
  });

  it('writes nothing at all for a row pinned to a barred site', async () => {
    stubState({ sites: [{ id: BARRED_SITE, orgId: ORG, name: 'Depot' }] });
    const summary = await commitContactImport(
      [{ organizationId: ORG, site: 'Depot', name: 'Sam' }], CONFINED, ACTOR,
    );
    expect(summary.errors[0]).toMatchObject({ index: 0, code: 'row-conflict' });
    expect(summary.imported).toEqual([]);
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });

  it('still admits a row pinned to a site the caller CAN reach', async () => {
    stubState({ sites: [{ id: SITE, orgId: ORG, name: 'HQ' }] });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, site: 'HQ', name: 'Sam' }], CONFINED,
    );
    expect(row).toMatchObject({ annotation: 'create', siteId: SITE });
  });

  it('still admits an ORG-LEVEL row: the site axis confines within an org', async () => {
    stubState();
    const [row] = await previewContactImport([{ organizationId: ORG, name: 'Sam' }], CONFINED);
    expect(row).toMatchObject({ annotation: 'create', siteId: null });
  });

  it('never matches, or discloses, a contact pinned to a barred site', async () => {
    stubState({
      contacts: [{
        id: EXISTING, orgId: ORG, siteId: BARRED_SITE,
        name: 'Jane Ops', email: 'jane@acme.example',
      }],
    });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example' }], CONFINED,
    );
    // Invisible exactly the way an out-of-reach ORG's contacts are: the row
    // reads as fresh rather than as "matches something you may not see".
    expect(row).toMatchObject({ annotation: 'create', contactId: null });
    expect(row).not.toHaveProperty('matchedContactName');
    expect(row).not.toHaveProperty('matchedContactEmail');
  });

  it('does not link-match through a barred-site contact either', async () => {
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: BARRED_SITE, name: 'Jane Ops', email: null }],
      links: [{ contactId: EXISTING, orgId: ORG, system: 'datto_rmm', externalId: 'CT-9' }],
    });
    const [row] = await previewContactImport(
      [{ organizationId: ORG, name: 'Jane Ops', externalId: 'CT-9', externalSystem: 'datto_rmm' }],
      CONFINED,
    );
    expect(row).toMatchObject({ annotation: 'create', contactId: null });
  });

  it('leaves an unrestricted caller completely unaffected', async () => {
    stubState({
      sites: [{ id: BARRED_SITE, orgId: ORG, name: 'Depot' }],
      contacts: [{ id: EXISTING, orgId: ORG, siteId: BARRED_SITE, name: 'Jane Ops', email: 'jane@acme.example' }],
    });
    const rows = await previewContactImport([
      { organizationId: ORG, site: 'Depot', name: 'Sam' },
      { organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example' },
    ], { partnerId: PARTNER, allowedSiteIds: null });
    expect(rows.map((r) => r.annotation)).toEqual(['create', 'email-match']);
  });
});

describe('commitContactImport', () => {
  it('checks a created row a series report rule could name, with the importing user, before the insert', async () => {
    stubState();
    const authority = { auth: { user: { id: ACTOR.userId } }, permissions: undefined } as never;
    reportRecipientAddressMocks.guardContactSeriesRecipientGrowth.mockImplementationOnce(async () => {
      expect(contactInserts()).toHaveLength(0);
    });
    await commitContactImport([
      { organizationId: ORG, name: 'Jane Ops', email: 'Jane@Acme.Example', roles: ['billing'] },
    ], CTX, { ...ACTOR, reportRecipientAuthority: authority });

    expect(reportRecipientAddressMocks.guardContactSeriesRecipientGrowth).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG,
      contactId: null,
      planned: { siteId: null, isPrimary: false, roles: ['billing'], email: 'jane@acme.example' },
      authority,
    });
  });

  it('takes the organization lock for an org-level billing row before the recipient check (the order every billing writer takes)', async () => {
    stubState({ then: [[], [{ name: 'Jane Ops', email: 'jane@acme.example', phone: null }]] });
    let readsBeforeGuard = -1;
    reportRecipientAddressMocks.guardContactSeriesRecipientGrowth.mockImplementationOnce(async () => {
      readsBeforeGuard = selectMock.mock.calls.length;
    });
    await commitContactImport([
      { organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example', roles: ['billing'] },
    ], CTX, ACTOR);
    // Four snapshot reads, then the organization pre-lock.
    expect(readsBeforeGuard).toBe(5);
  });

  it('reports a created row the recipient rule refuses, and inserts nothing for it', async () => {
    stubState();
    reportRecipientAddressMocks.guardContactSeriesRecipientGrowth.mockRejectedValueOnce(
      new reportRecipientAddressMocks.ContactReceivesScheduledReportsError('needs the recipient rule'),
    );
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example', roles: ['billing'] },
    ], CTX, ACTOR);

    expect(summary.imported).toEqual([]);
    expect(summary.errors).toEqual([expect.objectContaining({ index: 0, code: 'contact-receives-scheduled-reports' })]);
    expect(contactInserts()).toHaveLength(0);
  });

  it('creates contacts and their link rows', async () => {
    stubState();
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Jane Ops', email: 'Jane@Acme.Example', roles: ['billing'], externalId: 'CT-9', externalSystem: 'datto_rmm' },
    ], CTX, ACTOR);

    expect(summary.imported).toHaveLength(1);
    expect(summary.imported[0]).toMatchObject({ index: 0, organizationId: ORG, createdLink: true });
    expect(contactInserts()[0]!.values).toMatchObject({
      orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example', roles: ['billing'],
    });
    expect(linkInserts()[0]!.values).toMatchObject({
      orgId: ORG, system: 'datto_rmm', externalId: 'CT-9', createdBy: ACTOR.userId,
    });
    expect(summary.errors).toEqual([]);
    // Caller-verification provenance (#6354): an import is never human-sourced.
    expect(recordDestinationChangeWithExecutor).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orgId: ORG, kind: 'email', value: 'jane@acme.example', source: 'import' }),
    );
  });

  it('imports siteId + admin as a Site-scoped legacy-derived responsibility', async () => {
    stubState({ sites: [{ id: SITE, orgId: ORG, name: 'HQ' }] });
    const summary = await commitContactImport([
      { organizationId: ORG, site: 'HQ', name: 'Site Admin', roles: ['admin'] },
    ], CTX, ACTOR);

    expect(summary.imported).toHaveLength(1);
    expect(responsibilityMocks.syncLegacyContactRoles).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        contactId: 'new-contact-1',
        orgId: ORG,
        siteId: SITE,
        roles: ['admin'],
      }),
    );
  });

  it('re-projects billing_contact when an import CREATES an org-level billing contact', async () => {
    // Queue: org, sites, contacts, links, then the org pre-lock and the
    // billing re-projection's read of the new row.
    stubState({ then: [[], [{ name: 'Jane Ops', email: 'jane@acme.example', phone: null }]] });
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example', roles: ['billing'] },
    ], CTX, ACTOR);
    expect(summary.imported).toHaveLength(1);
    expect(updated.filter((u) => u.table === organizations).map((u) => u.set.billingContact)).toEqual([
      { name: 'Jane Ops', email: 'jane@acme.example', phone: null },
    ]);
  });

  it('leaves billing_contact alone for an imported contact without the billing role', async () => {
    stubState();
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Tess Tech', email: 'tess@acme.example', roles: ['technical'] },
    ], CTX, ACTOR);
    expect(summary.imported).toHaveLength(1);
    expect(updated.filter((u) => u.table === organizations)).toHaveLength(0);
  });

  it('CSV/API Entra labels are never directory evidence', async () => {
    stubState();
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Uploaded', email: 'upload@example.com', externalSystem: 'entra', externalId: '33333333-3333-4333-8333-333333333333' },
    ], CTX, ACTOR);
    expect(summary.imported).toHaveLength(1);
    expect(summary.errors).toEqual([]);
    // Positive control above (a contact was created); no binding may come from an upload.
    expect(upsertDirectorySyncBinding).not.toHaveBeenCalled();
  });

  it('round-trips an emailless, phone-only contact', async () => {
    stubState();
    const summary = await commitContactImport(
      [{ organizationId: ORG, name: 'Pat Pager', phone: '555-0142' }], CTX, ACTOR,
    );
    expect(summary.imported).toHaveLength(1);
    expect(contactInserts()[0]!.values).toMatchObject({ name: 'Pat Pager', email: null, phone: '555-0142' });
  });

  it('re-projects billing_contact when an acknowledged match lands on the billing contact', async () => {
    // An import row carries no isPrimary — the projection is reachable only by
    // editing whoever already feeds it, which must keep both sides in step.
    // The re-projection reads the row AFTER the update, so it sees the merged
    // values that must land in the jsonb.
    const merged = { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100' };
    stubState({
      contacts: [{
        id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops',
        email: 'jane@acme.example', isPrimary: false,
      }],
      // updateContact re-reads the row, takes the org pre-lock, re-reads the
      // target under it, then the billing re-projection reads the billing contact.
      then: [
        [storedContact({ roles: ['billing'] })],
        ...lockedReread({ roles: ['billing'] }),
        [{ id: EXISTING }],   // pre-write recipient read (the row carries an email)
        [merged],
      ],
    });
    const summary = await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100',
      expectedAnnotation: 'email-match', expectedContactId: EXISTING,
    }], CTX, ACTOR);

    expect(summary.updated).toHaveLength(1);
    const blobWrite = updated.find((u) => u.table === organizations);
    expect(blobWrite?.set.billingContact).toEqual(merged);
  });

  it('leaves billing_contact alone when the matched contact is the primary but not a billing contact', async () => {
    stubState({
      contacts: [{
        id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops',
        email: 'jane@acme.example', isPrimary: true,
      }],
      then: [[storedContact({ isPrimary: true })], ...lockedReread({ isPrimary: true })],
    });
    const summary = await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100',
      expectedAnnotation: 'email-match', expectedContactId: EXISTING,
    }], CTX, ACTOR);
    // Positive control: the row really was applied.
    expect(summary.updated).toHaveLength(1);
    expect(updated.filter((u) => u.table === organizations)).toHaveLength(0);
  });

  it('refuses an email-match without the echoed acknowledgement and writes nothing', async () => {
    stubState({ contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }] });
    const summary = await commitContactImport(
      [{ organizationId: ORG, name: 'J. Ops', email: 'jane@acme.example' }], CTX, ACTOR,
    );
    expect(summary.errors[0]).toMatchObject({ index: 0, code: 'match-unconfirmed' });
    expect(summary.imported).toEqual([]);
    expect(inserted).toHaveLength(0);
  });

  it('applies an acknowledged email-match as an update', async () => {
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
      then: [[storedContact()], ...lockedReread()],
    });
    const summary = await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops-Smith', email: 'jane@acme.example', phone: '555-0100',
      expectedAnnotation: 'email-match', expectedContactId: EXISTING,
    }], CTX, ACTOR);

    expect(summary.updated).toHaveLength(1);
    expect(summary.updated[0]).toMatchObject({ contactId: EXISTING, organizationId: ORG });
    const patch = updated.find((u) => u.table === contacts);
    expect(patch?.set).toMatchObject({ name: 'Jane Ops-Smith', phone: '555-0100' });
    expect(contactInserts()).toHaveLength(0);
  });

  it('reports a row whose contact started receiving another scheduled report meanwhile with that reason, once', async () => {
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
      then: [[storedContact()], ...lockedReread()],
    });
    reportRecipientAddressMocks.guardContactAddressChange.mockRejectedValueOnce(
      new reportRecipientAddressMocks.ContactRecipientsChangedError(),
    );
    const summary = await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane.new@acme.example',
      expectedAnnotation: 'name-match', expectedContactId: EXISTING,
    }], CTX, ACTOR, { mode: 'update' });

    expect(summary.updated).toEqual([]);
    expect(summary.errors).toEqual([expect.objectContaining({
      index: 0,
      code: 'contact-report-recipients-changed',
      error: 'The scheduled reports this contact receives changed while saving. Try again.',
    })]);
    // Not retried: the next attempt is the user's, on the next import.
    expect(reportRecipientAddressMocks.guardContactAddressChange).toHaveBeenCalledTimes(1);
  });

  it('hands the importing user to the recipient rule', async () => {
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
      then: [[storedContact()], ...lockedReread()],
    });
    const authority = { auth: { user: { id: ACTOR.userId } }, permissions: undefined } as never;
    await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane.new@acme.example',
      expectedAnnotation: 'name-match', expectedContactId: EXISTING,
    }], CTX, { ...ACTOR, reportRecipientAuthority: authority }, { mode: 'update' });

    expect(reportRecipientAddressMocks.guardContactAddressChange).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ contactId: EXISTING, authority }),
    );
  });

  it('refuses a name-match without the echoed acknowledgement, and applies it when PINNED', async () => {
    const state = { contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: null }] };
    stubState(state);
    const refused = await commitContactImport(
      [{ organizationId: ORG, name: 'Jane Ops', title: 'Controller' }], CTX, ACTOR,
    );
    expect(refused.errors[0]).toMatchObject({ code: 'match-unconfirmed' });

    // An acknowledgement with NO expectedContactId is no longer enough: the
    // annotation alone does not say WHICH contact was acknowledged, so a match
    // that moved between preview and commit would be applied to a stranger.
    stubState(state);
    const unpinned = await commitContactImport(
      [{ organizationId: ORG, name: 'Jane Ops', title: 'Controller', expectedAnnotation: 'name-match' }],
      CTX, ACTOR,
    );
    expect(unpinned.errors[0]).toMatchObject({ code: 'match-unconfirmed' });
    expect(unpinned.updated).toEqual([]);
    expect(updated.filter((u) => u.table === contacts)).toHaveLength(0);

    stubState({ ...state, then: [[storedContact({ email: null })], ...lockedReread()] });
    const accepted = await commitContactImport(
      [{
        organizationId: ORG, name: 'Jane Ops', title: 'Controller',
        expectedAnnotation: 'name-match', expectedContactId: EXISTING,
      }],
      CTX, ACTOR,
    );
    expect(accepted.updated).toHaveLength(1);
  });

  it('refuses an unpinned email-match acknowledgement too', async () => {
    stubState({ contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }] });
    const summary = await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example',
      expectedAnnotation: 'email-match',
    }], CTX, ACTOR);
    expect(summary.errors[0]).toMatchObject({ code: 'match-unconfirmed' });
    expect(summary.errors[0]!.error).toMatch(/expectedContactId/);
    expect(updated.filter((u) => u.table === contacts)).toHaveLength(0);
  });

  it('a `create` acknowledgement needs no expectedContactId', async () => {
    stubState();
    const summary = await commitContactImport(
      [{ organizationId: ORG, name: 'Fresh Person', expectedAnnotation: 'create' }], CTX, ACTOR,
    );
    expect(summary.imported).toHaveLength(1);
  });

  it('every preview row that matches carries the contact id a client must echo', async () => {
    stubState({
      contacts: [
        { id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' },
        { id: OTHER_EXISTING, orgId: ORG, siteId: null, name: 'Sam Site', email: null },
      ],
      links: [{ contactId: OTHER_EXISTING, orgId: ORG, system: 'csv', externalId: 'CT-10' }],
    });
    const rows = await previewContactImport([
      { organizationId: ORG, name: 'J. Ops', email: 'jane@acme.example' },
      { organizationId: ORG, name: 'Sam Site' },
      { organizationId: ORG, name: 'Sam Site', externalId: 'CT-10' },
    ], CTX);

    expect(rows.map((r) => r.annotation)).toEqual(['email-match', 'name-match', 'link-match']);
    // Without this the pinning requirement would be unsatisfiable.
    expect(rows.map((r) => r.contactId)).toEqual([EXISTING, OTHER_EXISTING, OTHER_EXISTING]);
  });

  it('rejects a row whose annotation moved since preview', async () => {
    // Preview said "create"; by commit time the contact exists and it is a match.
    stubState({ contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }] });
    const summary = await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example', expectedAnnotation: 'create',
    }], CTX, ACTOR);

    expect(summary.errors[0]).toMatchObject({ code: 'annotation-changed' });
    expect(summary.errors[0]!.error).toMatch(/re-run preview/);
    expect(inserted).toHaveLength(0);
  });

  it('pins identity: an acknowledgement for one contact is never applied to another', async () => {
    stubState({ contacts: [{ id: OTHER_EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }] });
    const summary = await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example',
      expectedAnnotation: 'email-match', expectedContactId: EXISTING,
    }], CTX, ACTOR);

    expect(summary.errors[0]).toMatchObject({ code: 'match-changed' });
    expect(updated.filter((u) => u.table === contacts)).toHaveLength(0);
  });

  it('re-importing the same linked file is a full skip that writes nothing', async () => {
    const rows: CommitContactRowInput[] = [
      { organizationId: ORG, name: 'Jane Ops', externalId: 'CT-9', externalSystem: 'datto_rmm', expectedAnnotation: 'link-match' },
      { organizationId: ORG, name: 'Sam Site', externalId: 'CT-10', externalSystem: 'datto_rmm', expectedAnnotation: 'link-match' },
    ];
    stubState({
      contacts: [
        { id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: null },
        { id: OTHER_EXISTING, orgId: ORG, siteId: null, name: 'Sam Site', email: null },
      ],
      links: [
        { contactId: EXISTING, orgId: ORG, system: 'datto_rmm', externalId: 'CT-9' },
        { contactId: OTHER_EXISTING, orgId: ORG, system: 'datto_rmm', externalId: 'CT-10' },
      ],
    });

    const summary = await commitContactImport(rows, CTX, ACTOR);
    expect(summary.skipped).toHaveLength(2);
    expect(summary.skipped.every((s) => s.reason === 'already_linked')).toBe(true);
    expect(summary.imported).toEqual([]);
    expect(summary.updated).toEqual([]);
    expect(summary.errors).toEqual([]);
    expect(inserted).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });

  it('records a cross-org row as org-not-found and writes nothing for it', async () => {
    stubState();
    const summary = await commitContactImport([
      { organizationId: FOREIGN_ORG, name: 'Mallory' },
      { organizationId: ORG, name: 'Jane Ops' },
    ], CTX, ACTOR);

    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toMatchObject({ index: 0, code: 'org-not-found' });
    expect(summary.imported).toHaveLength(1);
    expect(contactInserts()).toHaveLength(1);
    expect(contactInserts()[0]!.values).toMatchObject({ orgId: ORG, name: 'Jane Ops' });
  });

  it('refuses to write into an organization the caller cannot reach', async () => {
    stubState();
    const summary = await commitContactImport(
      [{ organizationId: ORG, name: 'Jane' }],
      { partnerId: PARTNER, accessibleOrgIds: [] },
      ACTOR,
    );
    expect(summary.errors[0]).toMatchObject({ index: 0, code: 'org-not-found' });
    expect(summary.imported).toEqual([]);
    expect(inserted).toHaveLength(0);
  });

  it('APPLIES a matched row\'s site pin and keeps both jsonb projections in step', async () => {
    // The contact is the org-level primary AND billing contact, and the row
    // moves it onto a site. Reporting `updated` while silently dropping the
    // move would be a success response for a no-op.
    const moved = { id: EXISTING, name: 'Jane Ops', email: 'jane@acme.example', phone: null, mobile: null };
    stubState({
      sites: [{ id: SITE, orgId: ORG, name: 'HQ' }],
      contacts: [{
        id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops',
        email: 'jane@acme.example', isPrimary: true,
      }],
      then: [
        [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example', phone: null, mobile: null, title: null, roles: ['billing'], isPrimary: true, notes: null }],
        [{ id: SITE }],   // the site pin is validated against the org
        [], [],           // parent pre-locks: org, then site
        [{ isPrimary: true, siteId: null, roles: ['billing'] }], // the target, re-read under them
        [moved], [moved], // claimed site scope
        [],               // billing re-projection: no org-level billing contact is left
      ],
    });

    const summary = await commitContactImport([{
      organizationId: ORG, site: 'HQ', name: 'Jane Ops', email: 'jane@acme.example',
      expectedAnnotation: 'email-match', expectedContactId: EXISTING,
    }], CTX, ACTOR);

    expect(summary.updated).toHaveLength(1);
    const patch = updated.find((u) => u.table === contacts && 'siteId' in u.set);
    expect(patch?.set).toMatchObject({ siteId: SITE });
    // The site's new primary is projected into sites.contact, and the org no
    // longer has a billing contact, so BOTH projections must follow.
    expect(updated.filter((u) => u.table === organizations).map((u) => u.set.billingContact)).toEqual([null]);
    expect(updated.filter((u) => u.table === sites).map((u) => u.set.contact)).toEqual([
      { name: 'Jane Ops', email: 'jane@acme.example', phone: null },
    ]);
  });

  it('leaves an unpinned matched contact where it is', async () => {
    // No `site` on the row means "not specified", never "move to org level".
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: SITE, name: 'Jane Ops', email: 'jane@acme.example', isPrimary: false }],
      then: [[{ id: EXISTING, orgId: ORG, siteId: SITE, name: 'Jane Ops', email: 'jane@acme.example', phone: null, mobile: null, title: null, roles: [], isPrimary: false, notes: null }]],
    });
    await commitContactImport([{
      organizationId: ORG, name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100',
      expectedAnnotation: 'email-match', expectedContactId: EXISTING,
    }], CTX, ACTOR);

    const patch = updated.find((u) => u.table === contacts);
    expect(patch?.set).toMatchObject({ phone: '555-0100' });
    // The row named no site, so the UPDATE must not touch site_id at all —
    // re-asserting the stored value would still be a write, and a concurrent
    // move would lose to it.
    expect(patch?.set).not.toHaveProperty('siteId');
  });

  it('gives every row its own transaction, so one failure cannot poison the rest', async () => {
    // Per-row isolation is unachievable inside ONE transaction: a failed
    // statement aborts it and every later statement raises 25P02. Folding these
    // rows into a single wrapping context would make both contextAt values
    // equal and fail here.
    stubState();
    await commitContactImport([
      { organizationId: ORG, name: 'Jane Ops' },
      { organizationId: ORG, name: 'Sam Site' },
    ], CTX, ACTOR);

    const rows = contactInserts();
    expect(rows).toHaveLength(2);
    expect(rows[0]!.contextAt).not.toBe(rows[1]!.contextAt);
  });

  it('reports fixed copy for a pg failure, never the driver message', async () => {
    stubState();
    const pgError = Object.assign(
      new Error('duplicate key value violates unique constraint "contacts_org_primary_uniq"'
        + ' DETAIL: Key (org_id, is_primary)=(11111111-1111-4111-8111-111111111111, t) already exists.'),
      { code: '23505', constraint_name: 'contacts_org_primary_uniq' },
    );
    stubWrites({ failOn: () => pgError });
    const summary = await commitContactImport([{ organizationId: ORG, name: 'Boom' }], CTX, ACTOR);

    const entry = summary.errors[0]!;
    expect(entry.code).toBe('write-failed');
    expect(entry.error).toBe('This contact conflicts with one that already exists');
    // Neither the constraint name nor the offending values may reach the wire.
    expect(entry.error).not.toMatch(/DETAIL|contacts_org_primary_uniq|is_primary/);
    expect(entry.cause).toBe(pgError);
  });

  it('collapses an unrecognised failure to generic copy', async () => {
    stubState();
    stubWrites({ failOn: () => new Error('connection terminated at 10.0.0.4:5432') });
    const summary = await commitContactImport([{ organizationId: ORG, name: 'Boom' }], CTX, ACTOR);
    expect(summary.errors[0]!.error).toBe('Could not write this contact — check the server log for details');
    expect(summary.errors[0]!.error).not.toMatch(/10\.0\.0\.4/);
  });

  it('records a per-row write failure and still commits the remaining rows', async () => {
    stubState();
    stubWrites({
      failOn: (values) => (values.name === 'Boom' ? new Error('duplicate key value') : null),
    });
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Boom' },
      { organizationId: ORG, name: 'Fine' },
    ], CTX, ACTOR);

    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toMatchObject({ index: 0, code: 'write-failed' });
    expect(summary.imported).toHaveLength(1);
    expect(summary.imported[0]).toMatchObject({ index: 1 });
  });

  it('never serializes the original error onto the wire', async () => {
    stubState();
    stubWrites({ failOn: () => new Error('pg: relation "contacts" ...') });
    const summary = await commitContactImport([{ organizationId: ORG, name: 'Boom' }], CTX, ACTOR);
    const entry = summary.errors[0]!;
    expect(entry.cause).toBeInstanceOf(Error);
    expect(JSON.parse(JSON.stringify(entry))).not.toHaveProperty('cause');
    expect(JSON.stringify(entry)).not.toMatch(/relation/);
  });

  it('re-derives later rows against EARLIER rows of the same file', async () => {
    // One snapshot is loaded before the loop and every row commits in its own
    // transaction, so without an in-memory update row 2 is classified against
    // pre-batch state: row 1 moves Jane onto new@, and row 2 — `create` at
    // preview because nobody held new@ then — mints a duplicate beside her.
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
      then: [[storedContact()], ...lockedReread()],
    });

    const summary = await commitContactImport([
      {
        organizationId: ORG, name: 'Jane Ops', email: 'new@acme.example',
        expectedAnnotation: 'name-match', expectedContactId: EXISTING,
      },
      { organizationId: ORG, name: 'Sam Site', email: 'new@acme.example', expectedAnnotation: 'create' },
    ], CTX, ACTOR);

    expect(summary.updated).toHaveLength(1);
    expect(summary.errors[0]).toMatchObject({ index: 1, code: 'annotation-changed' });
    expect(summary.errors[0]!.error).toMatch(/now "email-match"/);
    // The whole point: no second contact.
    expect(contactInserts()).toHaveLength(0);
  });

  it('refuses a second row sharing an address with a row it just created', async () => {
    stubState();
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Ann First', email: 'shared@acme.example', expectedAnnotation: 'create' },
      { organizationId: ORG, name: 'Bob Second', email: 'shared@acme.example', expectedAnnotation: 'create' },
    ], CTX, ACTOR);

    expect(summary.imported).toHaveLength(1);
    expect(summary.imported[0]).toMatchObject({ index: 0 });
    expect(summary.errors[0]).toMatchObject({ index: 1, code: 'annotation-changed' });
    expect(contactInserts()).toHaveLength(1);
  });

  it('refuses a second row sharing a NAME with a row it just created', async () => {
    stubState();
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Jane Ops', phone: '555-0100', expectedAnnotation: 'create' },
      { organizationId: ORG, name: '  jane   ops ', phone: '555-0200', expectedAnnotation: 'create' },
    ], CTX, ACTOR);

    expect(summary.imported).toHaveLength(1);
    expect(summary.errors[0]).toMatchObject({ index: 1, code: 'annotation-changed' });
    expect(contactInserts()).toHaveLength(1);
  });

  it('stops matching a contact on an address it no longer holds', async () => {
    // Row 1 moves Jane off jane@; row 2 naming jane@ must then be a fresh
    // create, not a stale email-match against the pre-batch index.
    stubState({
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
      then: [[storedContact()], ...lockedReread()],
    });

    const summary = await commitContactImport([
      {
        organizationId: ORG, name: 'Jane Ops', email: 'jane.ops@acme.example',
        expectedAnnotation: 'name-match', expectedContactId: EXISTING,
      },
      { organizationId: ORG, name: 'Someone Else', email: 'jane@acme.example', expectedAnnotation: 'create' },
    ], CTX, ACTOR);

    expect(summary.errors).toEqual([]);
    expect(summary.updated).toHaveLength(1);
    expect(summary.imported).toHaveLength(1);
    expect(contactInserts()[0]!.values).toMatchObject({ email: 'jane@acme.example' });
  });

  it('keys a link an earlier row just created by ORG, not partner-wide', async () => {
    // NOT a proof that a later row link-matches an earlier row's new link: the
    // two rows here are in DIFFERENT organizations, and the same triple
    // repeated under ONE organization is refused as an in-file duplicate
    // before any of this (`findDuplicateLinkKeys`), so no single file can
    // reach that path. The `contactByLink.set` in `applySnapshotWrite` is
    // therefore defensive — it keeps the map honest for the org-keyed reads
    // around it rather than serving a live case.
    stubState({ orgs: [{ id: ORG, name: 'Acme Co' }, { id: ORG_B, name: 'Beta Ltd' }] });
    const summary = await commitContactImport([
      { organizationId: ORG, name: 'Jane Ops', externalId: 'CT-9', externalSystem: 'datto_rmm' },
      // Same source id under ANOTHER customer: still its own contact, so the
      // second row must create rather than adopt the first row's contact.
      { organizationId: ORG_B, name: 'Jane Ops', externalId: 'CT-9', externalSystem: 'datto_rmm' },
    ], CTX, ACTOR);

    expect(summary.imported).toHaveLength(2);
    expect(summary.imported.map((i) => i.organizationId)).toEqual([ORG, ORG_B]);
    expect(summary.skipped).toEqual([]);
    expect(linkInserts()).toHaveLength(2);
  });

  it('records a service validation refusal under its OWN code, not as write-failed', async () => {
    // updateContact re-checks the site against the database and throws a
    // ContactValidationError when it does not belong to the org. Collapsing
    // that to `write-failed` + generic copy would hide an operator-fixable
    // row behind "check the server log".
    stubState({
      sites: [{ id: SITE, orgId: ORG, name: 'HQ' }],
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
      then: [[storedContact()], []], // getContact, then assertSiteInOrg finds nothing
    });
    const summary = await commitContactImport([{
      organizationId: ORG, site: 'HQ', name: 'Jane Ops', email: 'jane@acme.example',
      expectedAnnotation: 'email-match', expectedContactId: EXISTING,
    }], CTX, ACTOR);

    expect(summary.errors[0]).toMatchObject({ index: 0, code: 'site-not-in-org' });
    expect(summary.errors[0]!.error).toBe('Site does not belong to this organization');
    expect(summary.updated).toEqual([]);
  });

  it('names the external-id link when 23505 came from contact_external_links_uniq', async () => {
    stubState();
    stubWrites({
      failOn: () => Object.assign(
        new Error('duplicate key value violates unique constraint "contact_external_links_uniq"'
          + ' DETAIL: Key (org_id, system, external_id)=(..., datto_rmm, CT-9) already exists.'),
        { code: '23505', constraint_name: 'contact_external_links_uniq' },
      ),
    });
    const summary = await commitContactImport(
      [{ organizationId: ORG, name: 'Boom', externalId: 'CT-9', externalSystem: 'datto_rmm' }], CTX, ACTOR,
    );
    const entry = summary.errors[0]!;
    expect(entry.code).toBe('write-failed');
    expect(entry.error).toBe('This external id is already linked to another contact');
    expect(entry.error).not.toMatch(/DETAIL|contact_external_links_uniq|CT-9/);

    // Same copy when the driver dropped the constraint field and only the
    // message names it — the wrapper shapes differ between postgres.js and the
    // Drizzle error it arrives inside.
    stubState();
    stubWrites({
      failOn: () => Object.assign(
        new Error('duplicate key value violates unique constraint "contact_external_links_uniq"'),
        { code: '23505' },
      ),
    });
    const messageOnly = await commitContactImport([{ organizationId: ORG, name: 'Boom' }], CTX, ACTOR);
    expect(messageOnly.errors[0]!.error).toBe('This external id is already linked to another contact');
  });

  it('retries a row that lost a lock race and still lands it', async () => {
    // Each row's write opens its own top-level transaction from outside any
    // held context, which is exactly the shape retryOnTransientLockError
    // supports: the victim has fully rolled back, so the retry starts clean.
    stubState();
    let attempts = 0;
    stubWrites({
      failOn: () => {
        attempts += 1;
        return attempts === 1 ? Object.assign(new Error('deadlock detected'), { code: '40P01' }) : null;
      },
    });
    const summary = await commitContactImport([{ organizationId: ORG, name: 'Jane Ops' }], CTX, ACTOR);

    expect(summary.errors).toEqual([]);
    expect(summary.imported).toHaveLength(1);
    // Two attempts, one landed row.
    expect(contactInserts()).toHaveLength(2);
  });

  it('does not retry a write that failed for a non-transient reason', async () => {
    stubState();
    stubWrites({
      failOn: () => Object.assign(new Error('duplicate key value'), { code: '23505', constraint_name: 'contacts_pkey' }),
    });
    const summary = await commitContactImport([{ organizationId: ORG, name: 'Jane Ops' }], CTX, ACTOR);

    expect(summary.errors[0]).toMatchObject({ code: 'write-failed' });
    expect(summary.errors[0]!.error).toBe('This contact conflicts with one that already exists');
    expect(contactInserts()).toHaveLength(1);
  });

  it('refuses a MATCHED row driven onto a site the caller cannot reach', async () => {
    // Identity resolution must never outrank site confinement: a confined
    // caller acknowledging a match must still not be able to move that contact
    // onto a site they cannot see. Today the site check runs first, so this
    // guards a reordering rather than a live bug.
    stubState({
      sites: [{ id: BARRED_SITE, orgId: ORG, name: 'Depot' }],
      contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
    });
    const summary = await commitContactImport([{
      organizationId: ORG, site: 'Depot', name: 'Jane Ops', email: 'jane@acme.example',
      expectedAnnotation: 'email-match', expectedContactId: EXISTING,
    }], { partnerId: PARTNER, allowedSiteIds: [SITE] }, ACTOR);

    expect(summary.errors[0]).toMatchObject({ index: 0, code: 'row-conflict' });
    expect(summary.errors[0]!.error).toMatch(/site access/i);
    expect(summary.updated).toEqual([]);
    expect(updated.filter((u) => u.table === contacts)).toHaveLength(0);
  });

  it('refuses a pinned row whose match has vanished, even with no expectedAnnotation', async () => {
    // The pin alone is an acknowledgement of a specific contact. If nothing
    // matches any more, applying the row as a fresh create would silently
    // ignore the acknowledgement instead of asking for a new preview.
    stubState();
    const summary = await commitContactImport(
      [{ organizationId: ORG, name: 'Jane Ops', expectedContactId: EXISTING }], CTX, ACTOR,
    );

    expect(summary.errors[0]).toMatchObject({ index: 0, code: 'match-changed' });
    expect(summary.errors[0]!.error).toMatch(/no longer matches/);
    expect(summary.imported).toEqual([]);
    expect(inserted).toHaveLength(0);
  });

  it('always returns the four-bucket summary shape', async () => {
    stubState();
    const summary = await commitContactImport([], CTX, ACTOR);
    expect(summary).toEqual({ imported: [], updated: [], skipped: [], errors: [] });
  });
});

describe('commitContactImport — link-match modes', () => {
  const LINKED = {
    contacts: [{ id: EXISTING, orgId: ORG, siteId: null, name: 'Jane Ops', email: 'jane@acme.example' }],
    links: [{ contactId: EXISTING, orgId: ORG, system: 'datto_rmm', externalId: 'CT-9' }],
  };
  const LINKED_ROW: CommitContactRowInput = {
    organizationId: ORG, phone: '555-0100',
    externalId: 'CT-9', externalSystem: 'datto_rmm', expectedAnnotation: 'link-match',
  };

  it('skips a link-matched row by default', async () => {
    stubState(LINKED);
    const summary = await commitContactImport([LINKED_ROW], CTX, ACTOR);
    expect(summary.skipped).toEqual([
      { index: 0, organizationId: ORG, contactId: EXISTING, reason: 'already_linked' },
    ]);
    expect(summary.updated).toEqual([]);
    expect(updated).toHaveLength(0);
    expect(inserted).toHaveLength(0);
  });

  it('skips a link-matched row on an explicit mode: skip', async () => {
    stubState(LINKED);
    const summary = await commitContactImport([LINKED_ROW], CTX, ACTOR, { mode: 'skip' });
    expect(summary.skipped).toHaveLength(1);
    expect(summary.updated).toEqual([]);
    expect(updated).toHaveLength(0);
  });

  it('applies a link-matched row in update mode, writing ONLY the fields it carries', async () => {
    // Merge-never-clear is the ruling in ./types.ts: the stored name, email,
    // title and mobile must survive a row that mentions none of them. Asserting
    // the SET keys exactly is the only way to catch a patch that re-asserts a
    // value it merely read.
    stubState({
      ...LINKED,
      then: [[storedContact({ title: 'Controller', mobile: '555-0999' })], ...lockedReread()],
    });
    const summary = await commitContactImport([LINKED_ROW], CTX, ACTOR, { mode: 'update' });

    expect(summary.updated).toHaveLength(1);
    expect(summary.updated[0]).toMatchObject({ index: 0, organizationId: ORG, contactId: EXISTING });
    expect(summary.skipped).toEqual([]);
    const patch = updated.find((u) => u.table === contacts);
    expect(Object.keys(patch!.set).sort()).toEqual(['phone', 'updatedAt']);
  });

  it('does not re-insert the external link a link-matched row was identified BY', async () => {
    // The link row is how the row matched; inserting it again violates
    // contact_external_links_uniq and would fail an otherwise-good update.
    stubState({ ...LINKED, then: [[storedContact()], ...lockedReread()] });
    const summary = await commitContactImport([LINKED_ROW], CTX, ACTOR, { mode: 'update' });

    expect(summary.updated).toHaveLength(1);
    expect(summary.updated[0]).toMatchObject({ createdLink: false });
    expect(linkInserts()).toHaveLength(0);
  });

  it('leaves email-match acknowledgement rules untouched in update mode', async () => {
    // `mode` governs link-matches only: a fuzzy match still needs its echoed
    // acknowledgement, or update mode would become a way to auto-apply guesses.
    stubState({ contacts: LINKED.contacts });
    const summary = await commitContactImport(
      [{ organizationId: ORG, name: 'J. Ops', email: 'jane@acme.example' }], CTX, ACTOR, { mode: 'update' },
    );
    expect(summary.errors[0]).toMatchObject({ code: 'match-unconfirmed' });
    expect(summary.updated).toEqual([]);
  });
});
