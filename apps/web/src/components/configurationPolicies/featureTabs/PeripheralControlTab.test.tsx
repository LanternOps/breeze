import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import PeripheralControlTab from './PeripheralControlTab';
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

// The tab imports fetchWithAuth to load a read-only summary of the selected
// policy, keyed off `selectedPolicyId`. Its call args are the observable
// proof that `selectedPolicyId` state actually re-synced from a `parentLink`
// prop that arrived after mount — the initializer that seeds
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
    featureType: 'peripheral_control',
    featurePolicyId,
    inlineSettings: null,
  };
}

describe('PeripheralControlTab — re-sync when the parent arrives (#5080)', () => {
  beforeEach(() => {
    saveMock.mockClear();
    removeMock.mockClear();
    fetchWithAuthMock.mockClear();
  });

  it('re-syncs the selection once the parent link arrives after mount (delayed-parent-load)', async () => {
    const { rerender } = render(<PeripheralControlTab {...baseProps} parentLink={undefined} />);

    expect(fetchWithAuthMock).not.toHaveBeenCalledWith(expect.stringContaining('/peripherals/policies/'));

    rerender(<PeripheralControlTab {...baseProps} parentLink={parentLink('pc-parent')} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/peripherals/policies/pc-parent'));
  });

  it('does not clobber an explicit selection once the policy has its own link', async () => {
    const existingLink: FeatureLink = {
      id: 'link-own',
      featureType: 'peripheral_control',
      featurePolicyId: 'pc-own',
      inlineSettings: null,
    };
    const { rerender } = render(
      <PeripheralControlTab {...baseProps} existingLink={existingLink} parentLink={undefined} />,
    );
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith('/peripherals/policies/pc-own'));
    fetchWithAuthMock.mockClear();

    rerender(
      <PeripheralControlTab {...baseProps} existingLink={existingLink} parentLink={parentLink('pc-parent')} />,
    );

    await new Promise((r) => setTimeout(r, 0));
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/peripherals/policies/pc-parent');
  });
});

describe('PeripheralControlTab — a linked policy outside of the list', () => {
  it('is shown by its name and kept on save', async () => {
    saveMock.mockClear();
    fetchWithAuthMock.mockImplementation((async (url: string) => ({
      ok: true,
      json: async () =>
        url === '/peripherals/policies/far-away'
          ? { data: { id: 'far-away', name: 'Policy 120', deviceClass: 'storage', action: 'block', targetType: 'organization', isActive: false } }
          : { data: [{ id: 'p1', name: 'Policy 1' }], pagination: { page: 1, limit: 50, total: 1 } },
    })) as never);
    render(<PeripheralControlTab {...baseProps} existingLink={{ ...parentLink('far-away'), id: 'link-own' }} />);

    const select = await screen.findByTestId<HTMLSelectElement>('policy-link-selector');
    await waitFor(() => expect(select.selectedOptions[0]!.textContent).toBe('Policy 120'));
    expect(screen.queryByTestId('policy-link-selector-partial')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalledWith('link-own', { featureType: 'peripheral_control', featurePolicyId: 'far-away' }));
  });

  it('never carries the name of the earlier policy while the next one is read', async () => {
    let answerSecond!: (r: unknown) => void;
    const item = (id: string, name: string) => ({ ok: true, json: async () => ({ data: { id, name, deviceClass: 'storage', action: 'block', targetType: 'organization', isActive: true } }) });
    fetchWithAuthMock.mockImplementation(((url: string) => {
      if (url === '/peripherals/policies/first') return Promise.resolve(item('first', 'First policy'));
      if (url === '/peripherals/policies/second') return new Promise((resolve) => { answerSecond = resolve; });
      return Promise.resolve({ ok: true, json: async () => ({ data: [], pagination: { total: 120 } }) });
    }) as never);
    const { rerender } = render(<PeripheralControlTab {...baseProps} parentLink={parentLink('first')} />);
    const select = await screen.findByTestId<HTMLSelectElement>('policy-link-selector');
    await waitFor(() => expect(select.selectedOptions[0]!.textContent).toBe('First policy'));

    rerender(<PeripheralControlTab {...baseProps} parentLink={parentLink('second')} />);
    await waitFor(() => expect(answerSecond).toBeDefined());
    expect(select.value).toBe('second');
    expect(select.selectedOptions[0]!.textContent).not.toBe('First policy');
    answerSecond(item('second', 'Second policy'));
    await waitFor(() => expect(select.selectedOptions[0]!.textContent).toBe('Second policy'));
  });
});

describe('PeripheralControlTab — the name of the linked policy', () => {
  it('opens that policy on the peripherals page', async () => {
    fetchWithAuthMock.mockImplementation((async (url: string) => ({
      ok: true,
      json: async () =>
        url === '/peripherals/policies/9a1f0c1e-0000-4000-8000-000000000001'
          ? { data: { id: '9a1f0c1e-0000-4000-8000-000000000001', name: 'No USB storage', deviceClass: 'storage', action: 'block', targetType: 'organization', isActive: true } }
          : { data: [], pagination: { page: 1, limit: 50, total: 0 } },
    })) as never);
    render(<PeripheralControlTab {...baseProps} existingLink={parentLink('9a1f0c1e-0000-4000-8000-000000000001')} />);
    expect(await screen.findByRole('link', { name: 'No USB storage' })).toHaveAttribute(
      'href', '/peripherals#policies&policy=9a1f0c1e-0000-4000-8000-000000000001',
    );
  });
});

describe('PeripheralControlTab — the chosen policy cannot be read', () => {
  const good = (id: string, name: string) => ({ ok: true, status: 200, json: async () => ({ data: { id, name, deviceClass: 'storage', action: 'block', targetType: 'organization', isActive: true } }) });
  let second: () => Promise<unknown>;
  const heading = (name: string) => screen.queryByRole('heading', { name });

  async function chooseSecond() {
    fetchWithAuthMock.mockImplementation(((url: string) => {
      if (url === '/peripherals/policies/first') return Promise.resolve(good('first', 'First policy'));
      if (url === '/peripherals/policies/second') return second();
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ data: [], pagination: { total: 0 } }) });
    }) as never);
    const { rerender } = render(<PeripheralControlTab {...baseProps} parentLink={parentLink('first')} />);
    await waitFor(() => expect(heading('First policy')).toBeInTheDocument());
    rerender(<PeripheralControlTab {...baseProps} parentLink={parentLink('second')} />);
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

describe('PeripheralControlTab — Save with no policy chosen', () => {
  it('says that a policy must be chosen, and stops saying it once one is', async () => {
    saveMock.mockClear();
    const { rerender } = render(<PeripheralControlTab {...baseProps} />);
    expect(screen.queryByText('Choose a policy to link first.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    expect(await screen.findByText('Choose a policy to link first.')).toBeInTheDocument();
    expect(await screen.findByTestId('save-blocked-hint')).toHaveTextContent('Choose a policy to link first.');
    expect(saveMock).not.toHaveBeenCalled();
    rerender(<PeripheralControlTab {...baseProps} parentLink={parentLink('chosen')} />);
    await waitFor(() => expect(screen.queryByText('Choose a policy to link first.')).toBeNull());
  });
});

describe('PeripheralControlTab — the linked policy of a parent', () => {
  it('its link takes a click in the locked form', async () => {
    fetchWithAuthMock.mockImplementation((async (url: string) => ({
      ok: true,
      json: async () => url.startsWith('/peripherals/policies/')
        ? { data: { id: 'x', name: 'No USB storage', deviceClass: 'storage', action: 'block', targetType: 'organization', isActive: true } }
        : { data: [], pagination: { total: 0 } },
    })) as never);
    // What the two classes do; jsdom has no stylesheet.
    const css = document.createElement('style');
    css.textContent = '.pointer-events-none{pointer-events:none}.pointer-events-auto{pointer-events:auto}';
    document.head.append(css);
    render(<PeripheralControlTab {...baseProps} parentLink={parentLink('9a1f0c1e-0000-4000-8000-000000000001')} />);
    const link = await screen.findByRole('link', { name: 'No USB storage' });
    // The form around it is locked. (user-event sends no click into a disabled fieldset; a browser does, to a link.)
    expect(getComputedStyle(link.closest('fieldset')!.parentElement!).pointerEvents).toBe('none');
    expect(getComputedStyle(link).pointerEvents).toBe('auto');
    css.remove();
  });
});
