import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GroupPolicyDialog } from './GroupPolicyDialog';
import { reviewListHref } from './admissions/admissionHash';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;
const signedInAs = (scope: 'partner' | 'organization') =>
  useAuthStore.setState({ tokens: { accessToken: `x.${btoa(JSON.stringify({ scope }))}.y` } as never });

type Groups = ComponentProps<typeof GroupPolicyDialog>['groups'];
const ofAll: Groups[number] = { id: 'g-all', name: 'All kiosks', orgId: null, ownerScope: 'partner' };
const ofAlpha: Groups[number] = { id: 'g-alpha', name: 'Alpha kiosks', orgId: 'org-alpha', ownerScope: 'organization' };
const ofBeta: Groups[number] = { id: 'g-beta', name: 'Beta kiosks', orgId: 'org-beta', ownerScope: 'organization' };

const POLICIES = [
  { id: 'p-alpha', name: 'Alpha only policy', orgId: 'org-alpha', orgName: 'Alpha', access: { canEdit: true, reason: null } },
  { id: 'p-all', name: 'MSP policy', orgId: null, orgName: null, access: { canEdit: true, reason: null } },
  { id: 'p-beta', name: 'Beta only policy', orgId: 'org-beta', orgName: 'Beta', access: { canEdit: true, reason: null } },
];
let policies: unknown[] = POLICIES;

beforeEach(() => {
  vi.clearAllMocks();
  policies = POLICIES;
  signedInAs('partner');
  useOrgStore.setState({ organizations: [] });
  mockFetch.mockImplementation(async (url: string) => {
    if (url === '/groups/execution-verdicts') {
      return json({ data: [{
        groupId: 'g-all',
        execution: { source: 'admissions', memberCount: 4, admitted: 0, proposed: 4, removalProposed: 0 },
        policyEffect: { applies: ['automation'], skips: [] },
      }] });
    }
    if (url.startsWith('/configuration-policies?')) {
      return json({ data: policies, pagination: { page: 1, limit: 100, total: policies.length } });
    }
    if (url.endsWith('/assignments/apply')) return json({ added: [{}], updated: [], removed: [] }, 201);
    return json({ error: 'Not Found' }, 404);
  });
});

async function open(...groups: Groups) {
  render(<GroupPolicyDialog open groups={groups} onClose={vi.fn()} onApplied={vi.fn()} />);
  const select = await screen.findByLabelText('Configuration policy') as HTMLSelectElement;
  await waitFor(() => expect(select).toBeEnabled());
  return select;
}

describe('the review list of a partner-wide group', () => {
  it.each([['partner', 1], ['organization', 0]] as const)('a %s session: %i link', async (scope, links) => {
    signedInAs(scope);
    fireEvent.change(await open(ofAll), { target: { value: 'p-all' } });
    expect(await screen.findByTestId('group-execution-notice-g-all')).toHaveTextContent('run on 0 devices until members are admitted');
    const found = screen.queryAllByTestId('group-execution-review-link');
    expect(found).toHaveLength(links);
    if (links) expect(found[0]).toHaveAttribute('href', reviewListHref('g-all', 'proposed'));
  });
});

describe('the policies on offer', () => {
  const offered = (select: HTMLSelectElement) =>
    within(select).getAllByRole('option').map((option) => option.textContent).slice(1);
  const ALL = 'MSP policy · All organizations';

  it.each([
    ['a group of all organizations', [ofAll], [ALL]],
    ['a group of one organization', [ofAlpha], ['Alpha only policy · Alpha', ALL]],
    ['groups of two organizations', [ofAlpha, ofBeta], [ALL]],
    ['a group of all organizations beside one of an organization', [ofAlpha, ofAll], [ALL]],
  ] as Array<[string, Groups, string[]]>)('%s: only those that fit, with their owner', async (_name, groups, expected) => {
    expect(offered(await open(...groups))).toEqual(expected);
  });

  it('says so when there are policies and none fits', async () => {
    policies = [POLICIES[0]];
    expect(offered(await open(ofAll))).toEqual([]);
    expect(screen.getByText(/^None of the active configuration policies fits/)).toBeInTheDocument();
    expect(screen.queryByText('There is no active configuration policy to apply.')).toBeNull();
  });

  it('keeps the sentence for no active policy at all', async () => {
    policies = [];
    await open(ofAll);
    expect(screen.getByText('There is no active configuration policy to apply.')).toBeInTheDocument();
    expect(screen.queryByText(/^None of the active configuration policies fits/)).toBeNull();
  });

  it('does not offer, nor name, a policy that only the MSP assigns', async () => {
    signedInAs('organization');
    policies = [POLICIES[0], { ...POLICIES[1], access: { canEdit: false, reason: 'msp_managed_read_only' } }];
    const select = await open(ofAlpha);
    expect(offered(select)).toEqual(['Alpha only policy · Alpha']);
    expect(screen.queryByText(/MSP policy/)).toBeNull();
  });

  it('names a policy without its owner when the owner is not known', async () => {
    policies = [{ ...POLICIES[0], orgName: null }];
    expect(offered(await open(ofAlpha))).toEqual(['Alpha only policy']);
  });

  it('describes the choice with the priority the policy gets, which is the one sent', async () => {
    const select = await open(ofAlpha);
    expect(select).toHaveAccessibleDescription(
      'At the same level, the lower number wins. This policy gets priority 0. Among policies with the same number, the one assigned first wins.',
    );
    fireEvent.change(select, { target: { value: 'p-alpha' } });
    fireEvent.click(screen.getByRole('button', { name: /^apply configuration policy$/i }));
    await waitFor(() => expect(mockFetch.mock.calls.some(([url]) => url.endsWith('/assignments/apply'))).toBe(true));
    const [, init] = mockFetch.mock.calls.find(([url]) => url.endsWith('/assignments/apply'))!;
    expect(JSON.parse(String(init!.body)).add).toEqual([{ level: 'device_group', targetId: 'g-alpha', priority: 0 }]);
  });
});

it('a window that is closed while it reads the policies asks for no further page', async () => {
  const reads = () => mockFetch.mock.calls.filter(([url]) => String(url).startsWith('/configuration-policies?'));
  let answer!: (response: Response) => void;
  mockFetch.mockImplementation((url: string) => (url.startsWith('/configuration-policies?')
    ? new Promise((resolve) => { answer = resolve; })
    : Promise.resolve(json({ data: [] }))));
  const view = render(<GroupPolicyDialog open groups={[ofAll]} onClose={vi.fn()} onApplied={vi.fn()} />);
  await waitFor(() => expect(reads()).toHaveLength(1));
  const signal = reads()[0]![1]?.signal;
  expect(signal?.aborted).toBe(false);
  view.rerender(<GroupPolicyDialog open={false} groups={[ofAll]} onClose={vi.fn()} onApplied={vi.fn()} />);
  expect(signal?.aborted).toBe(true);
  // An answer that was already on its way: a full page, with more behind it.
  answer(json({ data: Array.from({ length: 100 }, (_, i) => ({ id: `p-${i}`, name: `Policy ${i}`, orgId: null })), pagination: { page: 1, limit: 100, total: 150 } }));
  await new Promise((done) => setTimeout(done, 20));
  expect(reads()).toHaveLength(1);
});
