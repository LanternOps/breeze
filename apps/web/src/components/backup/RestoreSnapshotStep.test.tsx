import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import RestoreSnapshotStep, { SeedRestoreNotice } from './RestoreSnapshotStep';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const snapshot = { id: 'part', deviceId: 'dev' };
const point = { id: 'series', baseSnapshotDbId: snapshot.id, outstandingFiles: 2 };
const series = () => Response.json({ data: [point] });
const folders = () => Response.json({ pendingRoots: ['/Photos'], pendingRootsTruncated: false });

describe('SeedRestoreNotice', () => {
  it('keeps folders open and connected to the toggle for an equivalent snapshot', async () => {
    const fetch = vi.mocked(fetchWithAuth).mockReset();
    fetch.mockResolvedValueOnce(series()).mockResolvedValueOnce(folders())
      .mockResolvedValueOnce(series()).mockResolvedValue(Response.json({ data: [] }));
    const { rerender } = render(<SeedRestoreNotice snapshot={snapshot} />);
    const toggle = await screen.findByTestId('seed-folders-toggle');
    fireEvent.click(toggle);
    // The rate-limited request must also survive refresh while still in flight.
    rerender(<SeedRestoreNotice snapshot={{ ...snapshot }} />);
    expect(fetch).toHaveBeenCalledTimes(2);
    const folder = await screen.findByTestId('seed-folder');
    rerender(<SeedRestoreNotice snapshot={{ ...snapshot }} />);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(folder).toBeVisible();
    expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toContainElement(folder);
  });

  it('hides the previous folders and counts immediately on a different selection', async () => {
    vi.mocked(fetchWithAuth).mockReset().mockResolvedValueOnce(series()).mockResolvedValueOnce(folders())
      .mockResolvedValueOnce(series()).mockResolvedValue(Response.json({ data: [] }));
    const { rerender } = render(<SeedRestoreNotice snapshot={snapshot} />);
    fireEvent.click(await screen.findByTestId('seed-folders-toggle'));
    expect(await screen.findByTestId('seed-folder')).toBeVisible();
    rerender(<SeedRestoreNotice snapshot={{ ...snapshot, id: 'other' }} />);
    expect(screen.queryByTestId('seed-folder')).toBeNull();
    expect(screen.queryByTestId('seed-restore-outstanding')).toBeNull();
  });

  it.each([
    [true, 1843211, 'Files covered: 612,004 / 1,843,211', undefined],
    [true, 612000, 'Files covered: 612,000 / 612,000', undefined],
    [true, 612000, 'Files covered: 612,000 / 612,000', 612000],
    [true, 612000, 'Files covered: 502,000 / 612,000', 502000],
    [false, 1843211, 'Files covered: 612,004', undefined],
  ])(
    'says how much is covered, with a total only once it is known (%s)', async (inventoryComplete, filesInventoried, text, filesCoveredOnly) => {
      vi.mocked(fetchWithAuth).mockReset().mockResolvedValue(Response.json({ data: [{
        id: 'series', baseSnapshotDbId: snapshot.id, outstandingFiles: 3,
        filesCovered: 612004, filesCoveredOnly, filesInventoried, inventoryComplete,
      }] }));
      render(<SeedRestoreNotice snapshot={snapshot} />);
      expect((await screen.findByTestId('seed-restore-files')).textContent).toBe(text);
      expect(screen.getByTestId('seed-restore-outstanding').textContent).toBe('Files that could not be backed up (3)');
    });

  it.each([409, 422])('keeps a %s refusal visible without retrying on reopen', async status => {
    const fetch = vi.mocked(fetchWithAuth).mockReset();
    fetch.mockResolvedValueOnce(series()).mockResolvedValue(new Response(null, { status }));
    render(<SeedRestoreNotice snapshot={snapshot} />);
    const toggle = await screen.findByTestId('seed-folders-toggle');
    fireEvent.click(toggle);
    expect(await screen.findByTestId('seed-folders-refused')).toHaveTextContent(
      status === 409 ? /Seeding status changed/ : /multiple parts/
    );
    expect(screen.queryByTestId('seed-folders-retry')).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['429', 'network'])('offers a working retry after %s', async failure => {
    const fetch = vi.mocked(fetchWithAuth).mockReset().mockResolvedValueOnce(series());
    if (failure === 'network') fetch.mockRejectedValueOnce(new TypeError());
    else fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
    fetch.mockResolvedValueOnce(folders()).mockResolvedValueOnce(series());
    render(<SeedRestoreNotice snapshot={snapshot} />);
    fireEvent.click(await screen.findByTestId('seed-folders-toggle'));
    fireEvent.click(await screen.findByTestId('seed-folders-retry'));
    expect(await screen.findByTestId('seed-folder')).toHaveTextContent('/Photos');
    expect(screen.queryByTestId('seed-folders-retry')).toBeNull();
  });
});

describe('RestoreSnapshotStep', () => {
  it('writes the time of a snapshot as the other backup pages do (SB20)', () => {
    const taken = { id: 'snap-1', label: 'Nightly', deviceId: 'dev', createdAt: new Date(2027, 0, 1, 20, 27, 32).toISOString() };
    render(
      <RestoreSnapshotStep
        groups={[{ key: 'dev', deviceName: 'SRV01', snapshots: [taken] }]}
        deviceKey="dev"
        onDeviceChange={vi.fn()}
        snapshotId=""
        onSnapshotChange={vi.fn()}
        formatBytes={String}
      />,
    );
    expect(screen.getByTestId('restore-snapshot')).toHaveTextContent('Jan 1, 2027, 08:27 PM');
  });
});
