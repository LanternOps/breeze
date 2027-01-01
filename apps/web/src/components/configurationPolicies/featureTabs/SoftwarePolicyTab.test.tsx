import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SoftwarePolicyTab from './SoftwarePolicyTab';
import { useOrgStore } from '../../../stores/orgStore';
import type { FeatureLink, FeatureTabProps } from './types';

const saveMock = vi.fn(async () => ({ id: 'link-1' }));
const removeMock = vi.fn(async () => true);

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: null,
    clearError: vi.fn(),
  }),
}));

// The tab lazy-imports fetchWithAuth to load a read-only summary of the
// selected policy, keyed off `selectedPolicyId`. Its call args are the
// observable proof that `selectedPolicyId` state actually re-synced from a
// `parentLink` prop that arrived after mount — the initializer that seeds
// `selectedPolicyId` from `effectiveLink` only runs once, at mount (#5080).
const { fetchWithAuthMock } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(async () => ({ ok: false, json: async () => ({}) })),
}));
vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: fetchWithAuthMock,
}));

const baseProps: FeatureTabProps = {
  policyId: 'policy-1',
  existingLink: undefined,
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
};

function parentLink(featurePolicyId: string): FeatureLink {
  return {
    id: 'link-parent',
    featureType: 'software_policy',
    featurePolicyId,
    inlineSettings: null,
  };
}

describe('SoftwarePolicyTab — re-sync when the parent arrives (#5080)', () => {
  beforeEach(() => {
    saveMock.mockClear();
    removeMock.mockClear();
    fetchWithAuthMock.mockClear();
  });

  it('re-syncs the selection once the parent link arrives after mount (delayed-parent-load)', async () => {
    const { rerender } = render(<SoftwarePolicyTab {...baseProps} parentLink={undefined} />);

    // Nothing selected yet — the parent embed hasn't loaded, so no summary
    // fetch for a policy id (PolicyLinkSelector's own options fetch is fine).
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith(expect.stringContaining('/software-policies/'));

    rerender(<SoftwarePolicyTab {...baseProps} parentLink={parentLink('sp-parent')} />);

    // The re-synced selectedPolicyId drives the summary-fetch effect.
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/software-policies/sp-parent'));
  });

  it('does not clobber an explicit selection once the policy has its own link', async () => {
    const existingLink: FeatureLink = {
      id: 'link-own',
      featureType: 'software_policy',
      featurePolicyId: 'sp-own',
      inlineSettings: null,
    };
    const { rerender } = render(
      <SoftwarePolicyTab {...baseProps} existingLink={existingLink} parentLink={undefined} />,
    );
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/software-policies/sp-own'));
    fetchWithAuthMock.mockClear();

    rerender(
      <SoftwarePolicyTab {...baseProps} existingLink={existingLink} parentLink={parentLink('sp-parent')} />,
    );

    // Own link wins — the parent's arrival must not steal the selection away
    // from an explicit override.
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/software-policies/sp-parent');
  });
});

describe('SoftwarePolicyTab — a linked policy outside of the list', () => {
  it('is shown by its name and kept on save', async () => {
    saveMock.mockClear();
    fetchWithAuthMock.mockImplementation((async (url: string) => ({
      ok: true,
      json: async () =>
        url === '/software-policies/far-away'
          ? { data: { id: 'far-away', name: 'Policy 120', mode: 'allowlist' } }
          : { data: [{ id: 'p1', name: 'Policy 1' }], pagination: { page: 1, limit: 50, total: 1 } },
    })) as never);
    render(<SoftwarePolicyTab {...baseProps} existingLink={{ ...parentLink('far-away'), id: 'link-own' }} />);

    const select = await screen.findByTestId<HTMLSelectElement>('policy-link-selector');
    await waitFor(() => expect(select.selectedOptions[0]!.textContent).toBe('Policy 120'));
    expect(screen.queryByTestId('policy-link-selector-partial')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalledWith('link-own', { featureType: 'software_policy', featurePolicyId: 'far-away' }));
  });

  it('never carries the name of the earlier policy while the next one is read', async () => {
    let answerSecond!: (r: unknown) => void;
    const item = (id: string, name: string) => ({ ok: true, json: async () => ({ data: { id, name, mode: 'allowlist' } }) });
    fetchWithAuthMock.mockImplementation(((url: string) => {
      if (url === '/software-policies/first') return Promise.resolve(item('first', 'First policy'));
      if (url === '/software-policies/second') return new Promise((resolve) => { answerSecond = resolve; });
      return Promise.resolve({ ok: true, json: async () => ({ data: [], pagination: { total: 120 } }) });
    }) as never);
    const { rerender } = render(<SoftwarePolicyTab {...baseProps} parentLink={parentLink('first')} />);
    const select = await screen.findByTestId<HTMLSelectElement>('policy-link-selector');
    await waitFor(() => expect(select.selectedOptions[0]!.textContent).toBe('First policy'));

    rerender(<SoftwarePolicyTab {...baseProps} parentLink={parentLink('second')} />);
    await waitFor(() => expect(answerSecond).toBeDefined());
    expect(select.value).toBe('second');
    expect(select.selectedOptions[0]!.textContent).not.toBe('First policy');
    answerSecond(item('second', 'Second policy'));
    await waitFor(() => expect(select.selectedOptions[0]!.textContent).toBe('Second policy'));
  });
});

describe('SoftwarePolicyTab — policies of other organizations', () => {
  it('offers none of them, and says the organization beside a stored one', async () => {
    useOrgStore.setState({ organizations: [{ id: 'o1', name: 'Alpha Ltd' }, { id: 'o2', name: 'Beta Ltd' }] as never });
    const data = [
      { id: 'a', name: 'Browsers', orgId: 'o1' },
      { id: 'b', name: 'Browsers', orgId: 'o2' },
      { id: 'c', name: 'Games', orgId: null },
      { id: 'd', name: 'Tools', orgId: 'o3' },
    ];
    fetchWithAuthMock.mockImplementation((async (url: string) => ({
      ok: true,
      json: async () => (url === '/software-policies/far' ? { data: { id: 'far', name: 'Stored', mode: 'audit', orgId: 'o2' } } : { data, pagination: { total: 4 } }),
    })) as never);
    render(<SoftwarePolicyTab {...baseProps} orgId="o1" parentLink={parentLink('far')} />);
    await screen.findByRole('option', { name: 'Games' });
    await waitFor(() => expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Select a policy...', 'Stored (Beta Ltd)', 'Browsers', 'Games',
    ]));
    useOrgStore.setState({ organizations: [] });
  });
});

describe('SoftwarePolicyTab — the chosen policy cannot be read', () => {
  const good = (id: string, name: string) => ({ ok: true, status: 200, json: async () => ({ data: { id, name, mode: 'allowlist' } }) });
  let second: () => Promise<unknown>;
  const heading = (name: string) => screen.queryByRole('heading', { name });

  async function chooseSecond() {
    fetchWithAuthMock.mockImplementation(((url: string) => {
      if (url === '/software-policies/first') return Promise.resolve(good('first', 'First policy'));
      if (url === '/software-policies/second') return second();
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ data: [], pagination: { total: 0 } }) });
    }) as never);
    const { rerender } = render(<SoftwarePolicyTab {...baseProps} parentLink={parentLink('first')} />);
    await waitFor(() => expect(heading('First policy')).toBeInTheDocument());
    rerender(<SoftwarePolicyTab {...baseProps} parentLink={parentLink('second')} />);
  }

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve({ ok: false, status: 500, json: async () => ({}) })],
  ])('%s: the card of the policy before goes, and Retry reads the chosen one', async (_name, fault) => {
    second = fault;
    await chooseSecond();
    expect(await screen.findByTestId('linked-policy-failed')).toHaveTextContent('The linked policy could not be loaded.');
    expect(heading('First policy')).toBeNull();
    second = () => Promise.resolve(good('second', 'Second policy'));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(heading('Second policy')).toBeInTheDocument());
    expect(screen.queryByTestId('linked-policy-failed')).toBeNull();
  });

  it('a refusal says that access is missing, without Retry', async () => {
    second = () => Promise.resolve({ ok: false, status: 403, json: async () => ({}) });
    await chooseSecond();
    expect(await screen.findByTestId('linked-policy-denied')).toHaveTextContent(/permission/i);
    expect(heading('First policy')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });
});

describe('SoftwarePolicyTab — Save with no policy chosen', () => {
  it('says that a policy must be chosen, and stops saying it once one is', async () => {
    saveMock.mockClear();
    const { rerender } = render(<SoftwarePolicyTab {...baseProps} />);
    expect(screen.queryByText('Choose a policy to link first.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(await screen.findByText('Choose a policy to link first.')).toBeInTheDocument();
    expect(await screen.findByTestId('save-blocked-hint')).toHaveTextContent('Choose a policy to link first.');
    expect(saveMock).not.toHaveBeenCalled();
    rerender(<SoftwarePolicyTab {...baseProps} parentLink={parentLink('chosen')} />);
    await waitFor(() => expect(screen.queryByText('Choose a policy to link first.')).toBeNull());
  });
});

describe('SoftwarePolicyTab — what the linked policy answers', () => {
  const show = (policy: Record<string, unknown>) => {
    fetchWithAuthMock.mockImplementation((async (url: string) => ({
      ok: true,
      json: async () => (url === '/software-policies/sp-1'
        ? { data: { id: 'sp-1', name: 'Tools', ...policy } }
        : { data: [], pagination: { total: 0 } }),
    })) as never);
    render(<SoftwarePolicyTab {...baseProps} parentLink={parentLink('sp-1')} />);
  };

  it('the tab of a configuration policy lists the approved and denied titles', async () => {
    show({ mode: 'blocklist', rules: { software: [{ name: 'Torrent' }], approved: Array.from({ length: 7 }, (_, i) => ({ name: `App ${i}`, vendor: 'Acme' })) } });
    const approved = await screen.findByTestId('linked-policy-approved');
    expect(approved).toHaveTextContent('Approved titles (7):');
    expect(approved).toHaveTextContent('App 4 (Acme)');
    expect(approved).not.toHaveTextContent('App 5');
    expect(approved).toHaveTextContent('and 2 more');
    expect(screen.queryByTestId('linked-policy-denied')).toBeNull();
  });

  it('denied titles, and the mode in the words of the page', async () => {
    show({ mode: 'audit', rules: { software: [], denied: [{ name: 'Torrent' }] } });
    expect(await screen.findByTestId('linked-policy-denied')).toHaveTextContent('Denied titles (1):Torrent');
    expect(screen.getByText(/Audit Only/)).toBeInTheDocument();
  });
});
