import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const m = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: m.fetchWithAuth }));

import FeatureTabShell from './FeatureTabShell';
import PolicyLinkSelector from './PolicyLinkSelector';
import { FeatureDirtyReporterContext } from './featureEditing';

const json = (payload: unknown, ok = true) =>
  ({ ok, status: ok ? 200 : 500, json: async () => payload }) as unknown as Response;

describe('PolicyLinkSelector when the policies cannot be read', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows an error with Retry, not an empty list, and reads again on Retry', async () => {
    const reporter = vi.fn();
    m.fetchWithAuth.mockResolvedValueOnce(json({}, false));
    render(
      <FeatureDirtyReporterContext.Provider value={reporter}>
        <FeatureTabShell title="T" description="d" icon={<span />} isConfigured saving={false} onSave={vi.fn()}>
          <PolicyLinkSelector fetchUrl="/software-policies" selectedId="p1" onSelect={vi.fn()} />
        </FeatureTabShell>
      </FeatureDirtyReporterContext.Provider>,
    );

    const alert = await screen.findByTestId('policy-link-selector-error');
    expect(alert).toHaveTextContent('Failed to fetch policies');
    expect(alert).toHaveTextContent('The current choice is kept.');
    expect(screen.queryByText('No existing policies found.')).toBeNull();

    m.fetchWithAuth.mockResolvedValueOnce(json({ data: [{ id: 'p1', name: 'Browsers' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByTestId('policy-link-selector')).toHaveValue('p1');
    expect(screen.queryByTestId('policy-link-selector-error')).toBeNull();
    // Reading again is not an unsaved edit.
    expect(reporter).not.toHaveBeenCalledWith(true);
  });

  it('does not speak of a current choice when there is none', async () => {
    m.fetchWithAuth.mockRejectedValueOnce(new Error('network'));
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId={null} onSelect={vi.fn()} />);

    expect(await screen.findByTestId('policy-link-selector-error')).not.toHaveTextContent('current choice');
  });

  it('still says that there are none when the list is empty', async () => {
    m.fetchWithAuth.mockResolvedValueOnce(json({ data: [] }));
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId={null} onSelect={vi.fn()} />);

    expect(await screen.findByText('No existing policies found.')).toBeInTheDocument();
  });
});

describe('PolicyLinkSelector when the list holds only a part', () => {
  beforeEach(() => vi.clearAllMocks());
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, name: `Policy ${i + 1}` }));
  const shown = () => screen.getByTestId<HTMLSelectElement>('policy-link-selector').selectedOptions[0]!.textContent;

  it('says how many of how many can be chosen', async () => {
    m.fetchWithAuth.mockResolvedValueOnce(json({ data: rows(50), pagination: { page: 1, limit: 50, total: 73 } }));
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId={null} onSelect={vi.fn()} />);
    expect(await screen.findByTestId('policy-link-selector-partial')).toHaveTextContent('Shows 50 of 73');
  });

  it('says nothing when it holds all, also with one policy left out on purpose', async () => {
    m.fetchWithAuth.mockResolvedValueOnce(json({ data: rows(3), pagination: { page: 1, limit: 50, total: 3 } }));
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId={null} onSelect={vi.fn()} excludeId="p2" />);
    await screen.findByTestId('policy-link-selector');
    expect(screen.queryByTestId('policy-link-selector-partial')).toBeNull();
  });

  it('shows a stored policy outside of the list by its name, never as unset', async () => {
    m.fetchWithAuth.mockResolvedValueOnce(json({ data: rows(2) }));
    const props = { fetchUrl: '/software-policies', selectedId: 'gone', onSelect: vi.fn() };
    const { rerender } = render(<PolicyLinkSelector {...props} />);
    expect(await screen.findByTestId('policy-link-selector')).toHaveValue('gone');
    expect(shown()).toBe('Stored choice, not in this list');
    rerender(<PolicyLinkSelector {...props} selectedName="Browsers" />);
    expect(shown()).toBe('Browsers');
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it('shows the stored policy also when the list is empty', async () => {
    m.fetchWithAuth.mockResolvedValueOnce(json({ data: [] }));
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId="gone" onSelect={vi.fn()} />);
    expect(await screen.findByTestId('policy-link-selector')).toHaveValue('gone');
    expect(screen.queryByText('No existing policies found.')).toBeNull();
  });
});
