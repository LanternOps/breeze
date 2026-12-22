import { beforeEach, describe, expect, it, vi } from 'vitest';

// The group read of the disclosure rule: answers the fixture rows whose id is
// among the statement's parameters, and counts the statements.
const h = vi.hoisted(() => ({ groups: [] as Array<Record<string, unknown>>, statements: 0 }));
vi.mock('../db', async () => {
  const { PgDialect: Dialect } = await import('drizzle-orm/pg-core');
  const dialect = new Dialect();
  const select = () => {
    let where: any;
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: (w: unknown) => { where = w; return chain; },
      then: (resolve: (rows: unknown[]) => unknown, reject: (err: unknown) => unknown) => {
        h.statements += 1;
        const params = where ? (dialect.sqlToQuery(where).params as unknown[]).flat() : [];
        return Promise.resolve(h.groups.filter((row) => params.includes(row.id))).then(resolve, reject);
      },
    };
    return chain;
  };
  return { db: { select: vi.fn(select) } };
});

import type { RefusedExecutionGroup } from './executionTargetGating';
import { refusalDisclosureFor, refusalWarningsForCaller, shownRefusal } from './groupRefusalDisclosure';

const ORG = '11111111-1111-4111-8111-111111111111';
const SITE_1 = 'e1000000-0000-4000-8000-000000000001';
const SITE_2 = 'e2000000-0000-4000-8000-000000000002';
const SITE_1_G = 'a0000000-0000-4000-8000-000000000001';
const SITE_1_HOST_G = 'a0000000-0000-4000-8000-000000000002';
const SITE_2_G = 'a0000000-0000-4000-8000-000000000003';
const MISSING_G = 'a0000000-0000-4000-8000-000000000009';

const orgCaller = {
  scope: 'organization' as const, orgId: ORG, partnerId: null, partnerOrgAccess: undefined,
  accessibleOrgIds: [ORG], canAccessOrg: (id: string) => id === ORG,
};
const siteCaller = { ...orgCaller, allowedSiteIds: [SITE_1] };

const selfFields = (id: string): RefusedExecutionGroup => ({ id, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: id });
const selfCycle = (id: string): RefusedExecutionGroup => ({ id, refusedFields: [], reason: 'cycle', causeGroupId: id });

beforeEach(() => {
  h.statements = 0;
  h.groups = [
    { id: SITE_1_G, orgId: ORG, partnerId: null, siteId: SITE_1 },
    { id: SITE_1_HOST_G, orgId: ORG, partnerId: null, siteId: SITE_1 },
    { id: SITE_2_G, orgId: ORG, partnerId: null, siteId: SITE_2 },
  ];
});

describe('refusalDisclosureFor: the requested group', () => {
  it('a site-restricted caller is told nothing about a group bound to another site: no reason, fields or cause', async () => {
    for (const refused of [selfFields(SITE_2_G), selfCycle(SITE_2_G)]) {
      const disclosure = await refusalDisclosureFor([refused], siteCaller);
      expect(shownRefusal(refused, disclosure)).toEqual({ reason: 'unavailable', fields: [] });
      const [warning] = refusalWarningsForCaller([refused], disclosure);
      expect(warning).toContain(SITE_2_G);
      expect(warning).not.toMatch(/hostname|chain|rules/i);
    }
  });

  it('the warning for a group the caller cannot read is the one a group that is not found gets', async () => {
    const hidden = selfCycle(SITE_2_G);
    const missing: RefusedExecutionGroup = { id: MISSING_G, refusedFields: ['unresolvable'], reason: 'unavailable', causeGroupId: MISSING_G };
    const disclosure = await refusalDisclosureFor([hidden, missing], siteCaller);
    const [hiddenWarning, missingWarning] = refusalWarningsForCaller([hidden, missing], disclosure);
    expect(hiddenWarning!.replace(SITE_2_G, 'X')).toBe(missingWarning!.replace(MISSING_G, 'X'));
  });

  it('a requested group that is not found is not described either', async () => {
    h.groups = [];
    const refused = selfCycle(SITE_1_G);
    const disclosure = await refusalDisclosureFor([refused], orgCaller);
    expect(shownRefusal(refused, disclosure)).toEqual({ reason: 'unavailable', fields: [] });
  });

  it('a site-restricted caller gets the full answer for a group on its own site', async () => {
    const refused = selfFields(SITE_1_G);
    const disclosure = await refusalDisclosureFor([refused], siteCaller);
    expect(shownRefusal(refused, disclosure)).toEqual({ reason: 'refused_fields', fields: ['hostname'], causeGroupId: SITE_1_G });
    expect(refusalWarningsForCaller([refused], disclosure)[0]).toContain('hostname');
  });

  it('an unrestricted caller gets the full answer for a group on any site', async () => {
    const refused = selfCycle(SITE_2_G);
    const disclosure = await refusalDisclosureFor([refused], orgCaller);
    expect(shownRefusal(refused, disclosure)).toEqual({ reason: 'cycle', fields: [], causeGroupId: SITE_2_G });
  });

  it('a readable requested group whose cause is on another site still hides the cause', async () => {
    const refused: RefusedExecutionGroup = { id: SITE_1_G, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: SITE_2_G };
    const disclosure = await refusalDisclosureFor([refused], siteCaller);
    expect(shownRefusal(refused, disclosure)).toEqual({ reason: 'unavailable', fields: [] });
    expect(refusalWarningsForCaller([refused], disclosure)[0]).not.toContain(SITE_2_G);
  });

  it('a hidden requested group hides a cause the caller could read', async () => {
    const refused: RefusedExecutionGroup = { id: SITE_2_G, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: SITE_1_HOST_G };
    const disclosure = await refusalDisclosureFor([refused], siteCaller);
    expect(shownRefusal(refused, disclosure)).toEqual({ reason: 'unavailable', fields: [] });
    expect(refusalWarningsForCaller([refused], disclosure)[0]).not.toContain(SITE_1_HOST_G);
  });

  it('reads the requested and the cause groups of one answer in one statement', async () => {
    await refusalDisclosureFor([
      selfFields(SITE_1_G),
      { id: SITE_2_G, refusedFields: [], reason: 'cycle', causeGroupId: SITE_1_HOST_G },
    ], siteCaller);
    expect(h.statements).toBe(1);
  });

  it('reads nothing when nothing is refused', async () => {
    await refusalDisclosureFor([], siteCaller);
    expect(h.statements).toBe(0);
  });
});
