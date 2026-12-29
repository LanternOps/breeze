import { describe, expect, it, vi, beforeEach } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const reportRecipientAddressMocks = vi.hoisted(() => ({
  guardContactAddressChange: vi.fn(async () => undefined),
  guardContactSeriesRecipientGrowth: vi.fn(async () => undefined),
  ContactReceivesScheduledReportsError: class ContactReceivesScheduledReportsError extends Error {},
}));
vi.mock('./reportRecipientAddress', () => reportRecipientAddressMocks);
vi.mock('../../db', () => ({ db: {} }));
vi.mock('../callerVerification/destinations', () => ({ recordDestinationChangeWithExecutor: vi.fn().mockResolvedValue(undefined) }));
const responsibilityMocks = vi.hoisted(() => ({
  syncLegacyContactRoles: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./responsibilities', () => responsibilityMocks);

import {
  ContactValidationError,
  countContacts,
  createContact,
  deleteContact,
  findContactScope,
  listContacts,
  updateContact,
} from './crud';
import type { ContactExecutor } from './compat';
import { contacts } from '../../db/schema/contacts';
import { organizations, sites } from '../../db/schema/orgs';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '1e1e1e1e-1111-4111-8111-111111111111';
const SITE = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const OTHER_CONTACT = '44444444-4444-4444-8444-444444444444';
const ACTOR = { userId: '55555555-5555-4555-8555-555555555555' };

const dialect = new PgDialect();
/** Compile a captured Drizzle condition so tests assert SQL, not object identity. */
function compile(condition: unknown): { sql: string; params: unknown[] } {
  const query = dialect.sqlToQuery(condition as never);
  return { sql: query.sql, params: query.params };
}

interface SelectCall {
  table: unknown;
  where?: unknown;
  /** Recorded window/order so paging is asserted, not assumed. */
  limit?: number;
  offset?: number;
  orderBy?: unknown[];
  /** The row-lock mode, when the statement took one (`.for(...)`). */
  lockMode?: string;
  /** Statement order across ALL four verbs, so lock-before-write is assertable. */
  seq: number;
}

interface Capture {
  selects: SelectCall[];
  inserts: Array<{ table: unknown; values: Record<string, unknown>; seq: number }>;
  updates: Array<{ table: unknown; set: Record<string, unknown>; where?: unknown; seq: number }>;
  deletes: Array<{ table: unknown; where?: unknown; seq: number }>;
}

/**
 * A settled select whose builder tail (`orderBy`/`limit`/`offset`) stays
 * chainable and records what it was handed.
 */
function thenable(rows: Array<Record<string, unknown>>, call: SelectCall) {
  const promise = Promise.resolve(rows) as Promise<unknown[]> & Record<string, unknown>;
  promise.limit = (n: number) => { call.limit = n; return thenable(rows.slice(0, n), call); };
  promise.offset = (n: number) => { call.offset = n; return thenable(rows, call); };
  promise.orderBy = (...args: unknown[]) => { call.orderBy = args; return thenable(rows, call); };
  promise.for = (mode: string) => { call.lockMode = mode; return thenable(rows, call); };
  return promise;
}

/**
 * Fake Drizzle executor. `selectRows` is a queue consumed in `.from()` order,
 * so a test seeds exactly the reads the code under test performs, in order.
 *
 * Read budget per operation, which the seeds below have to match exactly:
 *   assertSiteInOrg ........... 1 (sites)
 *   getContact ................ 1 (contacts)
 *   org / site pre-lock ....... 1 each (organizations, then sites)
 *   locked re-read ............ 1 (contacts) — after any pre-lock in updateContact
 *   site re-projection ........ 2 (the primary lookup, then compat's own re-read)
 *   billing re-projection ..... 1 (the billing-role lookup)
 */
function makeExec(
  selectRows: Array<Array<Record<string, unknown>>> = [],
  options: {
    updateError?: unknown;
    deleteRows?: Array<Record<string, unknown>>;
    /**
     * RETURNING rows for successive `contacts` UPDATEs, in order (the
     * demotion, then the patch). An exhausted queue falls back to the last
     * selected row merged with the SET.
     */
    updateReturns?: Array<Array<Record<string, unknown>>>;
  } = {},
) {
  const queue = [...selectRows];
  const updateQueue = [...(options.updateReturns ?? [])];
  const calls: Capture = { selects: [], inserts: [], updates: [], deletes: [] };
  let lastSelected: Record<string, unknown> | undefined;
  let generated = 0;
  let seq = 0;

  const exec = {
    select: () => ({
      from: (table: unknown) => {
        const rows = queue.shift() ?? [];
        const entry: SelectCall = { table, seq: (seq += 1) };
        calls.selects.push(entry);
        // Only a `contacts` read can be the row a later UPDATE returns merged;
        // a parent pre-lock read must not stand in for it.
        if (table === contacts) lastSelected = rows[0];
        return {
          where: (condition: unknown) => { entry.where = condition; return thenable(rows, entry); },
        };
      },
    }),
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        calls.inserts.push({ table, values, seq: (seq += 1) });
        generated += 1;
        const row = { id: `generated-${generated}`, ...values };
        return Object.assign(Promise.resolve([row]), { returning: () => Promise.resolve([row]) });
      },
    }),
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => {
        const entry = { table, set, seq: (seq += 1) } as Capture['updates'][number];
        calls.updates.push(entry);
        return {
          where: (condition: unknown) => {
            entry.where = condition;
            if (options.updateError !== undefined && table === contacts) {
              const rejected = Promise.reject(options.updateError);
              rejected.catch(() => {});
              return Object.assign(rejected, {
                returning: () => Promise.reject(options.updateError),
              });
            }
            const queued = table === contacts ? updateQueue.shift() : undefined;
            const rows = queued ?? [{ ...(lastSelected ?? {}), ...set }];
            return Object.assign(Promise.resolve(rows), { returning: () => Promise.resolve(rows) });
          },
        };
      },
    }),
    delete: (table: unknown) => ({
      where: (condition: unknown) => {
        calls.deletes.push({ table, where: condition, seq: (seq += 1) });
        // `deleteRows: []` is a DELETE that matched nothing — the row was
        // already gone when the statement ran. By default RETURNING yields the
        // stored row, as it would for a real DELETE of it.
        const rows = options.deleteRows ?? [{ ...(lastSelected ?? {}), id: 'deleted' }];
        return Object.assign(Promise.resolve(rows), { returning: () => Promise.resolve(rows) });
      },
    }),
  } as unknown as ContactExecutor;

  return { exec, calls };
}

/** `listContacts` requires a window; this one is the route's own default. */
const PAGE = { limit: 50, offset: 0 };

/** The org/site pre-locks a re-projection takes, plus the locked target re-read. */
function lockReads(calls: Capture) {
  return calls.selects.filter((s) => s.lockMode !== undefined);
}

/** The compat projection's writes into the legacy jsonb columns. */
function orgBlobWrites(calls: Capture) {
  return calls.updates.filter((u) => u.table === organizations).map((u) => u.set.billingContact);
}
function siteBlobWrites(calls: Capture) {
  return calls.updates.filter((u) => u.table === sites).map((u) => u.set.contact);
}
/** The billing re-projection's read: the last `contacts` select before the org blob write. */
function billingProjectionRead(calls: Capture) {
  const write = calls.updates.find((u) => u.table === organizations);
  if (!write) return undefined;
  return calls.selects.filter((s) => s.table === contacts && s.seq < write.seq).at(-1);
}

/** Org-level, primary AND the billing contact — the shape the #3258 backfill produced. */
const PRIMARY_ROW = {
  id: CONTACT,
  orgId: ORG,
  siteId: null,
  name: 'Jane Ops',
  email: 'jane@acme.example',
  phone: '555-0100',
  mobile: null,
  title: 'Controller',
  roles: ['billing'],
  isPrimary: true,
  notes: null,
};
/** The sweep's Dana: the org's primary contact, a technical one, NOT the billing contact. */
const DANA_ROW = { ...PRIMARY_ROW, name: 'Dana Tech', email: 'dana@acme.example', roles: ['technical'] };
/** An org-level contact that is neither primary nor billing. */
const PLAIN_ORG_ROW = { ...PRIMARY_ROW, roles: [], isPrimary: false };

beforeEach(() => vi.clearAllMocks());

describe('createContact', () => {
  it('inserts the trimmed row and returns it', async () => {
    const { exec, calls } = makeExec([]);
    const created = await createContact(exec, {
      createdVia: 'staff', orgId: ORG,
      name: '  Jane Ops  ',
      email: ' JANE@acme.example ',
      phone: '',
      roles: ['billing', 'technical'],
    }, ACTOR);

    expect(calls.inserts).toHaveLength(1);
    expect(calls.inserts[0]!.table).toBe(contacts);
    expect(calls.inserts[0]!.values).toMatchObject({
      orgId: ORG,
      siteId: null,
      name: 'Jane Ops',
      // Stored lower-cased so contacts_org_email_idx (org_id, lower(email)) and
      // the importer's email hint agree on one spelling.
      email: 'jane@acme.example',
      phone: null,
      roles: ['billing', 'technical'],
      isPrimary: false,
      createdBy: ACTOR.userId,
    });
    expect(created.id).toBe('generated-1');
  });

  it('refuses a contact with no identifying field, mirroring contacts_identifiable_chk', async () => {
    const { exec, calls } = makeExec([]);
    await expect(createContact(exec, { createdVia: 'staff', orgId: ORG, name: '   ', title: 'Nobody' }, ACTOR))
      .rejects.toMatchObject({ code: 'no-identifier' });
    await expect(createContact(exec, { createdVia: 'staff', orgId: ORG, title: 'Nobody' }, ACTOR))
      .rejects.toBeInstanceOf(ContactValidationError);
    expect(calls.inserts).toHaveLength(0);
  });

  it('accepts a mobile-only contact', async () => {
    const { exec, calls } = makeExec([]);
    await createContact(exec, { createdVia: 'staff', orgId: ORG, mobile: '555-0199' }, ACTOR);
    expect(calls.inserts[0]!.values).toMatchObject({ name: null, email: null, mobile: '555-0199' });
  });

  it('refuses a role outside the app vocabulary', async () => {
    const { exec, calls } = makeExec([]);
    await expect(createContact(exec, { createdVia: 'staff', orgId: ORG, name: 'Jane', roles: ['owner'] }, ACTOR))
      .rejects.toMatchObject({ code: 'invalid-role' });
    expect(calls.inserts).toHaveLength(0);
  });

  it('refuses a siteId that does not belong to the organization', async () => {
    // The site lookup finds nothing under this org.
    const { exec, calls } = makeExec([[]]);
    await expect(createContact(exec, { createdVia: 'staff', orgId: ORG, siteId: SITE, name: 'Jane' }, ACTOR))
      .rejects.toMatchObject({ code: 'site-not-in-org' });
    expect(calls.inserts).toHaveLength(0);
    // The lookup is org-scoped, so a cross-org site can never validate.
    const { sql, params } = compile(calls.selects[0]!.where);
    expect(sql).toContain('"org_id"');
    expect(params).toEqual([SITE, ORG]);
  });

  it('demotes the existing org primary but leaves billing_contact alone for a non-billing primary', async () => {
    // The sweep bug's CRUD half: making a technical contact primary re-pointed
    // organizations.billing_contact — the invoice recipient — at them.
    const { exec, calls } = makeExec([[]]);
    await createContact(exec, {
      createdVia: 'staff', orgId: ORG, name: 'Dana Tech', email: 'dana@acme.example', roles: ['technical'], isPrimary: true,
    }, ACTOR);

    const demotion = calls.updates.find((u) => u.table === contacts && u.set.isPrimary === false);
    expect(demotion, 'existing org-level primary must be demoted first').toBeDefined();
    const demoteSql = compile(demotion!.where).sql;
    expect(demoteSql).toContain('"site_id" is null');
    expect(demoteSql).toContain('"is_primary"');

    expect(orgBlobWrites(calls)).toEqual([]);
  });

  it('projects a new org-level billing contact into billing_contact via the billing-role lookup', async () => {
    const billing = { name: 'Bill Payer', email: 'bill@acme.example', phone: null };
    // The org pre-lock, then the billing re-projection read.
    const { exec, calls } = makeExec([[], [billing]]);
    await createContact(exec, { createdVia: 'staff', orgId: ORG, name: 'Bill Payer', email: 'bill@acme.example', roles: ['billing'] }, ACTOR);

    expect(orgBlobWrites(calls)).toEqual([billing]);
    const read = compile(billingProjectionRead(calls)!.where);
    expect(read.sql).toContain('EXISTS');
    expect(read.sql).toContain('"contact_roles"."role"');
    expect(read.sql).toContain('"contact_roles"."site_id" IS NULL');
    expect(read.sql).toContain('"contact_roles"."device_group_id" IS NULL');
    expect(read.sql).not.toContain('"is_primary"');
    // Parent-first: the org is locked before the INSERT.
    expect(lockReads(calls)[0]!.table).toBe(organizations);
    expect(lockReads(calls)[0]!.seq).toBeLessThan(calls.inserts[0]!.seq);
  });

  it('a site-level contact with the billing role does not feed billing_contact', async () => {
    const { exec, calls } = makeExec([[{ id: SITE }]]);
    await createContact(exec, { createdVia: 'staff', orgId: ORG, siteId: SITE, name: 'Site AP', roles: ['billing'] }, ACTOR);
    expect(orgBlobWrites(calls)).toEqual([]);
    expect(lockReads(calls)).toEqual([]);
  });

  it('re-projects billing_contact when the demoted primary was a billing contact', async () => {
    // Primacy is the first tiebreak among billing contacts, so demoting one can
    // change which of them invoices go to.
    const { exec, calls } = makeExec([[], [{ name: 'Carol AP', email: 'carol@acme.example', phone: null }]], {
      updateReturns: [[{ siteId: null, roles: ['billing'] }]],
    });
    await createContact(exec, { createdVia: 'staff', orgId: ORG, name: 'Dana Tech', roles: ['technical'], isPrimary: true }, ACTOR);
    expect(orgBlobWrites(calls)).toEqual([{ name: 'Carol AP', email: 'carol@acme.example', phone: null }]);
  });

  it('leaves the legacy jsonb alone for a non-primary contact', async () => {
    const { exec, calls } = makeExec([]);
    await createContact(exec, { createdVia: 'staff', orgId: ORG, name: 'Jane Ops' }, ACTOR);
    expect(orgBlobWrites(calls)).toEqual([]);
    expect(siteBlobWrites(calls)).toEqual([]);
  });

  it('projects a site-scoped primary into sites.contact, not billing_contact', async () => {
    const sitePrimary = { name: 'Sam Site', email: null, phone: '555-0111', mobile: null };
    // assertSiteInOrg, the org + site pre-locks, then reprojectScope's two reads.
    const { exec, calls } = makeExec([
      [{ id: SITE }],
      [], [],
      [sitePrimary],
      [{ id: CONTACT, ...sitePrimary }],
    ]);
    await createContact(exec, {
      createdVia: 'staff', orgId: ORG, siteId: SITE, name: 'Sam Site', phone: '555-0111', isPrimary: true,
    }, ACTOR);

    expect(siteBlobWrites(calls)).toEqual([{ name: 'Sam Site', email: null, phone: '555-0111' }]);
    expect(orgBlobWrites(calls)).toEqual([]);
  });

  // Review finding (fix round 2): the assertion above proves which jsonb column
  // is written, but NOT that the demotion predicate is scoped to the site — the
  // fake executor never applies a WHERE, so `primaryScopeWhere` could ignore
  // `siteId` entirely and both projection tests would still pass. Compiling the
  // predicate is the only way to see the difference between the two scopes.
  it('demotes within the SITE scope for a site-scoped primary, and the org scope otherwise', async () => {
    const sitePrimary = { name: 'Sam Site', email: null, phone: '555-0111', mobile: null };
    const site = makeExec([
      [{ id: SITE }], [], [], [sitePrimary], [{ id: CONTACT, ...sitePrimary }],
    ]);
    await createContact(site.exec, {
      createdVia: 'staff', orgId: ORG, siteId: SITE, name: 'Sam Site', phone: '555-0111', isPrimary: true,
    }, ACTOR);

    const siteDemotion = site.calls.updates.find(
      (u) => u.table === contacts && u.set.isPrimary === false,
    )!;
    const siteWhere = compile(siteDemotion.where);
    expect(siteWhere.sql).toContain('"site_id" =');
    expect(siteWhere.sql).not.toContain('"site_id" is null');
    // Both tenant keys are bound: a site-scoped demotion that dropped the site
    // parameter would clear the ORG-level primary instead.
    expect(siteWhere.params).toEqual([ORG, SITE, true]);

    const orgPrimary = { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100', mobile: null };
    const org = makeExec([[], [orgPrimary], [{ id: CONTACT, ...orgPrimary }]]);
    await createContact(org.exec, {
      createdVia: 'staff', orgId: ORG, name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100', isPrimary: true,
    }, ACTOR);

    const orgDemotion = org.calls.updates.find(
      (u) => u.table === contacts && u.set.isPrimary === false,
    )!;
    const orgWhere = compile(orgDemotion.where);
    expect(orgWhere.sql).toContain('"site_id" is null');
    expect(orgWhere.sql).not.toContain('"site_id" =');
    expect(orgWhere.params).toEqual([ORG, true]);
  });
});

describe('updateContact', () => {
  it('returns null for a contact outside the organization', async () => {
    const { exec, calls } = makeExec([[]]);
    expect(await updateContact(exec, OTHER_CONTACT, ORG, { name: 'Mallory' }, ACTOR)).toBeNull();
    expect(calls.updates).toHaveLength(0);
    const { params } = compile(calls.selects[0]!.where);
    expect(params).toEqual([OTHER_CONTACT, ORG]);
  });

  it('re-projects billing_contact when the billing contact is edited', async () => {
    const patched = { name: 'Jane Ops', email: 'ap@acme.example', phone: '555-0100' };
    // getContact, the org pre-lock, the target re-read UNDER that lock, the
    // pre-write "who is the recipient" read (an email change), then the
    // billing re-projection's read.
    const { exec, calls } = makeExec([
      [PRIMARY_ROW], [], [PRIMARY_ROW], [{ id: CONTACT }], [patched],
    ]);
    const updated = await updateContact(exec, CONTACT, ORG, { email: 'ap@acme.example' }, ACTOR);

    expect(updated).toMatchObject({ email: 'ap@acme.example' });
    expect(orgBlobWrites(calls)).toEqual([
      { name: 'Jane Ops', email: 'ap@acme.example', phone: '555-0100' },
    ]);
  });

  it('keeps the current recipient through a change to its own email', async () => {
    // A column written before it carried contactId finds its contact by email;
    // after this write that email no longer matches, so the contact that WAS the
    // recipient is carried into the re-projection explicitly.
    const { exec, calls } = makeExec([
      [PRIMARY_ROW], [], [PRIMARY_ROW], [{ id: CONTACT }], [{ name: 'Jane Ops', email: 'ap@acme.example', phone: null }],
    ]);
    await updateContact(exec, CONTACT, ORG, { email: 'ap@acme.example' }, ACTOR);
    const incumbent = compile(billingProjectionRead(calls)!.orderBy![1]);
    expect(incumbent.sql).toContain('"contacts"."id" = $1 OR');
    expect(incumbent.params[0]).toBe(CONTACT);
  });

  it('does not carry a billing contact that was NOT the recipient', async () => {
    const { exec, calls } = makeExec([
      [PRIMARY_ROW], [], [PRIMARY_ROW], [{ id: OTHER_CONTACT }], [{ name: 'Carol', email: 'carol@acme.example', phone: null }],
    ]);
    await updateContact(exec, CONTACT, ORG, { email: 'ap@acme.example' }, ACTOR);
    const incumbent = compile(billingProjectionRead(calls)!.orderBy![1]);
    expect(incumbent.sql).not.toContain('"contacts"."id" = $1 OR');
  });

  it('leaves billing_contact alone when the PRIMARY contact (not a billing contact) is edited', async () => {
    // The sweep bug through the Contacts list: editing Dana re-projected her
    // details into organizations.billing_contact because she was primary.
    const { exec, calls } = makeExec([[DANA_ROW], [], [DANA_ROW]]);
    await updateContact(exec, CONTACT, ORG, { email: 'dana.new@acme.example' }, ACTOR);
    expect(calls.updates.filter((u) => u.table === contacts)).toHaveLength(1);
    expect(orgBlobWrites(calls)).toEqual([]);
  });

  it('re-projects billing_contact when a contact gains the billing role', async () => {
    const { exec, calls } = makeExec([[PLAIN_ORG_ROW], [], [PLAIN_ORG_ROW], [{ name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100' }]]);
    await updateContact(exec, CONTACT, ORG, { roles: ['billing'] }, ACTOR);
    expect(orgBlobWrites(calls)).toEqual([{ name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100' }]);
  });

  it('re-projects billing_contact — to null, never to the primary — when the billing role is removed', async () => {
    const { exec, calls } = makeExec([[PRIMARY_ROW], [], [PRIMARY_ROW], []]);
    await updateContact(exec, CONTACT, ORG, { roles: [] }, ACTOR);
    expect(orgBlobWrites(calls)).toEqual([null]);
    expect(compile(billingProjectionRead(calls)!.where).sql).not.toContain('"is_primary"');
  });

  it('keeps billing_contact on the billing contact when only its primary flag is dropped', async () => {
    const billing = { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100' };
    const { exec, calls } = makeExec([[PRIMARY_ROW], [], [PRIMARY_ROW], [billing]]);
    await updateContact(exec, CONTACT, ORG, { isPrimary: false }, ACTOR);
    expect(orgBlobWrites(calls)).toEqual([billing]);
  });

  it('classifies the row from the LOCKED re-read — a concurrent billing grant is not missed', async () => {
    // The unlocked read says "no billing role"; by the time the org lock is
    // held another writer has granted it. Acting on the unlocked read would
    // commit an email change to THE billing contact without re-projecting it.
    const { exec, calls } = makeExec([
      [PLAIN_ORG_ROW], [], [{ isPrimary: false, siteId: null, roles: ['billing'] }],
      [{ id: OTHER_CONTACT }], // pre-write recipient read
      [{ name: 'Jane Ops', email: 'ap@acme.example', phone: '555-0100' }],
    ]);
    await updateContact(exec, CONTACT, ORG, { email: 'ap@acme.example' }, ACTOR);
    expect(orgBlobWrites(calls)).toEqual([{ name: 'Jane Ops', email: 'ap@acme.example', phone: '555-0100' }]);
  });

  it('re-projects BOTH columns when a primary billing contact moves from a site to the org', async () => {
    const moved = { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100' };
    const { exec, calls } = makeExec([
      [{ ...PRIMARY_ROW, siteId: SITE }], // getContact
      [], [],                             // parent pre-locks: org, then site
      [{ ...PRIMARY_ROW, siteId: SITE }], // the target, re-read under them
      [], [],                             // vacated site scope: no primary left
      [moved],                            // billing re-projection: it now feeds the org
    ]);
    await updateContact(exec, CONTACT, ORG, { siteId: null }, ACTOR);

    expect(siteBlobWrites(calls)).toEqual([null]);
    expect(orgBlobWrites(calls)).toEqual([
      { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100' },
    ]);
  });

  it('refuses a patch that would leave the merged row with no identifier', async () => {
    const { exec, calls } = makeExec([[{ ...PRIMARY_ROW, phone: null, mobile: null }]]);
    await expect(updateContact(exec, CONTACT, ORG, { name: null, email: null }, ACTOR))
      .rejects.toMatchObject({ code: 'no-identifier' });
    expect(calls.updates).toHaveLength(0);
  });
});

describe('parent-first locking around a primary re-projection', () => {
  // Deadlock pair (#3911 class): this module writes `contacts` and THEN
  // re-projects into organizations.billing_contact / sites.contact, while
  // compat.mergeBillingContact updates `organizations` first and the contact
  // row second. Two concurrent writers on one org hold each other's next lock.
  it('locks the organization before the contact UPDATE when a primary is edited', async () => {
    const patched = { name: 'Jane Ops', email: 'ap@acme.example', phone: '555-0100', mobile: null };
    // getContact, the org pre-lock, the locked re-read, then reprojectScope.
    const { exec, calls } = makeExec([
      [PRIMARY_ROW], [], [PRIMARY_ROW], [patched], [{ id: CONTACT, ...patched }],
    ]);
    await updateContact(exec, CONTACT, ORG, { email: 'ap@acme.example' }, ACTOR);

    // Parent first, then the target row itself — never the other way round.
    const locks = lockReads(calls);
    expect(locks.map((l) => l.table)).toEqual([organizations, contacts]);
    // NO KEY UPDATE, not UPDATE: the weakest mode that still conflicts with
    // compat's own UPDATE, so an FK's KEY SHARE from an unrelated child insert
    // stays compatible.
    expect(locks[0]!.lockMode).toBe('no key update');
    expect(compile(locks[0]!.where).params).toEqual([ORG]);

    const contactWrite = calls.updates.find((u) => u.table === contacts)!;
    expect(locks[0]!.seq).toBeLessThan(contactWrite.seq);
  });

  it('takes NO lock for a field-only patch on a non-primary SITE contact', async () => {
    // It can feed neither projection, so there is no cycle to order and no
    // reason to serialise unrelated writers on the org row.
    const { exec, calls } = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    await updateContact(exec, CONTACT, ORG, { phone: '222' }, ACTOR);
    expect(lockReads(calls)).toEqual([]);
  });

  it('locks the organization for any org-level contact, and re-projects nothing when it holds no billing role', async () => {
    // Whether it holds the billing role can only be decided under the lock
    // every billing-projection writer takes.
    const { exec, calls } = makeExec([[PLAIN_ORG_ROW], [], [PLAIN_ORG_ROW]]);
    await updateContact(exec, CONTACT, ORG, { phone: '222' }, ACTOR);
    expect(lockReads(calls).map((l) => l.table)).toEqual([organizations, contacts]);
    expect(orgBlobWrites(calls)).toEqual([]);
  });

  it('locks the organization before the site, and before the demotion write', async () => {
    const moved = { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100', mobile: null };
    const { exec, calls } = makeExec([
      [{ ...PRIMARY_ROW, siteId: null }], // getContact
      [{ id: SITE }],                     // assertSiteInOrg
      [], [],                             // org lock, then site lock
      [{ ...PRIMARY_ROW, siteId: null }], // the target, re-read under them
      [], [],                             // vacated org scope: no primary left
      [moved], [{ id: CONTACT, ...moved }],
    ]);
    await updateContact(exec, CONTACT, ORG, { siteId: SITE }, ACTOR);

    // org -> sites (id order) -> the contact row: one order for every writer.
    const locks = lockReads(calls);
    expect(locks.map((l) => l.table)).toEqual([organizations, sites, contacts]);
    expect(compile(locks[1]!.where).params).toEqual([SITE]);
    // The demotion is itself a contacts UPDATE, so it must come after all three.
    const firstContactWrite = calls.updates.find((u) => u.table === contacts)!;
    expect(locks[2]!.seq).toBeLessThan(firstContactWrite.seq);
  });

  it('locks before creating a primary contact', async () => {
    const primary = { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100', mobile: null };
    const { exec, calls } = makeExec([[], [primary], [{ id: CONTACT, ...primary }]]);
    await createContact(exec, {
      createdVia: 'staff', orgId: ORG, name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100', isPrimary: true,
    }, ACTOR);

    const locks = lockReads(calls);
    expect(locks.map((l) => l.table)).toEqual([organizations]);
    expect(locks[0]!.seq).toBeLessThan(calls.inserts[0]!.seq);
  });

  it('takes no lock creating a non-primary contact', async () => {
    const { exec, calls } = makeExec([]);
    await createContact(exec, { createdVia: 'staff', orgId: ORG, name: 'Jane Ops' }, ACTOR);
    expect(lockReads(calls)).toEqual([]);
  });

  it('locks before deleting an org-level contact, and not a plain site contact', async () => {
    const { exec, calls } = makeExec([[PRIMARY_ROW], [], []]);
    await deleteContact(exec, CONTACT, ORG, ACTOR);
    const locks = lockReads(calls);
    expect(locks.map((l) => l.table)).toEqual([organizations]);
    expect(locks[0]!.seq).toBeLessThan(calls.deletes[0]!.seq);

    const plain = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    await deleteContact(plain.exec, CONTACT, ORG, ACTOR);
    expect(lockReads(plain.calls)).toEqual([]);
  });
});

describe('the target row is re-read UNDER the lock before anything is projected', () => {
  // Review finding (fix round 2): `getContact` is an UNLOCKED read, so every
  // decision derived from it — which scope loses a primary, which gains one —
  // was a guess until the row was re-read under the parent locks. A DELETE
  // landing in that window left the patch UPDATE matching nothing (the route
  // maps the resulting undefined to a 404) while the demotion and the
  // re-projection had ALREADY run, and the enclosing request transaction
  // committed both: the organization lost its billing_contact because of a
  // call that reported failure.
  it('returns null WITHOUT demoting or re-projecting when the row is gone under the lock', async () => {
    const { exec, calls } = makeExec([
      [{ ...PRIMARY_ROW, isPrimary: false }], // getContact: a plain contact...
      [],                                     // the org pre-lock
      [],                                     // ...which is GONE by the time it is locked
    ]);

    expect(await updateContact(exec, CONTACT, ORG, { isPrimary: true }, ACTOR)).toBeNull();

    // No demotion of the incumbent primary, no patch UPDATE, and no jsonb write.
    expect(calls.updates).toEqual([]);
    expect(orgBlobWrites(calls)).toEqual([]);
    expect(siteBlobWrites(calls)).toEqual([]);
  });

  it('takes the re-read as a NO KEY UPDATE lock on the target, after the parents', async () => {
    const { exec, calls } = makeExec([
      [{ ...PRIMARY_ROW, isPrimary: false }], [], [],
    ]);
    await updateContact(exec, CONTACT, ORG, { isPrimary: true }, ACTOR);

    const locks = lockReads(calls);
    expect(locks.map((l) => l.table)).toEqual([organizations, contacts]);
    expect(locks[1]!.lockMode).toBe('no key update');
    // Bound by (id, org_id) — a contact from another tenant is not "the target".
    expect(compile(locks[1]!.where).params).toEqual([CONTACT, ORG]);
  });

  it('re-derives the scopes from the LOCKED row when a concurrent patch moved it', async () => {
    // The other shape of the same window: between `getContact` and the lock, a
    // concurrent patch moved this primary onto a site. Acting on the stale read
    // would re-project the ORG scope — the one the row no longer occupies —
    // and leave sites.contact stale.
    const sitePrimary = { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100', mobile: null };
    const { exec, calls } = makeExec([
      [PRIMARY_ROW],                              // getContact: org-level primary
      [],                                         // org pre-lock (the stale scope set)
      [{ isPrimary: true, siteId: SITE }],        // locked: it is on a SITE now
      [], [],                                     // the re-lock: org again, then the site
      [sitePrimary], [{ id: CONTACT, ...sitePrimary }],
    ]);
    await updateContact(exec, CONTACT, ORG, { title: 'CFO' }, ACTOR);

    expect(siteBlobWrites(calls)).toEqual([
      { name: 'Jane Ops', email: 'jane@acme.example', phone: '555-0100' },
    ]);
    expect(orgBlobWrites(calls)).toEqual([]);
    // The second lock pass re-takes the organization BEFORE the newly-named
    // site, so the parent-first order that closes #3911 survives the recompute.
    expect(lockReads(calls).map((l) => l.table)).toEqual([
      organizations, contacts, organizations, sites,
    ]);
  });

  it('deleteContact returns null and re-projects nothing when the DELETE removed no row', async () => {
    // Same window on the delete path: `existing` came from an unlocked read, so
    // clearing billing_contact on the strength of a delete this call did not
    // perform would commit a projection change with no row change behind it.
    const { exec, calls } = makeExec([[PRIMARY_ROW], []], { deleteRows: [] });

    expect(await deleteContact(exec, CONTACT, ORG, ACTOR)).toBeNull();
    expect(calls.deletes).toHaveLength(1);
    expect(orgBlobWrites(calls)).toEqual([]);
    expect(siteBlobWrites(calls)).toEqual([]);
  });
});

describe('updateContact and the scheduled-report recipient rule', () => {
  it('checks an address change, with the caller authority, before any write', async () => {
    const { exec, calls } = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    const authority = { auth: { user: { id: 'editor' } } as never, permissions: undefined };
    reportRecipientAddressMocks.guardContactAddressChange.mockImplementationOnce(async () => {
      expect(calls.updates).toHaveLength(0);
    });
    await updateContact(exec, CONTACT, ORG, { email: 'New@Example.test' }, { ...ACTOR, reportRecipientAuthority: authority });

    expect(reportRecipientAddressMocks.guardContactAddressChange).toHaveBeenCalledWith(exec, {
      orgId: ORG, contactId: CONTACT, nextEmail: 'new@example.test', authority,
    });
  });

  it('a refusal stops the write', async () => {
    const { exec, calls } = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    reportRecipientAddressMocks.guardContactAddressChange.mockRejectedValueOnce(new Error('refused'));
    await expect(updateContact(exec, CONTACT, ORG, { email: 'new@example.test' }, ACTOR)).rejects.toThrow('refused');
    expect(calls.updates).toHaveLength(0);
  });

  it('a patch that leaves the address alone is not checked', async () => {
    const { exec } = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    reportRecipientAddressMocks.guardContactAddressChange.mockClear();
    await updateContact(exec, CONTACT, ORG, { phone: '222' }, ACTOR);
    expect(reportRecipientAddressMocks.guardContactAddressChange).not.toHaveBeenCalled();
  });
});

describe('contact writes that can make the contact a series report recipient', () => {
  const authority = { auth: { user: { id: 'editor' } } as never, permissions: undefined };

  it('createContact checks the planned contact, with the caller authority, before any write', async () => {
    const { exec, calls } = makeExec([]);
    reportRecipientAddressMocks.guardContactSeriesRecipientGrowth.mockImplementationOnce(async () => {
      expect(calls.inserts).toHaveLength(0);
      expect(calls.updates).toHaveLength(0);
    });
    await createContact(exec, {
      createdVia: 'staff', orgId: ORG, name: 'Jane', email: ' Jane@Acme.example ', roles: ['billing'], isPrimary: true,
    }, { ...ACTOR, reportRecipientAuthority: authority });

    expect(reportRecipientAddressMocks.guardContactSeriesRecipientGrowth).toHaveBeenCalledWith(exec, {
      orgId: ORG,
      contactId: null,
      planned: { siteId: null, isPrimary: true, roles: ['billing'], email: 'jane@acme.example' },
      authority,
      selfProvisionedAddress: false,
    });
  });

  it('a refusal on create stops every write, the incumbent primary demotion included', async () => {
    const { exec, calls } = makeExec([]);
    reportRecipientAddressMocks.guardContactSeriesRecipientGrowth.mockRejectedValueOnce(new Error('refused'));
    await expect(createContact(exec, {
      createdVia: 'staff', orgId: ORG, name: 'Jane', email: 'jane@acme.example', isPrimary: true,
    }, ACTOR)).rejects.toThrow('refused');
    expect(calls.inserts).toHaveLength(0);
    expect(calls.updates).toHaveLength(0);
  });


  it('updateContact checks a primary claim on the locked row before any write', async () => {
    const { exec, calls } = makeExec([
      [PLAIN_ORG_ROW],
      [],
      [{ isPrimary: false, siteId: null, roles: ['technical'], email: 'jane@acme.example' }],
    ]);
    reportRecipientAddressMocks.guardContactSeriesRecipientGrowth.mockImplementationOnce(async () => {
      expect(calls.updates).toHaveLength(0);
    });
    await updateContact(exec, CONTACT, ORG, { isPrimary: true }, { ...ACTOR, reportRecipientAuthority: authority });

    // A primary claim alone leaves the roles where they are (roles: null).
    expect(reportRecipientAddressMocks.guardContactSeriesRecipientGrowth).toHaveBeenCalledWith(exec, {
      orgId: ORG,
      contactId: CONTACT,
      planned: { siteId: null, isPrimary: true, roles: null, previousSiteId: null, email: 'jane@acme.example' },
      authority,
      selfProvisionedAddress: false,
    });
  });

  it('updateContact checks a role grant and a move to the organization level with the patched values', async () => {
    const { exec } = makeExec([
      [{ ...PLAIN_ORG_ROW, siteId: SITE }],
      [],
      [{ isPrimary: false, siteId: SITE, roles: [], email: 'jane@acme.example' }],
    ]);
    await updateContact(exec, CONTACT, ORG, { roles: ['billing'], siteId: null }, ACTOR);

    expect(reportRecipientAddressMocks.guardContactSeriesRecipientGrowth).toHaveBeenCalledWith(exec, expect.objectContaining({
      contactId: CONTACT,
      planned: { siteId: null, isPrimary: false, roles: ['billing'], previousSiteId: SITE, email: 'jane@acme.example' },
    }));
  });

  it('updateContact checks a roles-only edit of a site-pinned contact on the row read under the organization lock', async () => {
    // Unlocked read: pinned to SITE, not primary. Under the lock the row reads
    // as moved to the organization level by an edit that committed meanwhile.
    const { exec, calls } = makeExec([
      [{ ...PLAIN_ORG_ROW, siteId: SITE }],
      [],
      [{ isPrimary: false, siteId: null, roles: [], email: 'jane@acme.example' }],
    ]);
    await updateContact(exec, CONTACT, ORG, { roles: ['billing'] }, ACTOR);

    expect(lockReads(calls).map((s) => s.table)).toEqual([organizations, contacts]);
    expect(reportRecipientAddressMocks.guardContactSeriesRecipientGrowth).toHaveBeenCalledWith(exec, expect.objectContaining({
      contactId: CONTACT,
      planned: expect.objectContaining({ siteId: null, roles: ['billing'] }),
    }));
  });

  it('a refusal on update stops every write', async () => {
    const { exec, calls } = makeExec([
      [PLAIN_ORG_ROW],
      [],
      [{ isPrimary: false, siteId: null, roles: [] }],
    ]);
    reportRecipientAddressMocks.guardContactSeriesRecipientGrowth.mockRejectedValueOnce(new Error('refused'));
    await expect(updateContact(exec, CONTACT, ORG, { isPrimary: true }, ACTOR)).rejects.toThrow('refused');
    expect(calls.updates).toHaveLength(0);
  });

  it('an address change paired with a primary claim is refused by the series check before the address check re-stamps any report', async () => {
    const { exec, calls } = makeExec([
      [PLAIN_ORG_ROW],
      [],
      [{ isPrimary: false, siteId: null, roles: [] }],
    ]);
    reportRecipientAddressMocks.guardContactAddressChange.mockClear();
    reportRecipientAddressMocks.guardContactSeriesRecipientGrowth.mockRejectedValueOnce(new Error('refused'));
    await expect(
      updateContact(exec, CONTACT, ORG, { email: 'new@acme.example', isPrimary: true }, ACTOR),
    ).rejects.toThrow('refused');
    expect(reportRecipientAddressMocks.guardContactAddressChange).not.toHaveBeenCalled();
    expect(calls.updates).toHaveLength(0);
  });

  it('a login provisioning its own contact from a verified sign-in reaches the series check marked as such', async () => {
    // The guard exempts only the portal role for this marker (its own tests);
    // the contact service never skips the check.
    const actor = { userId: null, seriesRecipientGrowth: 'login_self_provisioned_address' as const };
    const created = makeExec([]);
    await createContact(created.exec, {
      createdVia: 'portal', orgId: ORG, email: 'jane@acme.example', roles: ['portal'],
    }, actor);
    expect(reportRecipientAddressMocks.guardContactSeriesRecipientGrowth).toHaveBeenLastCalledWith(
      created.exec, expect.objectContaining({ selfProvisionedAddress: true, authority: undefined }),
    );
    const updated = makeExec([[PLAIN_ORG_ROW], [], [{ isPrimary: false, siteId: null, roles: [], email: 'jane@acme.example' }]]);
    await updateContact(updated.exec, CONTACT, ORG, { roles: ['portal'] }, actor);
    expect(reportRecipientAddressMocks.guardContactSeriesRecipientGrowth).toHaveBeenLastCalledWith(
      updated.exec, expect.objectContaining({ selfProvisionedAddress: true, authority: undefined }),
    );
    expect(created.calls.inserts).toHaveLength(1);
  });

  it('a patch that leaves roles, the primary flag and the site alone is not checked', async () => {
    const { exec } = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    await updateContact(exec, CONTACT, ORG, { phone: '222', email: 'x@acme.example' }, ACTOR);
    expect(reportRecipientAddressMocks.guardContactSeriesRecipientGrowth).not.toHaveBeenCalled();
  });
});

describe('contact writes that change whom a report series rule names', () => {
  const authority = { auth: { user: { id: 'editor' } } as never, permissions: undefined };
  const guard = reportRecipientAddressMocks.guardContactSeriesRecipientGrowth;

  it('updateContact checks a promotion to org primary, against the locked row, before any write', async () => {
    const { exec, calls } = makeExec([
      [PLAIN_ORG_ROW],                                                        // getContact
      [],                                                                     // org pre-lock
      [{ isPrimary: false, siteId: null, roles: [], email: 'locked@acme.example' }], // locked re-read
    ]);
    guard.mockImplementationOnce(async () => {
      expect(calls.updates).toHaveLength(0);
    });
    await updateContact(exec, CONTACT, ORG, { isPrimary: true }, { ...ACTOR, reportRecipientAuthority: authority });

    expect(guard).toHaveBeenCalledWith(exec, {
      orgId: ORG,
      contactId: CONTACT,
      planned: { siteId: null, isPrimary: true, roles: null, previousSiteId: null, email: 'locked@acme.example' },
      authority,
      selfProvisionedAddress: false,
    });
  });

  it('updateContact checks a role change on an org-level contact with the roles it will hold there', async () => {
    const { exec } = makeExec([
      [PLAIN_ORG_ROW], [], [{ isPrimary: false, siteId: null, roles: [], email: 'jane@acme.example' }],
    ]);
    await updateContact(exec, CONTACT, ORG, { roles: ['billing'], email: 'New@Acme.example' }, ACTOR);

    expect(guard).toHaveBeenCalledWith(exec, {
      orgId: ORG,
      contactId: CONTACT,
      planned: {
        siteId: null, isPrimary: false, roles: ['billing'], previousSiteId: null, email: 'new@acme.example',
      },
      authority: undefined,
      selfProvisionedAddress: false,
    });
  });

  it('updateContact: a pin to a site hands the guard the new pin', async () => {
    const { exec } = makeExec([
      [{ ...PLAIN_ORG_ROW, roles: ['billing'] }],                               // getContact
      [{ id: SITE }],                                                           // assertSiteInOrg
      [],                                                                       // org pre-lock
      [{ isPrimary: false, siteId: null, roles: ['billing'], email: 'jane@acme.example' }],
    ]);
    await updateContact(exec, CONTACT, ORG, { siteId: SITE }, ACTOR);

    expect(guard).toHaveBeenCalledWith(exec, expect.objectContaining({
      planned: { siteId: SITE, isPrimary: false, roles: ['billing'], previousSiteId: null, email: 'jane@acme.example' },
    }));
  });

  it('updateContact: a refusal stops the write', async () => {
    const { exec, calls } = makeExec([
      [PLAIN_ORG_ROW], [], [{ isPrimary: false, siteId: null, roles: [], email: 'jane@acme.example' }],
    ]);
    guard.mockRejectedValueOnce(new Error('refused'));
    await expect(updateContact(exec, CONTACT, ORG, { isPrimary: true }, ACTOR)).rejects.toThrow('refused');
    expect(calls.updates).toHaveLength(0);
  });

  it('updateContact: a patch that touches neither primary, roles nor site is not checked', async () => {
    const { exec } = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    await updateContact(exec, CONTACT, ORG, { phone: '222' }, ACTOR);
    expect(guard).not.toHaveBeenCalled();
  });

  it('createContact checks a new org primary after the org lock and before any write', async () => {
    const { exec, calls } = makeExec([]);
    guard.mockImplementationOnce(async () => {
      // Organization first, then (inside the guard) any report row.
      expect(lockReads(calls).map((l) => l.table)).toEqual([organizations]);
      expect(calls.updates).toHaveLength(0);
      expect(calls.inserts).toHaveLength(0);
    });
    await createContact(exec, {
      createdVia: 'staff', orgId: ORG, name: 'Dana Tech', email: 'Dana@Acme.example', roles: ['technical'], isPrimary: true,
    }, { ...ACTOR, reportRecipientAuthority: authority });

    expect(guard).toHaveBeenCalledWith(exec, {
      orgId: ORG,
      contactId: null,
      planned: { siteId: null, isPrimary: true, roles: ['technical'], email: 'dana@acme.example' },
      authority,
      selfProvisionedAddress: false,
    });
  });

  it('updateContact: an un-pin hands the guard the pin it leaves', async () => {
    const { exec } = makeExec([
      [{ ...PLAIN_ORG_ROW, siteId: SITE, roles: ['billing'] }],                  // getContact
      [],                                                                       // org pre-lock
      [{ isPrimary: false, siteId: SITE, roles: ['billing'], email: 'jane@acme.example' }],
    ]);
    await updateContact(exec, CONTACT, ORG, { siteId: null }, ACTOR);

    expect(guard).toHaveBeenCalledWith(exec, expect.objectContaining({
      planned: { siteId: null, isPrimary: false, roles: ['billing'], previousSiteId: SITE, email: 'jane@acme.example' },
    }));
  });

  it('passes a self-enrolling login through as such, and nothing else does', async () => {
    const { exec } = makeExec([]);
    await createContact(exec, {
      createdVia: 'portal', orgId: ORG, email: 'person@acme.example', roles: ['portal'],
    }, { userId: null, seriesRecipientGrowth: 'login_self_provisioned_address' });
    expect(guard).toHaveBeenLastCalledWith(exec, expect.objectContaining({ selfProvisionedAddress: true, authority: undefined }));

    await createContact(exec, {
      createdVia: 'portal', orgId: ORG, email: 'person@acme.example', roles: ['portal'],
    }, { userId: null });
    expect(guard).toHaveBeenLastCalledWith(exec, expect.objectContaining({ selfProvisionedAddress: false }));
  });

  it('createContact: a refusal stops the insert', async () => {
    const { exec, calls } = makeExec([]);
    guard.mockRejectedValueOnce(new Error('refused'));
    await expect(createContact(exec, {
      createdVia: 'staff', orgId: ORG, name: 'Bill Payer', email: 'bill@acme.example', roles: ['billing'],
    }, ACTOR)).rejects.toThrow('refused');
    expect(calls.inserts).toHaveLength(0);
    expect(calls.updates).toHaveLength(0);
  });


  it('createContact: a site contact hands the guard its site', async () => {
    const { exec } = makeExec([[{ id: SITE }]]);
    await createContact(exec, {
      createdVia: 'staff', orgId: ORG, siteId: SITE, name: 'Site AP', email: 'ap@acme.example', roles: ['billing'],
    }, ACTOR);
    expect(guard).toHaveBeenCalledWith(exec, expect.objectContaining({
      planned: { siteId: SITE, isPrimary: false, roles: ['billing'], email: 'ap@acme.example' },
    }));
  });
});

describe('updateContact writes only what the patch names', () => {
  it('SETs exactly the patched column plus updated_at', async () => {
    // Writing every identifier back on every PATCH makes two concurrent
    // disjoint patches overwrite each other.
    const { exec, calls } = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    await updateContact(exec, CONTACT, ORG, { phone: '222' }, ACTOR);

    const write = calls.updates.find((u) => u.table === contacts)!;
    expect(Object.keys(write.set).sort()).toEqual(['phone', 'updatedAt']);
    expect(write.set.phone).toBe('222');
  });

  it('does not write siteId or isPrimary unless the patch names them', async () => {
    const { exec, calls } = makeExec([[{ ...PRIMARY_ROW, isPrimary: false, siteId: SITE }]]);
    await updateContact(exec, CONTACT, ORG, { title: 'CFO', notes: null }, ACTOR);
    const write = calls.updates.find((u) => u.table === contacts)!;
    expect(Object.keys(write.set).sort()).toEqual(['notes', 'title', 'updatedAt']);
  });

  it('re-scopes canonical responsibilities when a legacy siteId-only patch re-pins the contact', async () => {
    const stored = { ...PLAIN_ORG_ROW, siteId: null, isPrimary: false, roles: ['admin'] };
    const updated = { ...stored, siteId: SITE };
    const { exec } = makeExec([
      [stored],          // getContact
      [{ id: SITE }],    // assertSiteInOrg
      [],                // organization pre-lock
      [stored],          // locked target re-read
    ], { updateReturns: [[updated]] });
    await updateContact(exec, CONTACT, ORG, { siteId: SITE }, ACTOR);
    // legacy re-pin: the adapter re-derives scope from the new pin (spec §7.4/§8.3)
    expect(responsibilityMocks.syncLegacyContactRoles).toHaveBeenCalledWith(expect.anything(), {
      contactId: CONTACT, orgId: ORG, siteId: SITE, previousSiteId: null, roles: ['admin'],
    });
  });

  it('passes the previous pin to the adapter when a legacy siteId patch un-pins the contact', async () => {
    const stored = { ...PLAIN_ORG_ROW, siteId: SITE, isPrimary: false, roles: ['billing'] };
    const updated = { ...stored, siteId: null };
    const { exec } = makeExec([
      [stored],          // getContact
      [],                // organization pre-lock
      [stored],          // locked target re-read
    ], { updateReturns: [[updated]] });
    await updateContact(exec, CONTACT, ORG, { siteId: null }, ACTOR);
    expect(responsibilityMocks.syncLegacyContactRoles).toHaveBeenCalledWith(expect.anything(), {
      contactId: CONTACT, orgId: ORG, siteId: null, previousSiteId: SITE, roles: ['billing'],
    });
  });

  it('adapts an explicit roles patch into the canonical responsibility set using the resulting site pin', async () => {
    const updated = { ...PLAIN_ORG_ROW, siteId: SITE, roles: ['admin'] };
    // getContact, then the organization lock and the re-read under it.
    const { exec } = makeExec([
      [{ ...PLAIN_ORG_ROW, siteId: SITE }],
      [],
      [{ isPrimary: false, siteId: SITE, roles: [], email: PLAIN_ORG_ROW.email }],
    ], { updateReturns: [[updated]] });
    await updateContact(exec, CONTACT, ORG, { roles: ['admin'] }, ACTOR);
    expect(responsibilityMocks.syncLegacyContactRoles).toHaveBeenCalledWith(
      exec,
      { contactId: CONTACT, orgId: ORG, siteId: SITE, previousSiteId: SITE, roles: ['admin'] },
    );
  });

  it('still writes an explicit null, which is a real clear', async () => {
    const { exec, calls } = makeExec([[{ ...PLAIN_ORG_ROW, siteId: SITE }]]);
    await updateContact(exec, CONTACT, ORG, { email: null }, ACTOR);
    const write = calls.updates.find((u) => u.table === contacts)!;
    expect(write.set).toMatchObject({ email: null });
    expect(Object.keys(write.set).sort()).toEqual(['email', 'updatedAt']);
  });

  it('maps the identifiable CHECK violation to the same no-identifier refusal', async () => {
    // The in-process pre-check reads the STORED row, so a concurrent patch that
    // cleared the other identifier between the read and the write lands as
    // 23514 — which must be the caller's 400, not an uncaught 500.
    const { exec } = makeExec(
      [[{ ...PLAIN_ORG_ROW, siteId: SITE, phone: null, mobile: null }]],
      { updateError: Object.assign(new Error('violates check constraint'), { code: '23514' }) },
    );
    await expect(updateContact(exec, CONTACT, ORG, { name: null }, ACTOR))
      .rejects.toMatchObject({ code: 'no-identifier' });
  });

  it('lets an unrelated database error propagate', async () => {
    const { exec } = makeExec(
      [[{ ...PLAIN_ORG_ROW, siteId: SITE }]],
      { updateError: Object.assign(new Error('deadlock detected'), { code: '40P01' }) },
    );
    await expect(updateContact(exec, CONTACT, ORG, { phone: '222' }, ACTOR))
      .rejects.toMatchObject({ code: '40P01' });
  });
});

describe('deleteContact', () => {
  it('deletes the row and re-projects billing_contact when it was the billing contact', async () => {
    // getContact, the org pre-lock, then the billing re-projection: nobody
    // else holds the role.
    const { exec, calls } = makeExec([[PRIMARY_ROW], [], []]);
    const deleted = await deleteContact(exec, CONTACT, ORG, ACTOR);

    expect(deleted).toMatchObject({ id: CONTACT });
    expect(calls.deletes).toHaveLength(1);
    expect(calls.deletes[0]!.table).toBe(contacts);
    expect(compile(calls.deletes[0]!.where).params).toEqual([CONTACT, ORG]);
    expect(orgBlobWrites(calls)).toEqual([null]);
  });

  it('leaves billing_contact alone when the deleted contact was the primary but not a billing contact', async () => {
    const { exec, calls } = makeExec([[DANA_ROW], []]);
    await deleteContact(exec, CONTACT, ORG, ACTOR);
    expect(calls.deletes).toHaveLength(1);
    expect(orgBlobWrites(calls)).toEqual([]);
  });

  it('classifies from the row the DELETE removed, not the unlocked read', async () => {
    // The unlocked read says "no billing role"; the row actually deleted holds
    // it (granted concurrently). Its removal must re-project.
    const { exec, calls } = makeExec([[PLAIN_ORG_ROW], [], []], {
      deleteRows: [{ id: CONTACT, siteId: null, isPrimary: false, roles: ['billing'] }],
    });
    await deleteContact(exec, CONTACT, ORG, ACTOR);
    expect(orgBlobWrites(calls)).toEqual([null]);
  });

  it('returns null when the contact is not in the organization', async () => {
    const { exec, calls } = makeExec([[]]);
    expect(await deleteContact(exec, CONTACT, OTHER_ORG, ACTOR)).toBeNull();
    expect(calls.deletes).toHaveLength(0);
  });
});

describe('listContacts site confinement and paging', () => {
  it('intersects with the caller site allowlist while keeping org-level contacts', async () => {
    // RLS on `contacts` is the ORG axis only, so this WHERE clause IS the site
    // boundary for a sub-org-restricted user.
    const { exec, calls } = makeExec([[]]);
    await listContacts(exec, ORG, { allowedSiteIds: [SITE] }, PAGE);
    const { sql, params } = compile(calls.selects[0]!.where);
    expect(sql).toContain('"site_id" is null');
    expect(sql).toContain(' in ');
    expect(params).toEqual([ORG, SITE]);
  });

  it('leaves ONLY org-level contacts when the allowlist is empty', async () => {
    const { exec, calls } = makeExec([[]]);
    await listContacts(exec, ORG, { allowedSiteIds: [] }, PAGE);
    const { sql, params } = compile(calls.selects[0]!.where);
    expect(sql).toContain('"site_id" is null');
    // An empty allowlist must never degrade into "no site filter".
    expect(sql).not.toContain(' in ');
    expect(params).toEqual([ORG]);
  });

  it('applies no site clause at all when the caller is unrestricted', async () => {
    const { exec, calls } = makeExec([[]]);
    await listContacts(exec, ORG, {}, PAGE);
    expect(compile(calls.selects[0]!.where).sql).not.toContain('"site_id"');
  });

  it('narrows an explicit siteId filter AND the allowlist together', async () => {
    const { exec, calls } = makeExec([[]]);
    await listContacts(exec, ORG, { siteId: SITE, allowedSiteIds: [SITE] }, PAGE);
    const { params } = compile(calls.selects[0]!.where);
    expect(params).toEqual([ORG, SITE, SITE]);
  });

  it('takes the requested window and breaks ties on the primary key', async () => {
    const { exec, calls } = makeExec([[PRIMARY_ROW]]);
    await listContacts(exec, ORG, {}, { limit: 25, offset: 50 });
    expect(calls.selects[0]!.limit).toBe(25);
    expect(calls.selects[0]!.offset).toBe(50);
    // name + createdAt alone is not a total order — two contacts can share
    // both (created_at defaults to the TRANSACTION timestamp, so a seed or a
    // bulk import gives every row a byte-identical value), and a non-total
    // order silently drops and repeats rows across pages.
    const order = calls.selects[0]!.orderBy!;
    expect(order).toHaveLength(3);
    expect(compile(order[2]).sql).toContain('"id"');
  });
});

describe('countContacts', () => {
  it('counts against the SAME predicate the list uses', async () => {
    const { exec: countExec, calls: countCalls } = makeExec([[{ count: '137' }]]);
    const filters = { role: 'billing', allowedSiteIds: [SITE] };
    const total = await countContacts(countExec, ORG, filters);
    // Postgres count(*) arrives as a bigint string over the wire.
    expect(total).toBe(137);

    const { exec: listExec, calls: listCalls } = makeExec([[]]);
    await listContacts(listExec, ORG, filters, PAGE);
    expect(compile(countCalls.selects[0]!.where)).toEqual(compile(listCalls.selects[0]!.where));
  });

  it('reads an empty result as zero', async () => {
    const { exec } = makeExec([[]]);
    expect(await countContacts(exec, ORG, {})).toBe(0);
  });
});

describe('findContactScope', () => {
  it('returns the org AND the site pin, so the route can gate the site axis', async () => {
    const { exec, calls } = makeExec([[{ orgId: ORG, siteId: SITE }]]);
    expect(await findContactScope(exec, CONTACT)).toEqual({ orgId: ORG, siteId: SITE });
    expect(compile(calls.selects[0]!.where).params).toEqual([CONTACT]);
  });

  it('returns null when the contact is not visible', async () => {
    const { exec } = makeExec([[]]);
    expect(await findContactScope(exec, CONTACT)).toBeNull();
  });
});

describe('listContacts', () => {
  it('scopes to the organization', async () => {
    const { exec, calls } = makeExec([[PRIMARY_ROW]]);
    const rows = await listContacts(exec, ORG, {}, PAGE);
    expect(rows).toHaveLength(1);
    expect(compile(calls.selects[0]!.where).params).toEqual([ORG]);
  });

  it('adds the siteId and role filters to the compiled WHERE', async () => {
    const { exec, calls } = makeExec([[]]);
    await listContacts(exec, ORG, { siteId: SITE, role: 'billing' }, PAGE);
    const { sql, params } = compile(calls.selects[0]!.where);
    expect(sql).toContain('"site_id"');
    // roles is text[]; membership is an array containment test, not equality,
    // and the parameter goes to Postgres as a real array literal.
    expect(sql).toMatch(/"roles".*@>|@>.*"roles"/);
    expect(params).toEqual([ORG, SITE, '{"billing"}']);
  });

  it('filters to org-level contacts when siteId is explicitly null', async () => {
    const { exec, calls } = makeExec([[]]);
    await listContacts(exec, ORG, { siteId: null }, PAGE);
    expect(compile(calls.selects[0]!.where).sql).toContain('"site_id" is null');
  });
});
