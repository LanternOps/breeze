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
