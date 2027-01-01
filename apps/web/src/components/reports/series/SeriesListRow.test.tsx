import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  deleteSeries: vi.fn(() => Promise.resolve()),
  fetchSeriesOwnerCandidates: vi.fn(() => Promise.resolve([])),
  transferSeriesOwner: vi.fn(),
  updateSeries: vi.fn(() => Promise.resolve({})),
}));
vi.mock('./seriesApi', () => api);
const auth = vi.hoisted(() => ({ user: undefined as undefined | Record<string, unknown> }));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (s: unknown) => unknown) => selector(auth), { getState: () => auth }),
}));
vi.mock('./SeriesDrilldown', () => ({ SeriesDrilldown: () => null }));
vi.mock('../CoversCell', () => ({ CoversCell: () => <span data-testid="covers-cell-stub" /> }));

import { SeriesListRow } from './SeriesListRow';
import type { SeriesDetail } from './types';

const DETAIL = {
  series: { id: 's-1', name: 'Monthly', type: 'device_inventory', format: 'pdf', schedule: 'monthly', targetMode: 'all', ownerUserId: 'u-1', enabled: true },
  targets: [],
  orgs: [],
} as unknown as SeriesDetail;
const PAUSED = { ...DETAIL, series: { ...DETAIL.series, enabled: false } } as SeriesDetail;

const renderRow = (onChanged = vi.fn(), detail: SeriesDetail = DETAIL) =>
  render(<table><tbody><SeriesListRow detail={detail} expanded={false} onToggle={vi.fn()} onChanged={onChanged} timezone="UTC" /></tbody></table>);
const openMenu = () => fireEvent.click(screen.getByTestId('report-series-actions-s-1'));

describe('SeriesListRow actions', () => {
  beforeEach(() => vi.clearAllMocks());

  it('links Edit to the series page', () => {
    renderRow();
    openMenu();
    expect(screen.getByTestId('report-series-edit-s-1')).toHaveAttribute('href', '/reports/series/s-1');
  });

  it('deletes only after the confirm and then refreshes', async () => {
    const onChanged = vi.fn();
    renderRow(onChanged);
    openMenu();
    fireEvent.click(screen.getByTestId('report-series-delete-s-1'));
    expect(api.deleteSeries).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('series-confirm-delete'));
    await waitFor(() => expect(api.deleteSeries).toHaveBeenCalledWith('s-1', expect.objectContaining({ successMessage: 'Deleted multi-org report “Monthly”' })));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('opens the transfer-owner dialog', async () => {
    renderRow();
    openMenu();
    fireEvent.click(screen.getByTestId('report-series-transfer-s-1'));
    expect(await screen.findByTestId('series-transfer-owner-dialog')).toBeInTheDocument();
  });

  it('pauses an active series with PATCH { enabled: false } and refreshes; no Paused badge while active', async () => {
    const onChanged = vi.fn();
    renderRow(onChanged);
    expect(screen.queryByTestId('report-series-paused-covers-s-1')).toBeNull();
    openMenu();
    const pause = screen.getByTestId('report-series-pause-s-1');
    expect(pause).toHaveTextContent('Pause');
    fireEvent.click(pause);
    await waitFor(() => expect(api.updateSeries).toHaveBeenCalledWith('s-1', { enabled: false }, expect.objectContaining({ successMessage: 'Paused “Monthly”' })));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  // Pre-release sweep: the row printed Paused twice (Covers and Last-run cells).
  it('a paused series shows Paused once, in the Covers cell, and offers Resume', async () => {
    renderRow(vi.fn(), PAUSED);
    expect(screen.getByTestId('report-series-paused-covers-s-1')).toHaveTextContent('Paused');
    expect(screen.queryByTestId('report-series-paused-lastrun-s-1')).toBeNull();
    expect(screen.getAllByText('Paused')).toHaveLength(1);
    openMenu();
    const resume = screen.getByTestId('report-series-pause-s-1');
    expect(resume).toHaveTextContent('Resume');
    fireEvent.click(resume);
    await waitFor(() => expect(api.updateSeries).toHaveBeenCalledWith('s-1', { enabled: true }, expect.objectContaining({ successMessage: 'Resumed “Monthly”' })));
  });
});

describe('without the permission the server asks for', () => {
  const grant = (...actions: string[]) => actions.map((action) => ({ resource: 'reports', action }));
  const item = (name: string) => screen.getByTestId(`report-series-${name}-s-1`);
  afterEach(() => { auth.user = undefined; });

  it.each([
    ['only read', { permissions: grant('read') }, { edit: false, pause: false, transfer: false, delete: false }],
    ['write, not delete', { permissions: grant('read', 'write') }, { edit: true, pause: true, transfer: true, delete: false }],
    ['delete, not write', { permissions: grant('read', 'delete') }, { edit: false, pause: false, transfer: false, delete: true }],
    ['no access to all organizations', { permissions: grant('read', 'write', 'delete'), canManagePartnerWide: false }, { edit: false, pause: false, transfer: false, delete: false }],
  ])('%s: what is refused is disabled and says why', (_name, user, allowed) => {
    auth.user = user;
    renderRow();
    openMenu();
    for (const [name, may] of Object.entries(allowed)) {
      if (may) expect(item(name)).not.toHaveAttribute('aria-disabled', 'true');
      else {
        expect(item(name)).toHaveAttribute('aria-disabled', 'true');
        expect(item(name)).toHaveTextContent("canManagePartnerWide" in user ? 'access to all organizations' : "doesn't have the permission");
      }
    }
  });
});
