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
