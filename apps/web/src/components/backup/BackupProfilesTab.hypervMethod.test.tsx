import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BackupProfilesTab from './BackupProfilesTab';
import { fetchWithAuth } from '../../stores/auth';
import { resetHypervCheckpointAvailabilityCache } from '../../hooks/useHypervCheckpointAvailability';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const AVAILABILITY = '/backup/hyperv/checkpoint-availability';

const profile = (hyperv: Record<string, unknown>, orgId: string | null = 'org-1') => ({
  id: 'prof-1',
  orgId,
  partnerId: orgId ? null : 'partner-1',
  name: 'Hosts',
  description: null,
  selections: {
    file: { enabled: false, paths: [], excludes: [] },
    hyperv: { enabled: true, consistencyType: 'application', excludeVms: [], ...hyperv },
  },
  isActive: true,
  inUseByPolicies: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
});

const setup = (stored: ReturnType<typeof profile>, available: boolean) => {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/backup/profiles?includeInactive=true') {
      return makeJsonResponse({ data: [stored] });
    }
    if (url.startsWith(AVAILABILITY)) {
      return makeJsonResponse({ data: { available } });
    }
    if (url === '/backup/profiles/prof-1' && init?.method === 'PATCH') {
      return makeJsonResponse({ data: stored });
    }
    return makeJsonResponse({}, false, 404);
  });
};

const openEditor = async () => {
  render(<BackupProfilesTab />);
  fireEvent.click((await screen.findAllByTestId('backup-profiles-inline-edit-prof-1'))[0]!);
};

const isPatch = ([url, init]: Parameters<typeof fetchWithAuth>) =>
  url === '/backup/profiles/prof-1' && init?.method === 'PATCH';

const patchedHyperv = async () => {
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(fetchMock.mock.calls.some(isPatch)).toBe(true));
  const call = fetchMock.mock.calls.find(isPatch)!;
  return JSON.parse(String(call[1]!.body)).selections.hyperv as Record<string, unknown>;
};

describe('BackupProfilesTab Hyper-V backup method (#13125 W07b)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    vi.clearAllMocks();
    resetHypervCheckpointAvailabilityCache();
  });

  it('hides the method select while the method is unavailable, with no note for export', async () => {
    setup(profile({}), false);
    await openEditor();
    await screen.findByTestId('backup-profile-hyperv-consistency');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(`${AVAILABILITY}?orgId=org-1`));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByTestId('backup-profile-hyperv-method')).toBeNull();
    expect(screen.queryByTestId('backup-profile-hyperv-method-off-note')).toBeNull();
  });

  it('says the check failed, not that the method is off, when the availability call fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setup(profile({ method: 'checkpoint' }), true);
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).startsWith(AVAILABILITY) ? makeJsonResponse({}, false, 500) : base(input, init),
    );
    await openEditor();
    expect(await screen.findByTestId('backup-profile-hyperv-method-check-failed-note')).toBeTruthy();
    expect(screen.queryByTestId('backup-profile-hyperv-method-off-note')).toBeNull();
    expect((await patchedHyperv()).method).toBe('checkpoint');
  });

  it('saves export when a stored checkpoint is switched back', async () => {
    setup(profile({ method: 'checkpoint' }), true);
    await openEditor();
    const select = await screen.findByTestId('backup-profile-hyperv-method');
    fireEvent.change(select, { target: { value: 'export' } });
    expect(await patchedHyperv()).not.toHaveProperty('method');
  });

  it("asks availability for the profile's org", async () => {
    setup(profile({}, 'org-9'), true);
    await openEditor();
    expect(await screen.findByTestId('backup-profile-hyperv-method')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(`${AVAILABILITY}?orgId=org-9`);
  });

  it('asks without an org for a partner-wide profile', async () => {
    setup(profile({}, null), true);
    await openEditor();
    await screen.findByTestId('backup-profile-hyperv-method');
    expect(fetchMock).toHaveBeenCalledWith(AVAILABILITY);
  });

  it('saves method checkpoint', async () => {
    setup(profile({}), true);
    await openEditor();
    const select = (await screen.findByTestId('backup-profile-hyperv-method')) as HTMLSelectElement;
    expect(select.value).toBe('export');
    fireEvent.change(select, { target: { value: 'checkpoint' } });
    expect((await patchedHyperv()).method).toBe('checkpoint');
  });

  it('round-trips a stored checkpoint method through load, edit and save', async () => {
    setup(profile({ method: 'checkpoint' }), true);
    await openEditor();
    const select = (await screen.findByTestId('backup-profile-hyperv-method')) as HTMLSelectElement;
    expect(select.value).toBe('checkpoint');
    expect((await patchedHyperv()).method).toBe('checkpoint');
  });

  it('keeps a stored checkpoint method when the method is unavailable', async () => {
    setup(profile({ method: 'checkpoint' }), false);
    await openEditor();
    expect(await screen.findByTestId('backup-profile-hyperv-method-off-note')).toBeTruthy();
    expect(screen.queryByTestId('backup-profile-hyperv-method')).toBeNull();
    expect((await patchedHyperv()).method).toBe('checkpoint');
  });

  it('does not add a method to a profile that never had one', async () => {
    setup(profile({}), true);
    await openEditor();
    await screen.findByTestId('backup-profile-hyperv-method');
    expect(await patchedHyperv()).not.toHaveProperty('method');
  });

  it('keeps a stored crashConsistentFallback untouched and renders no control for it', async () => {
    setup(profile({ method: 'checkpoint', crashConsistentFallback: true }), true);
    await openEditor();
    await screen.findByTestId('backup-profile-hyperv-method');
    expect(screen.queryByTestId('backup-profile-hyperv-crash-fallback')).toBeNull();
    expect(screen.queryByText(/crash-consistent backup instead/i)).toBeNull();
    expect((await patchedHyperv()).crashConsistentFallback).toBe(true);
  });

  it('never adds crashConsistentFallback to a profile that did not have it', async () => {
    setup(profile({ method: 'checkpoint' }), true);
    await openEditor();
    await screen.findByTestId('backup-profile-hyperv-method');
    expect(await patchedHyperv()).not.toHaveProperty('crashConsistentFallback');
  });

  it('disables the consistency select with the checkpoint method', async () => {
    setup(profile({ method: 'checkpoint', consistencyType: 'crash' }), true);
    await openEditor();
    const consistency = (await screen.findByTestId('backup-profile-hyperv-consistency')) as HTMLSelectElement;
    await screen.findByTestId('backup-profile-hyperv-method');
    expect(consistency.disabled).toBe(true);
    expect((await patchedHyperv()).consistencyType).toBe('crash');
    expect(screen.queryByTestId('backup-profile-hyperv-consistency-export-help')).toBeNull();
  });

  // #13218: the export method says what application-consistent means.
  it('explains application-consistent for the export method', async () => {
    setup(profile({ method: 'export' }), true);
    await openEditor();
    const help = await screen.findByTestId('backup-profile-hyperv-consistency-export-help');
    expect(help.textContent).toMatch(/without its memory/);
    expect(help.textContent).toMatch(/fails/);
  });
});
