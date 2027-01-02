import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const { getJwtClaimsMock, orgState, formValues } = vi.hoisted(() => ({
  getJwtClaimsMock: vi.fn<() => { scope: 'system' | 'partner' | 'organization' | null; partnerId: string | null; orgId: string | null }>(
    () => ({ scope: 'partner', partnerId: 'p-1', orgId: null }),
  ),
  orgState: {
    current: {
      currentOrgId: 'org-2' as string | null,
      allOrgs: false,
      error: null as string | null,
      organizationsLoaded: true,
      organizations: [
        { id: 'org-1', name: 'Acme' },
        { id: 'org-2', name: 'Globex' },
      ],
    },
  },
  formValues: { current: {} as Record<string, unknown> },
}));

vi.mock('@/lib/authScope', async () => {
  const actual = await vi.importActual<typeof import('@/lib/authScope')>('@/lib/authScope');
  return { ...actual, getJwtClaims: getJwtClaimsMock, useJwtClaims: () => ({ status: 'resolved', claims: getJwtClaimsMock() }) };
});
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (state: typeof orgState.current) => unknown) =>
    selector ? selector(orgState.current) : orgState.current,
}));
// The real form is covered by AutomationForm.test.tsx; here we only need to
// drive handleSubmit so the assertion is on the POST body that leaves the page.
vi.mock('./AutomationForm', () => ({
  default: ({ onSubmit }: { onSubmit: (v: unknown) => void }) => (
    <button data-testid="fake-submit" onClick={() => onSubmit(formValues.current)}>
      submit
    </button>
  ),
}));

import AutomationEditPage from './AutomationEditPage';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown): Response =>
  ({ ok: true, status: 200, statusText: 'OK', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const baseValues = {
  name: 'Nightly cleanup',
  triggerType: 'manual',
  onFailure: 'stop',
  conditions: [],
  actions: [{ type: 'run_script', scriptId: 's1' }],
};

function postBody(): Record<string, unknown> {
  const call = fetchMock.mock.calls.find(
    ([url, init]) => url === '/automations' && (init as RequestInit | undefined)?.method === 'POST',
  )!;
  return JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;
}

async function submit() {
  render(<AutomationEditPage isNew />);
  fireEvent.click(await screen.findByTestId('fake-submit'));
  await waitFor(() =>
    expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'POST')).toBe(true),
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.mocked(navigateTo).mockReset();
  fetchMock.mockImplementation(() => Promise.resolve(json({ data: [] })));
  getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
  orgState.current.currentOrgId = 'org-2';
});

describe('AutomationEditPage create — org ownership (multi-org partner)', () => {
  it('sends the selected org in the body for an org-owned automation', async () => {
    formValues.current = { ...baseValues, ownerScope: 'organization' };
    await submit();
    expect(postBody()).toMatchObject({ orgId: 'org-2', enabled: true, ownerScope: 'organization' });
  });

  it('omits orgId for a partner-wide automation', async () => {
    formValues.current = { ...baseValues, ownerScope: 'partner' };
    await submit();
    expect(postBody()).not.toHaveProperty('orgId');
    expect(postBody()).toMatchObject({ ownerScope: 'partner' });
  });

  it('omits orgId when no org is selected (server infers it for org-scoped callers)', async () => {
    orgState.current.currentOrgId = null;
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: 'p-1', orgId: 'org-1' });
    formValues.current = { ...baseValues };
    await submit();
    expect(postBody()).not.toHaveProperty('orgId');
  });
});

describe('AutomationEditPage create — save answer warnings (#13871)', () => {
  const WARNING = 'Device group g-1 was excluded from this execution target because its rules use device-reported fields (hostname).';

  function answerCreate(created: Record<string, unknown>) {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/automations' && init?.method === 'POST') return Promise.resolve(json({ id: 'automation-9', ...created }));
      if (url === '/groups/execution-verdicts') {
        return Promise.resolve(json({
          data: [{ groupId: 'g-1', execution: { source: 'refused', reason: 'refused_fields', fields: ['hostname'], causeGroupId: 'g-1', memberCount: 0 } }],
        }));
      }
      return Promise.resolve(json({ data: [] }));
    });
  }

  it('shows the group notice in place of the form instead of returning to the list', async () => {
    formValues.current = { ...baseValues, ownerScope: 'organization', targetConfig: { type: 'groups', groupIds: ['g-1'] } };
    answerCreate({ warnings: [WARNING] });
    await submit();

    const panel = await screen.findByTestId('automation-save-warnings');
    expect(await screen.findByTestId('group-execution-notice-g-1')).toHaveTextContent(/will skip this group: its rule uses Hostname/);
    expect(panel).toBeInTheDocument();
    expect(screen.queryByTestId('fake-submit')).toBeNull();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('returns to the list when the answer carries no warnings', async () => {
    formValues.current = { ...baseValues, ownerScope: 'organization', targetConfig: { type: 'groups', groupIds: ['g-1'] } };
    answerCreate({});
    await submit();

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/jobs'));
    expect(screen.queryByTestId('automation-save-warnings')).toBeNull();
  });
});

describe('AutomationEditPage create: a filter no run uses is refused', () => {
  it('says which fields cannot be used and stays on the form', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => Promise.resolve(init?.method === 'POST'
      ? new Response(JSON.stringify({ error: 'server text (tags)', code: 'TARGET_FILTER_REFUSED', fields: ['tags'] }), { status: 400, headers: { 'Content-Type': 'application/json' } })
      : json({ data: [] })));
    formValues.current = { ...baseValues };
    await submit();
    expect(await screen.findByText(/^This filter cannot be used as a target: .*\(Tags\).*device group/)).toBeInTheDocument();
    expect(navigateTo).not.toHaveBeenCalled();
  });
});
