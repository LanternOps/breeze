import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
import { fetchWithAuth } from '../../../stores/auth';
import { findLostPolicy } from './findLostPolicy';

const lost = { name: 'Workstations', owner: { kind: 'msp' as const }, parentPolicyId: null, sentAt: Date.now(), userId: null };
const row = { id: 'new-1', name: 'Workstations', orgId: null, parentPolicyId: null, status: 'inactive' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { Date: new Date().toUTCString() } });
const answers = (features: Response) =>
  vi.mocked(fetchWithAuth).mockImplementation(async (url) =>
    String(url).endsWith('/features') ? features : json({ data: [{ ...row, createdAt: new Date().toISOString() }] }),
  );
beforeEach(() => vi.clearAllMocks());

it.each([
  ['its features may not be read: not known', json({ error: 'no' }, 403), 'refused'],
  ['deleted since: absent', json({ error: 'not found' }, 404), 'absent'],
  ['it has a feature: absent', json({ data: [{ id: 'l' }] }), 'absent'],
  ['it has none: found', json({ data: [] }), 'found'],
])('a policy that fits: %s', async (_name, features, kind) => {
  answers(features);
  expect((await findLostPolicy(lost)).kind).toBe(kind);
});

it('"too many requests" is no refusal: the search is repeated', async () => {
  answers(json({ error: 'Too many requests' }, 429));
  await expect(findLostPolicy(lost)).rejects.toThrow('429');
});
