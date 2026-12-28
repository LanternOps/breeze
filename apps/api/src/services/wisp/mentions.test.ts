import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rows: { devices: [] as unknown[], tickets: [] as unknown[], organizations: [] as unknown[] },
  queries: [] as string[],
  resolve: vi.fn(),
  createEntityResolver: vi.fn(),
}));

vi.mock('../../db', () => ({
  db: {
    select: () => ({
      from: (table: { __name: keyof typeof h.rows }) => {
        h.queries.push(table.__name);
        return { where: () => ({ limit: async (n: number) => h.rows[table.__name].slice(0, n) }) };
      },
    }),
  },
}));
vi.mock('../../db/schema/devices', () => ({ devices: { __name: 'devices', id: 'd.id', orgId: 'd.org', hostname: 'd.host', displayName: 'd.name' } }));
vi.mock('../../db/schema/portal', () => ({ tickets: { __name: 'tickets', id: 't.id', orgId: 't.org', internalNumber: 't.int', ticketNumber: 't.num' } }));
vi.mock('../../db/schema/orgs', () => ({ organizations: { __name: 'organizations', id: 'o.id', partnerId: 'o.partner', name: 'o.name' } }));
vi.mock('drizzle-orm', () => ({
  and: vi.fn(), eq: vi.fn(), inArray: vi.fn(), or: vi.fn(),
  sql: Object.assign(vi.fn(() => ({})), {}),
}));
vi.mock('./grantAuthority', () => ({ inSystemContext: (fn: () => unknown) => fn() }));
vi.mock('./entityRefs', () => ({
  createEntityResolver: h.createEntityResolver,
  isResolveFailure: (r: object) => 'reason' in r,
}));

const { mentionCandidates, resolveMentions } = await import('./mentions');

const ceiling = { grantId: 'g1', partnerId: 'p1', orgIds: new Set(['o1', 'o2']) } as never;
const auth = { user: { id: 'u1' } } as never;
const ok = (kind: string, id: string, status: string | null = null) => ({
  ref: { kind, id, orgId: 'o1' }, orgId: 'o1', label: `${kind} ${id}`, status, href: `/${kind}s/${id}`,
});

beforeEach(() => {
  h.rows = { devices: [], tickets: [], organizations: [] };
  h.queries = [];
  h.resolve.mockReset();
  h.createEntityResolver.mockReset().mockReturnValue(h.resolve);
});

describe('mentionCandidates', () => {
  it('finds hostnames and ticket numbers in prose, without trailing punctuation', () => {
    expect(mentionCandidates('NW-FS-01 is nearly full; see T-2026-0001. Then web_02, please.'))
      .toEqual(['NW-FS-01', 'T-2026-0001', 'web_02']);
  });

  it('takes a bold or code span whole, so a display name with spaces is a candidate', () => {
    expect(mentionCandidates('Start with **Reception PC** and `srv`.')).toEqual(['Reception PC', 'srv']);
  });

  it('leaves ordinary words, plain numbers and percentages alone', () => {
    expect(mentionCandidates('The server is 94% full, 12 GB left on Tuesday.')).toEqual([]);
  });

  it('lists each name once and stops at the cap', () => {
    const text = Array.from({ length: 200 }, (_, i) => `pc-${i} pc-${i}`).join(' ');
    const found = mentionCandidates(text);
    expect(new Set(found).size).toBe(found.length);
    expect(found.length).toBe(60);
  });
});

describe('resolveMentions', () => {
  it('links a name to the one object it belongs to, under the name as written', async () => {
    h.rows.devices = [{ id: 'dev1', hostname: 'nw-nas-1', displayName: 'NW-FS-01' }];
    h.rows.tickets = [{ id: 'tic1', internalNumber: 'T-2026-0001', ticketNumber: 'ABC123' }];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) => ok(ref.kind, ref.id, ref.kind === 'device' ? 'online' : 'new'));

    const out = await resolveMentions({ auth, ceiling }, 'NW-FS-01 is behind T-2026-0001');

    expect(out).toEqual([
      { name: 'NW-FS-01', kind: 'device', id: 'dev1', href: '/devices/dev1', label: 'device dev1', status: 'online' },
      { name: 'T-2026-0001', kind: 'ticket', id: 'tic1', href: '/tickets/tic1', label: 'ticket tic1', status: 'new' },
    ]);
    expect(h.createEntityResolver).toHaveBeenCalledWith({ auth, ceiling });
  });

  it('drops an object the caller or the grant may not see', async () => {
    h.rows.devices = [{ id: 'dev1', hostname: 'HR-PC-1', displayName: null }];
    h.resolve.mockResolvedValue({ reason: 'outside_ceiling' });
    expect(await resolveMentions({ auth, ceiling }, 'HR-PC-1 is down')).toEqual([]);
  });

  it('links nothing when two visible objects share the name: a wrong link is worse than none', async () => {
    h.rows.devices = [
      { id: 'dev1', hostname: 'DESKTOP-1', displayName: null },
      { id: 'dev2', hostname: 'DESKTOP-1', displayName: null },
    ];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) => ok(ref.kind, ref.id));
    expect(await resolveMentions({ auth, ceiling }, 'DESKTOP-1 is slow')).toEqual([]);
  });

  it('still links the visible one when its namesake is out of reach', async () => {
    h.rows.devices = [
      { id: 'dev1', hostname: 'DESKTOP-1', displayName: null },
      { id: 'dev2', hostname: 'DESKTOP-1', displayName: null },
    ];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) =>
      ref.id === 'dev2' ? { reason: 'forbidden' } : ok(ref.kind, ref.id));
    expect((await resolveMentions({ auth, ceiling }, 'DESKTOP-1 is slow')).map((m) => m.id)).toEqual(['dev1']);
  });

  it('counts a device once when its display name is its hostname in capitals', async () => {
    h.rows.devices = [{ id: 'dev1', hostname: 'nw-fs-01', displayName: 'NW-FS-01' }];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) => ok(ref.kind, ref.id, 'online'));
    expect((await resolveMentions({ auth, ceiling }, 'NW-FS-01 is full')).map((m) => m.id)).toEqual(['dev1']);
    expect(h.resolve).toHaveBeenCalledTimes(1);
  });

  it('links the live device when a replaced one still carries its name', async () => {
    h.rows.devices = [
      { id: 'old', hostname: 'NW-FS-01', displayName: null },
      { id: 'new', hostname: 'NW-FS-01', displayName: null },
    ];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) =>
      ok(ref.kind, ref.id, ref.id === 'old' ? 'decommissioned' : 'online'));
    expect((await resolveMentions({ auth, ceiling }, 'NW-FS-01 is full')).map((m) => m.id)).toEqual(['new']);
  });

  it('still links a decommissioned device when it is the only one with the name', async () => {
    h.rows.devices = [{ id: 'old', hostname: 'NW-FS-01', displayName: null }];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) => ok(ref.kind, ref.id, 'decommissioned'));
    expect((await resolveMentions({ auth, ceiling }, 'NW-FS-01 is gone')).map((m) => m.id)).toEqual(['old']);
  });

  it('links no device when the matches were cut off: a namesake may be among the unread', async () => {
    h.rows.devices = [
      { id: 'one', hostname: 'NW-FS-01', displayName: null },
      ...Array.from({ length: 500 }, (_, i) => ({ id: `dc${i}`, hostname: 'DC01', displayName: null })),
      { id: 'two', hostname: 'NW-FS-01', displayName: null },
    ];
    h.rows.tickets = [{ id: 'tic1', internalNumber: 'T-2026-0001', ticketNumber: 'ABC123' }];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) => ok(ref.kind, ref.id));
    expect((await resolveMentions({ auth, ceiling }, 'NW-FS-01 and DC01, see T-2026-0001')).map((m) => m.id)).toEqual(['tic1']);
  });

  it('a name many objects share is left as text without checking each one, and the others still link', async () => {
    h.rows.devices = [
      ...Array.from({ length: 60 }, (_, i) => ({ id: `dc${i}`, hostname: 'DC01', displayName: null })),
      { id: 'one', hostname: 'NW-FS-01', displayName: null },
    ];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) => ok(ref.kind, ref.id));
    expect((await resolveMentions({ auth, ceiling }, 'NW-FS-01 and DC01')).map((m) => m.id)).toEqual(['one']);
    expect(h.resolve).toHaveBeenCalledTimes(1);
  });

  it('finds a customer by name in plain prose', async () => {
    h.rows.organizations = [{ id: 'o1', name: 'Northwind Dental' }];
    h.resolve.mockImplementation(async (ref: { kind: string; id: string }) => ok(ref.kind, ref.id));
    expect(await resolveMentions({ auth, ceiling }, 'Start with Northwind Dental today'))
      .toEqual([expect.objectContaining({ name: 'Northwind Dental', kind: 'organization', id: 'o1' })]);
  });

  it('reads nothing for a grant that reaches no organization', async () => {
    const none = { grantId: 'g1', partnerId: 'p1', orgIds: new Set() } as never;
    expect(await resolveMentions({ auth, ceiling: none }, 'NW-FS-01')).toEqual([]);
    expect(h.queries).toEqual([]);
  });
});
