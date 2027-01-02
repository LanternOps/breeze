import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import { browserTimezone } from '@/lib/defaultTimezone';
import { DeviceTimezoneProvider } from '../devices/deviceTimezone';
import PatchApprovalModal from './PatchApprovalModal';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

// Every case in this file describes an already-WARM page: the scope is known
// before the modal renders, so `useJwtClaims` simply reports the same claims as
// resolved. The cold-load window (`status: 'unresolved'`) is what
// PatchApprovalModal.coldLoad.test.tsx covers, driving the real auth store.
vi.mock('../../lib/authScope', () => {
  const getJwtClaims = vi.fn();
  return {
    getJwtClaims,
    useJwtClaims: () => ({ status: 'resolved' as const, claims: getJwtClaims() }),
  };
});

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { getJwtClaims } from '../../lib/authScope';
import { showToast } from '../shared/Toast';
const getJwtClaimsMock = vi.mocked(getJwtClaims);

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const PATCH = {
  id: 'patch-1',
  title: 'Security Update',
  severity: 'critical' as const,
  source: 'Microsoft',
  os: 'Windows',
  releaseDate: '2026-04-01T00:00:00.000Z',
  approvalStatus: 'pending' as const,
};

describe('PatchApprovalModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockResolvedValue(makeJsonResponse({ id: 'patch-1', status: 'deferred' }));
    // Default: partner scope
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'partner-1', orgId: null });
  });

  it('sends deferUntil when deferring a patch', async () => {
    const deferUntilLocal = '2099-04-08T09:00';

    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId="ring-1"
        onClose={() => {}}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Defer/i }));
    fireEvent.change(screen.getByLabelText(/Defer Until/i), {
      target: { value: deferUntilLocal },
    });
    fireEvent.click(screen.getAllByRole('button', { name: /Defer/i }).at(-1)!);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/patches/patch-1/defer',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            note: '',
            ringId: 'ring-1',
            deferUntil: new Date(deferUntilLocal).toISOString(),
          }),
        })
      )
    );
  });

  it('blocks org-scoped users with a partner-level message', async () => {
    getJwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'org-1' });

    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId={null}
        onClose={() => {}}
      />
    );

    // The warning is shown up-front and the submit button is disabled.
    await screen.findByText(/patch approvals are managed at the partner level/i);
    const submit = screen.getAllByRole('button', { name: /Approve/i }).at(-1)!;
    expect(submit).toBeDisabled();

    // Even if clicked, no request fires.
    fireEvent.click(submit);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-fleet-action')).toBeNull();
  });

  it('partner user can approve partner-wide with no ring and no org context', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ id: 'patch-1', status: 'approved' }));
    getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'partner-1', orgId: null });

    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId={null}
        onClose={() => {}}
      />
    );

    const submit = screen.getAllByRole('button', { name: /Approve/i }).at(-1)!;
    expect(submit).not.toBeDisabled();
    fireEvent.click(submit);

    // Approve opens the scope-naming confirm dialog; confirm fires the POST.
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/patches/patch-1/approve',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ note: '' }),
        })
      )
    );
  });

  it('partner user can approve ring-scoped (ringId sent, no orgId in body)', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ id: 'patch-1', status: 'approved' }));

    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId="ring-1"
        onClose={() => {}}
      />
    );

    const submit = screen.getAllByRole('button', { name: /Approve/i }).at(-1)!;
    expect(submit).not.toBeDisabled();
    fireEvent.click(submit);

    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/patches/patch-1/approve',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ note: '', ringId: 'ring-1' }),
        })
      )
    );
  });

  // #5585: an already-approved row opens the modal via the row-level
  // Unapprove action, which must default straight into 'decline' rather than
  // the ordinary 'approve' default.
  it('opens on the decline tab when initialAction is decline', async () => {
    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId={null}
        initialAction="decline"
        onClose={() => {}}
      />
    );

    expect(screen.getByTestId('patch-approval-action-decline')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('patch-approval-action-approve')).toHaveAttribute('aria-pressed', 'false');
  });

  it('names the action Unapprove when opened on an approved patch in decline', async () => {
    render(
      <PatchApprovalModal
        open
        patch={{ ...PATCH, approvalStatus: 'approved' as const }}
        ringId={null}
        initialAction="decline"
        onClose={() => {}}
      />
    );

    expect(screen.getByRole('heading', { name: 'Unapprove patch' })).toBeTruthy();
    expect(screen.getByTestId('patch-approval-submit')).toHaveTextContent('Unapprove');
  });

  it('offers only unapprove, with no decision cards, when opened from Unapprove', async () => {
    render(
      <PatchApprovalModal
        open
        patch={{ ...PATCH, approvalStatus: 'approved' as const }}
        ringId={null}
        initialAction="decline"
        onClose={() => {}}
      />
    );

    expect(screen.queryByTestId('patch-approval-action-approve')).toBeNull();
    expect(screen.queryByTestId('patch-approval-action-decline')).toBeNull();
    expect(screen.queryByTestId('patch-approval-action-defer')).toBeNull();
    expect(screen.getByTestId('patch-unapprove-summary')).toBeTruthy();
    expect(screen.getByTestId('patch-approval-submit')).toHaveTextContent('Unapprove');
  });

  it.each([[false, /^Approval removed\. /], [true, /^Approval removed in all update rings\. /]])(
    'after Unapprove it says that the approval was removed, not that the patch was declined (all rings: %s)',
    async (allRings, text) => {
      render(<PatchApprovalModal open patch={{ ...PATCH, approvalStatus: 'approved' as const }} ringId={null} initialAction="decline" onClose={() => {}} />);
      if (allRings) fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(screen.getByTestId('patch-approval-submit'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: expect.stringMatching(text) })));
    },
  );

  it('proposes 09:00 in the user\'s own time in a week, tells what a deferral does, and hands the date on', async () => {
    const onSubmit = vi.fn();
    render(<PatchApprovalModal open patch={PATCH} ringId={null} onClose={() => {}} onSubmit={onSubmit} />);
    fireEvent.click(screen.getByTestId('patch-approval-action-defer'));
    expect(screen.getByTestId('patch-approval-action-defer')).toHaveTextContent('not installed by a ring before the date');
    const input = screen.getByLabelText(/Defer Until/i) as HTMLInputElement;
    const proposed = new Date(input.value);
    expect([proposed.getHours(), proposed.getMinutes()]).toEqual([9, 0]);
    expect(input.value).toMatch(/T09:00$/);
    fireEvent.click(screen.getByTestId('patch-approval-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('patch-1', 'defer', '', proposed.toISOString()));
  });

  it('refuses a deferral to a time that has passed: it would do nothing', async () => {
    render(<PatchApprovalModal open patch={PATCH} ringId={null} onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('patch-approval-action-defer'));
    fireEvent.change(screen.getByLabelText(/Defer Until/i), { target: { value: '2020-01-01T09:00' } });
    fireEvent.click(screen.getByTestId('patch-approval-submit'));
    expect(await screen.findByText(/Choose a time in the future/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('on the page of a device, whose site has a time zone', () => {
    const ZONE = 'Asia/Kolkata';
    const openDefer = (zone: string | undefined, onSubmit = vi.fn()) => {
      // Still 3 March in UTC, already 4 March at the site.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-03T20:59:30.000Z') });
      render(
        <DeviceTimezoneProvider value={zone}>
          <PatchApprovalModal open patch={PATCH} ringId={null} initialAction="defer" onClose={() => {}} onSubmit={onSubmit} />
        </DeviceTimezoneProvider>
      );
      return screen.getByLabelText(/Defer Until/i);
    };
    beforeEach(() => expect(browserTimezone()).not.toBe(ZONE));
    afterEach(() => { vi.useRealTimers(); });

    it('proposes 09:00 of the site in a week, names the zone, and sends that moment', async () => {
      const onSubmit = vi.fn();
      const input = openDefer(ZONE, onSubmit);
      expect(input).toHaveValue('2026-03-11T09:00');
      expect(input).toHaveAccessibleDescription(`Times are in the time zone of the device: ${ZONE}`);
      fireEvent.click(screen.getByTestId('patch-approval-submit'));
      await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('patch-1', 'defer', '', '2026-03-11T03:30:00.000Z'));
      expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)).deferUntil).toBe('2026-03-11T03:30:00.000Z');
    });

    it('takes the clock of the site to tell whether a time has passed', async () => {
      // 10:59 at the site now, before any other clock of the world: 10:30 has passed there, and not yet for a browser elsewhere.
      const input = openDefer('Pacific/Kiritimati');
      fireEvent.change(input, { target: { value: '2026-03-04T10:30' } });
      fireEvent.click(screen.getByTestId('patch-approval-submit'));
      expect(await screen.findByText(/Choose a time in the future/)).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('stays on the clock of the browser, and names no zone, where the site has none', () => {
      const input = openDefer(undefined);
      const inAWeek = new Date();
      inAWeek.setDate(inAWeek.getDate() + 7);
      expect(input).toHaveValue(`${inAWeek.getFullYear()}-${String(inAWeek.getMonth() + 1).padStart(2, '0')}-${String(inAWeek.getDate()).padStart(2, '0')}T09:00`);
      expect(input).not.toHaveAttribute('aria-describedby');
      expect(screen.queryByText(/time zone of the device/)).toBeNull();
    });
  });

  it('keeps the Review Patch title for decline on a pending patch', async () => {
    render(
      <PatchApprovalModal open patch={PATCH} ringId={null} initialAction="decline" onClose={() => {}} />
    );
    expect(screen.getByRole('heading', { name: 'Review Patch' })).toBeTruthy();
    expect(screen.getByTestId('patch-approval-submit')).toHaveTextContent('Decline');
  });

  it('declining does not require the scope-naming confirm dialog', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ id: 'patch-1', status: 'declined' }));

    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId="ring-1"
        initialAction="decline"
        onClose={() => {}}
      />
    );

    fireEvent.click(screen.getAllByRole('button', { name: /Decline/i }).at(-1)!);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/patches/patch-1/decline',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ note: '', ringId: 'ring-1' }),
        })
      )
    );
    expect(screen.queryByTestId('confirm-fleet-action')).toBeNull();
  });

  it('checking "clear all ring approvals" sends allRings and omits ringId', async () => {
    fetchMock.mockResolvedValue(makeJsonResponse({ id: 'patch-1', status: 'declined', allRings: true }));

    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId="ring-1"
        initialAction="decline"
        onClose={() => {}}
      />
    );

    fireEvent.click(screen.getByLabelText(/clear all ring approvals/i));
    fireEvent.click(screen.getAllByRole('button', { name: /Decline/i }).at(-1)!);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/patches/patch-1/decline',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ note: '', allRings: true }),
        })
      )
    );
  });

  it('does not show the "clear all ring approvals" checkbox for approve/defer', () => {
    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId={null}
        onClose={() => {}}
      />
    );

    expect(screen.queryByLabelText(/clear all ring approvals/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Defer/i }));
    expect(screen.queryByLabelText(/clear all ring approvals/i)).toBeNull();
  });

  it('resets the allRings checkbox when the modal reopens', () => {
    const { rerender } = render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId="ring-1"
        initialAction="decline"
        onClose={() => {}}
      />
    );

    fireEvent.click(screen.getByLabelText(/clear all ring approvals/i));
    expect(screen.getByLabelText(/clear all ring approvals/i)).toBeChecked();

    rerender(
      <PatchApprovalModal
        open={false}
        patch={PATCH}
        ringId="ring-1"
        initialAction="decline"
        onClose={() => {}}
      />
    );
    rerender(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId="ring-1"
        initialAction="decline"
        onClose={() => {}}
      />
    );

    expect(screen.getByLabelText(/clear all ring approvals/i)).not.toBeChecked();
  });

  it('surfaces backend approval errors instead of a generic message', async () => {
    fetchMock.mockResolvedValueOnce(makeJsonResponse({ error: 'Ring access denied' }, false, 403));

    render(
      <PatchApprovalModal
        open
        patch={PATCH}
        ringId="ring-1"
        onClose={() => {}}
      />
    );

    // Click the main Approve submit button — this opens the scope-naming ConfirmDialog.
    fireEvent.click(screen.getAllByRole('button', { name: /Approve/i }).at(-1)!);

    // The ConfirmDialog now shows; confirm via testid to fire the actual POST.
    fireEvent.click(await screen.findByTestId('confirm-fleet-action'));

    expect(await screen.findByText('Ring access denied')).toBeTruthy();
  });

  describe('approve confirm wording (#9531)', () => {
    const openConfirm = async () => {
      fireEvent.click(screen.getAllByRole('button', { name: /Approve/i }).at(-1)!);
      await screen.findByTestId('confirm-fleet-action');
    };

    it('ring selected: names the device count and the ring, not a single org (#9634)', async () => {
      render(
        <PatchApprovalModal open patch={PATCH} ringId="ring-1" ringName="Pilot" ringDeviceCount={5} onClose={() => {}} />
      );
      await openConfirm();
      expect(screen.getByText('Approve “Security Update” on 5 devices across all organizations in ring Pilot?')).toBeTruthy();
      expect(screen.queryByText(/Acme/)).toBeNull();
    });

    it('ring selected but ring name unknown: falls back to generic ring wording (#9634)', async () => {
      render(
        <PatchApprovalModal open patch={PATCH} ringId="ring-1" ringName={null} ringDeviceCount={5} onClose={() => {}} />
      );
      await openConfirm();
      expect(screen.getByText('Approve “Security Update” on 5 devices across all organizations in ring (unnamed)?')).toBeTruthy();
    });

    it('ring selected, 1 device: singular wording (#9634)', async () => {
      render(
        <PatchApprovalModal open patch={PATCH} ringId="ring-1" ringName="Pilot" ringDeviceCount={1} onClose={() => {}} />
      );
      await openConfirm();
      expect(screen.getByText('Approve “Security Update” on 1 device across all organizations in ring Pilot?')).toBeTruthy();
    });

    it('no ring: says partner-wide, with no "1 device" and no org name', async () => {
      render(
        <PatchApprovalModal open patch={PATCH} ringId={null} ringDeviceCount={null} onClose={() => {}} />
      );
      await openConfirm();
      expect(screen.getByText('Approve “Security Update” for all organizations under your partner?')).toBeTruthy();
      expect(screen.queryByText(/1 device/)).toBeNull();
    });
  });
});

it('stays open on Escape while its request is under way', async () => {
  getJwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'partner-1', orgId: null });
  fetchMock.mockReset();
  fetchMock.mockReturnValue(new Promise(() => {}));
  const onClose = vi.fn();
  render(<PatchApprovalModal open patch={PATCH} ringId="ring-1" initialAction="decline" onClose={onClose} />);
  await userEvent.click(screen.getAllByRole('button', { name: /Decline/i }).at(-1)!);
  expect(fetchMock).toHaveBeenCalled();
  await userEvent.keyboard('{Escape}');
  expect(onClose).not.toHaveBeenCalled();
});
