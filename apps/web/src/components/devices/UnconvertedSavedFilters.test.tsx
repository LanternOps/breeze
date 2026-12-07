import '@/lib/i18n';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { fetchWithAuth } from '@/stores/auth';
import { showToast } from '../shared/Toast';
import { decodeFilterFromHash } from './filterUrl';
import { UnconvertedSavedFilters, UNCONVERTED_REASONS } from './UnconvertedSavedFilters';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const rule = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }] };
const row = (over: Record<string, unknown> = {}) => ({
  id: 'filter-1', orgId: 'org-1', name: 'Web hosts', description: null, conditions: rule, reason: 'invalid_filter', details: ['Unknown field "foo"'], ...over,
});

beforeEach(() => vi.clearAllMocks());

describe('UnconvertedSavedFilters', () => {
  it('notes that more saved filters exist when the list is truncated', async () => {
    mockFetch.mockResolvedValue(response({ data: [row()], truncated: true, retryStateAvailable: true }));
    render(<UnconvertedSavedFilters />);
    const section = await screen.findByTestId('unconverted-saved-filters');
    expect(within(section).getByTestId('unconverted-saved-filters-truncated')).toHaveTextContent(
      i18n.t('devices:unconvertedFilters.truncated'),
    );
    expect(screen.queryByTestId('unconverted-saved-filters-retry-state-unavailable')).not.toBeInTheDocument();
  });

  it('notes that filters that failed conversion may be missing when the retry state could not be read', async () => {
    mockFetch.mockResolvedValue(response({ data: [row()], truncated: false, retryStateAvailable: false }));
    render(<UnconvertedSavedFilters />);
    const section = await screen.findByTestId('unconverted-saved-filters');
    expect(within(section).getByTestId('unconverted-saved-filters-retry-state-unavailable')).toHaveTextContent(
      i18n.t('devices:unconvertedFilters.retryStateUnavailable'),
    );
    expect(screen.queryByTestId('unconverted-saved-filters-truncated')).not.toBeInTheDocument();
  });

  it('shows neither note when the response carries neither field', async () => {
    mockFetch.mockResolvedValue(response({ data: [row()] }));
    render(<UnconvertedSavedFilters />);
    await screen.findByTestId('unconverted-saved-filters');
    expect(screen.queryByTestId('unconverted-saved-filters-truncated')).not.toBeInTheDocument();
    expect(screen.queryByTestId('unconverted-saved-filters-retry-state-unavailable')).not.toBeInTheDocument();
  });

  it('reads the unconverted list from the groups route', async () => {
    mockFetch.mockResolvedValue(response({ data: [row()] }));
    render(<UnconvertedSavedFilters />);
    await screen.findByTestId('unconverted-saved-filters');
    expect(mockFetch).toHaveBeenCalledWith('/device-groups/unconverted-saved-filters');
  });

  it.each(['invalid_json', 'invalid_filter', 'partner_group_reference', 'cycle', 'id_conflict', 'evaluation_failed'])(
    'has reason copy for %s', async (reason) => {
      expect(UNCONVERTED_REASONS).toContain(reason);
      mockFetch.mockResolvedValue(response({ data: [row({ reason })] }));
      render(<UnconvertedSavedFilters />);
      const item = await screen.findByTestId('unconverted-saved-filter-filter-1');
      expect(item).toHaveTextContent(i18n.t(/* i18n-dynamic */ `devices:unconvertedFilters.reasons.${reason}`));
      expect(item).toHaveTextContent('Unknown field "foo"');
    },
  );

  it('explains a failed check with its own copy, not the generic fallback', async () => {
    mockFetch.mockResolvedValue(response({ data: [row({ reason: 'classification_failed' })] }));
    render(<UnconvertedSavedFilters />);
    const item = await screen.findByTestId('unconverted-saved-filter-filter-1');
    expect(UNCONVERTED_REASONS).toContain('classification_failed');
    expect(item).toHaveTextContent('could not be checked');
    expect(item).not.toHaveTextContent(i18n.t('devices:unconvertedFilters.reasons.unknown'));
  });

  it('falls back to a generic reason for a reason it does not know', async () => {
    mockFetch.mockResolvedValue(response({ data: [row({ reason: 'something_new' })] }));
    render(<UnconvertedSavedFilters />);
    expect(await screen.findByTestId('unconverted-saved-filter-filter-1')).toHaveTextContent(i18n.t('devices:unconvertedFilters.reasons.unknown'));
  });

  it('links "Open in editor" to the Devices list with the rule in the hash', async () => {
    mockFetch.mockResolvedValue(response({ data: [row()] }));
    render(<UnconvertedSavedFilters />);
    const link = await screen.findByTestId('unconverted-saved-filter-open-filter-1');
    const href = link.getAttribute('href')!;
    expect(href.startsWith('/devices#filtersV2=')).toBe(true);
    expect(decodeFilterFromHash(href.slice('/devices'.length))).toEqual(rule);
  });

  it('offers no editor link for a rule that is not a condition group', async () => {
    mockFetch.mockResolvedValue(response({ data: [row({ reason: 'invalid_json', conditions: 'not json{' })] }));
    render(<UnconvertedSavedFilters />);
    await screen.findByTestId('unconverted-saved-filter-filter-1');
    expect(screen.queryByTestId('unconverted-saved-filter-open-filter-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('unconverted-saved-filter-download-filter-1')).toBeInTheDocument();
  });

  it('downloads the saved filter as JSON', async () => {
    mockFetch.mockResolvedValue(response({ data: [row({ description: 'Front-end hosts' })] }));
    render(<UnconvertedSavedFilters />);
    const link = await screen.findByTestId('unconverted-saved-filter-download-filter-1');
    expect(link).toHaveAttribute('download', 'saved-filter-filter-1.json');
    const href = link.getAttribute('href')!;
    expect(href.startsWith('data:application/json')).toBe(true);
    expect(JSON.parse(decodeURIComponent(href.slice(href.indexOf(',') + 1)))).toEqual({
      id: 'filter-1', name: 'Web hosts', description: 'Front-end hosts', conditions: rule,
    });
  });

  it('is hidden when the list is empty', async () => {
    mockFetch.mockResolvedValue(response({ data: [] }));
    const { container } = render(<UnconvertedSavedFilters />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
  });

  it.each([403, 404])('is hidden without a toast when the route answers %s', async (status) => {
    mockFetch.mockResolvedValue(response({ error: 'Forbidden' }, status));
    const { container } = render(<UnconvertedSavedFilters />);
    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container).toBeEmptyDOMElement();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('shows a retry when the list cannot be read', async () => {
    mockFetch.mockResolvedValueOnce(response({ error: 'boom' }, 500)).mockResolvedValueOnce(response({ data: [row()] }));
    render(<UnconvertedSavedFilters />);
    const error = await screen.findByTestId('unconverted-saved-filters-error');
    await userEvent.click(within(error).getByRole('button'));
    expect(await screen.findByTestId('unconverted-saved-filter-filter-1')).toBeInTheDocument();
  });
});
