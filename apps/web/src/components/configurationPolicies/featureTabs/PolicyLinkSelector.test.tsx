import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const m = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: m.fetchWithAuth, registerOrgIdProvider: vi.fn() }));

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

  /** A stand-in for the server: `total` policies, 50 a page unless asked otherwise. */
  const serve = (total: number, fail?: (url: string) => boolean) =>
    m.fetchWithAuth.mockImplementation(async (url: string) => {
      if (fail?.(url)) return json({}, false);
      const q = new URLSearchParams(url.split('?')[1]);
      const [limit, offset] = [Number(q.get('limit') ?? 50), Number(q.get('offset') ?? 0)];
      return json({ data: rows(total).slice(offset, offset + limit), pagination: { total, limit, offset } });
    });
  const urls = () => m.fetchWithAuth.mock.calls.map(([url]) => String(url));

  it('reads the further pages, so that every policy can be chosen', async () => {
    serve(173);
    const onSelect = vi.fn();
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId={null} onSelect={onSelect} />);
    await screen.findByRole('option', { name: 'Policy 173' });
    expect(screen.queryByTestId('policy-link-selector-partial')).toBeNull();
    expect(urls()).toEqual([
      '/software-policies',
      '/software-policies?limit=100&offset=50',
      '/software-policies?limit=100&offset=150',
    ]);
    fireEvent.change(screen.getByTestId('policy-link-selector'), { target: { value: 'p173' } });
    expect(onSelect).toHaveBeenCalledWith('p173');
  });

  it('stops at a limit and names it', async () => {
    serve(2400);
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId={null} onSelect={vi.fn()} />);
    expect(await screen.findByTestId('policy-link-selector-partial', {}, { timeout: 10_000 })).toHaveTextContent('Shows 2000 of 2400');
  }, 15_000);

  it('keeps the stored policy and what was read when a later page fails, and Retry reads that page', async () => {
    let broken = true;
    serve(120, (url) => broken && url.includes('offset='));
    const onSelect = vi.fn();
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId="p119" selectedName="Browsers" onSelect={onSelect} />);
    expect(await screen.findByTestId('policy-link-selector-error')).toBeInTheDocument();
    expect(shown()).toBe('Browsers');
    expect(screen.getByRole('option', { name: 'Policy 50' })).toBeInTheDocument();
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(shown()).toBe('Policy 119'));
    expect(urls().filter((url) => url === '/software-policies')).toHaveLength(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('still shows the stored policy when nothing could be read', async () => {
    m.fetchWithAuth.mockResolvedValue(json({}, false));
    render(<PolicyLinkSelector fetchUrl="/software-policies" selectedId="p1" selectedName="Browsers" onSelect={vi.fn()} />);
    await screen.findByTestId('policy-link-selector-error');
    expect(shown()).toBe('Browsers');
  });

  it('does not let a late answer for an earlier list replace the newer one', async () => {
    const answers = new Map<string, (r: Response) => void>();
    m.fetchWithAuth.mockImplementation((url: string) => new Promise<Response>((resolve) => answers.set(url, resolve)));
    const { rerender } = render(<PolicyLinkSelector fetchUrl="/first" selectedId={null} onSelect={vi.fn()} />);
    rerender(<PolicyLinkSelector fetchUrl="/second" selectedId={null} onSelect={vi.fn()} />);
    await act(async () => answers.get('/second')!(json({ data: [{ id: 'b', name: 'Second list' }] })));
    await act(async () => answers.get('/first')!(json({ data: [{ id: 'a', name: 'First list' }] })));
    expect(screen.getByRole('option', { name: 'Second list' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'First list' })).toBeNull();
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
    await waitFor(() => expect(shown()).toBe('Stored choice, not in this list'));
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
