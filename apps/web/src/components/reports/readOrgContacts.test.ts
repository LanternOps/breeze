import { beforeEach, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth, registerOrgIdProvider: vi.fn() }));

import { MAX_ORG_CONTACTS, readOrgContacts } from './readOrgContacts';

const PAGE = 100;
/** An organization with `total` contacts; `failsAt` is a page that cannot be read. */
function serve(total: number, failsAt?: number) {
  let running = 0;
  fetchWithAuth.mockImplementation(async (url: string) => {
    expect(running++).toBe(0); // one after the other
    await Promise.resolve();
    running--;
    const query = new URL(url, 'http://x').searchParams;
    const page = Number(query.get('page') ?? 1);
    if (page === failsAt) return { ok: false, status: 500, json: () => Promise.resolve({}) };
    const from = (page - 1) * PAGE;
    const data = Array.from({ length: Math.max(0, Math.min(PAGE, total - from)) }, (_, i) => ({ id: `c-${from + i}`, name: null, email: `c${from + i}@example.test` }));
    return { ok: true, status: 200, json: () => Promise.resolve({ data, pagination: { page, limit: PAGE, total } }) };
  });
}

beforeEach(() => vi.clearAllMocks());

it.each([[0, 1], [40, 1], [100, 1], [101, 2], [250, 3]])('reads all of %i contacts in %i requests', async (total, requests) => {
  serve(total);
  const read = await readOrgContacts('org-1');
  expect(read).toMatchObject({ end: 'all' });
  expect(read.contacts).toHaveLength(total);
  expect(fetchWithAuth).toHaveBeenCalledTimes(requests);
  expect(fetchWithAuth).toHaveBeenCalledWith(expect.stringContaining('/orgs/organizations/org-1/contacts?limit=100'), { orgIdOverride: 'org-1' });
});

it('stops at the limit and says so', async () => {
  serve(MAX_ORG_CONTACTS + 1);
  const read = await readOrgContacts('org-1');
  expect(read.end).toBe('limit');
  expect(read.contacts).toHaveLength(MAX_ORG_CONTACTS);
});

it('keeps what it has when a later page fails, and says so', async () => {
  serve(250, 2);
  const read = await readOrgContacts('org-1');
  expect(read.end).toBe('failed');
  expect(read.contacts).toHaveLength(100);
});

it('leaves out a contact without an address', async () => {
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ data: [{ id: 'a', name: 'A', email: '' }, { id: 'b', name: 'B', email: 'b@example.test' }] }) });
  expect((await readOrgContacts('org-1')).contacts.map(({ id }) => id)).toEqual(['b']);
});

it('an answer without a list is a failure, not an empty organization', async () => {
  fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });
  expect((await readOrgContacts('org-1')).end).toBe('failed');
});
