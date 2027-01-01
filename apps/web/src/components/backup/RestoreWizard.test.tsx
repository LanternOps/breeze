import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RestoreWizard from './RestoreWizard';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import { clearUnansweredActions } from '../../lib/unansweredActions';

const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

const authState = vi.hoisted(() => ({ user: null as { mfaEnabled?: boolean; permissions?: object[] } | null }));
/** Every permission, unless a test says otherwise. */
const permissions: object[] = [{ resource: '*', action: '*' }];
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  restoreAccessTokenFromCookie: vi.fn(async () => true),
  useAuthStore: (selector: (state: typeof authState) => unknown) => selector(authState),
}));
const showToastMock = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (input: unknown) => showToastMock(input) }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

describe('RestoreWizard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearUnansweredActions();
    authState.user = { mfaEnabled: true, permissions };
  });

  describe('partial restore', () => {
    const complete = { id: 'full', deviceId: 'a', label: 'Complete copy' };
    const partial = { id: 'part', deviceId: 'a', label: 'Earlier', coverageKind: 'seed_checkpoint' };
    const other = { id: 'other', deviceId: 'b', label: 'Other device' };
    const click = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
    const posts = () => fetchMock.mock.calls
      .filter(([url, init]) => url === '/backup/restore' && init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)));

    beforeEach(() => {
      fetchMock.mockImplementation(async input => {
        if (input === '/backup/snapshots') return makeJsonResponse({ data: [complete, partial, other] });
        if (String(input).endsWith('/browse')) {
          return makeJsonResponse({ data: [{ name: 'report.txt', path: '/report.txt', type: 'file' }] });
        }
        if (input === '/backup/restore') return makeJsonResponse({ id: 'job', status: 'pending' });
        return makeJsonResponse({ data: [] });
      });
    });

    it('restores the snapshot that a job made when it was opened from that job, not the id of the job', async () => {
      const made = { id: 'snap-of-job', deviceId: 'a', label: 'Of the job', jobId: 'job-7' };
      const served = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => (input === '/backup/snapshots'
        ? makeJsonResponse({ data: [complete, made] }) : served(input, init)));
      render(<RestoreWizard orgId="org-1" initialSnapshotId="job-7" />);
      await screen.findByTestId('restore-device-select');
      click(/Review/i);
      click(/Start restore/i);
      await screen.findByTestId('restore-success-banner');
      expect(posts()).toEqual([expect.objectContaining({ snapshotId: 'snap-of-job' })]);
      expect(JSON.stringify(posts())).not.toContain('job-7');
    });

    it.each([
      ['may not run anything on devices', [{ resource: 'backup', action: 'read' }], true],
      ['may not read backups', [{ resource: 'devices', action: 'execute' }], true],
      ['is not known yet', undefined, false],
    ])('shows no Start when the role %s, and says so only when it is known', async (_name, held, said) => {
      authState.user = { mfaEnabled: true, permissions: held };
      render(<RestoreWizard orgId="org-1" initialSnapshotId="full" />);
      await screen.findByTestId('restore-device-select');
      click(/Review/i);
      expect(screen.queryByRole('button', { name: /Start restore/i })).toBeNull();
      if (said) expect(screen.getByTestId('restore-missing')).toHaveTextContent('Your role does not allow you to start a restore.');
      else expect(screen.queryByTestId('restore-missing')).toBeNull();
    });

    it('starts with exactly the permissions that the server asks for', async () => {
      authState.user = { mfaEnabled: true, permissions: [{ resource: 'backup', action: 'read' }, { resource: 'devices', action: 'execute' }] };
      render(<RestoreWizard orgId="org-1" initialSnapshotId="full" />);
      await screen.findByTestId('restore-device-select');
      click(/Review/i);
      expect(screen.getByRole('button', { name: /Start restore/i })).toBeEnabled();
    });

    it('keeps the label "Device" apart from its choice', async () => {
      render(<RestoreWizard orgId="org-1" />);
      await screen.findByTestId('restore-device-select');
      // The gap of the block around it is a margin, which an inline label does not take.
      expect(screen.getByText('Device', { selector: 'label' })).toHaveClass('block');
    });

    async function pickFile() {
      click(/Select files/i);
      fireEvent.click(await screen.findByRole('checkbox', { name: /report.txt/ }));
    }

    it.each(['snapshot', 'device', 'submit'])('keeps the scope after a manual pick or deep link (%s)', async action => {
      render(<RestoreWizard orgId="org-1" initialSnapshotId={action === 'device' ? 'part' : undefined} />);
      const select = await screen.findByTestId('restore-device-select');
      if (action !== 'device') {
        fireEvent.change(select, { target: { value: 'a' } });
        click(/Earlier/);
      }
      await pickFile();
      if (action !== 'submit') {
        click(/Select snapshot/i);
        if (action === 'device') {
          fireEvent.change(screen.getByTestId('restore-device-select'), { target: { value: 'b' } });
        } else {
          click(/Complete copy/);
        }
        expect(screen.getByRole('button', { name: /5\. Review/i })).toBeDisabled();
        expect(posts()).toEqual([]);
        if (action === 'device') {
          await pickFile();
        } else {
          click(/Restore type/i);
          fireEvent.click(screen.getByTestId('restore-type-full'));
        }
      }
      click(/Review/i);
      click(/Start restore/i);
      await screen.findByTestId('restore-success-banner');
      expect(posts()).toEqual([expect.objectContaining({
        snapshotId: action === 'submit' ? 'part' : action === 'device' ? 'other' : 'full',
        restoreType: action === 'snapshot' ? 'full' : 'selective',
        selectedPaths: action === 'snapshot' ? [] : ['/report.txt'],
      })]);
    });

    it('blocks Start when a second list response replaces the partial selection', async () => {
      let resolveList!: (response: Response) => void;
      const reload = new Promise<Response>(resolve => { resolveList = resolve; });
      fetchMock.mockImplementation(async input => {
        if (input === '/backup/snapshots') return reload;
        if (String(input).endsWith('/browse')) {
          return makeJsonResponse({ data: [{ name: 'report.txt', path: '/report.txt', type: 'file' }] });
        }
        return makeJsonResponse({ data: [] });
      }).mockResolvedValueOnce(makeJsonResponse({ data: [partial, complete] }));
      // StrictMode runs the mount effect twice, giving us two real list reads.
      render(<StrictMode><RestoreWizard orgId="org-1" /></StrictMode>);
      await screen.findByTestId('seed-restore-notice');
      await pickFile();
      click(/Review/i);
      expect(screen.getByRole('button', { name: /Start restore/i })).toBeEnabled();
      await act(async () => resolveList(makeJsonResponse({ data: [complete] })));
      expect(screen.getByTestId('restore-review-snapshot')).toHaveTextContent('Complete copy');
      expect(screen.getByRole('button', { name: /Start restore/i })).toBeDisabled();
      expect(screen.getByTestId('restore-missing')).toHaveTextContent('Choose at least one file or folder to continue.');
    });
  });

  describe('the steps (F27)', () => {
    const step = (name: RegExp) => screen.getByRole('button', { name });
    beforeEach(() => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/snapshots') {
          return makeJsonResponse({ data: ['a', 'b'].map((id) => ({ id: `row-${id}`, jobId: `job-${id}`, label: `Copy ${id}`, deviceId: `dev-${id}`, deviceName: `SRV-${id}` })) });
        }
        if (url === '/backup/restore?limit=6') {
          return makeJsonResponse({ data: [{ id: 'job', snapshotId: 'row-a', deviceId: 'dev-a', deviceName: 'SRV-a', restoreType: 'full', status: 'failed', createdAt: '2026-03-28T10:00:00.000Z', updatedAt: '2026-03-28T10:00:00.000Z' }] });
        }
        return makeJsonResponse({ data: [] });
      });
    });

    it('open one after the other, and the reason stands beside Continue', async () => {
      render(<RestoreWizard orgId="org-1" />);
      const device = await screen.findByTestId('restore-device-select');
      expect(step(/1\. /)).toHaveAttribute('aria-current', 'step');
      for (const later of [/2\. /, /3\. /, /4\. /, /5\. /]) expect(step(later)).toBeDisabled();
      expect(screen.getByTestId('restore-missing')).toHaveTextContent('Choose a snapshot to continue.');

      fireEvent.change(device, { target: { value: 'dev-b' } });
      expect(screen.queryByTestId('restore-missing')).toBeNull();
      expect(step(/5\. /)).toBeEnabled();
      fireEvent.click(step(/2\. /));
      fireEvent.click(step(/Selective restore/i));
      expect(step(/3\. /)).toBeEnabled();
      expect(step(/4\. /)).toBeDisabled();
      expect(step(/4\. /)).toHaveAttribute('title', 'Choose at least one file or folder to continue.');
    });

    it('takes a snapshot named by the backup job that made it (F41)', async () => {
      render(<RestoreWizard orgId="org-1" initialSnapshotId="job-b" />);
      expect(await screen.findByTestId('restore-device-select')).toHaveValue('dev-b');
      expect(screen.queryByTestId('restore-carried-snapshot-missing')).toBeNull();
      fireEvent.click(step(/5\. /));
      expect(screen.getByTestId('restore-review-snapshot')).toHaveTextContent('Copy b');
    });

    it('names the device of an earlier restore as a link to it, and its state in words (SF9)', async () => {
      render(<RestoreWizard orgId="org-1" />);
      const links = await screen.findAllByRole('link', { name: 'SRV-a' });
      expect(links.map((link) => link.getAttribute('href'))).toEqual(['/devices/dev-a', '/devices/dev-a']);
      expect(screen.getByTestId('restore-history-status-job')).toHaveTextContent('Failed');
    });
  });

  it('keeps an older incomplete backup marked without a matching series', async () => {
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/snapshots') return makeJsonResponse({ data: [
        { id: 'old', deviceId: 'dev', label: 'Old', coverageKind: 'seed_checkpoint', bareMetalRestorable: true },
      ] });
      if (String(input).includes('seed-series')) return makeJsonResponse({}, false);
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    expect(await screen.findByTestId('seed-restore-notice')).toHaveTextContent('Incomplete backup');
    expect(screen.queryByTestId('seed-folders-toggle')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    expect(screen.getByTestId('restore-type-full')).toBeDisabled();
  });

  it('marks incomplete backups and keeps the newer complete snapshot first', async () => {
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/snapshots') return makeJsonResponse({ data: [
        { id: 'new', deviceId: 'dev', label: 'Newest' },
        { id: 'part', deviceId: 'dev', label: 'Earlier', coverageKind: 'seed_checkpoint' },
      ] });
      if (input === '/backup/seed-series/series/outstanding') {
        return makeJsonResponse({ pendingRoots: ['/<img src=x>'], pendingRootsTruncated: true });
      }
      if (input === '/backup/seed-series?deviceId=dev') return makeJsonResponse({ data: [
        { baseSnapshotDbId: 'new', lastAdvanceAt: null },
        { id: 'series', baseSnapshotDbId: 'part', lastAdvanceAt: '2026-10-20T10:00:00Z', outstandingFiles: 7 },
      ] });
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    const partial = await screen.findByRole('button', { name: /Earlier.*Incomplete backup/ });
    expect(screen.queryByTestId('seed-restore-notice')).toBeNull();
    fireEvent.click(partial);
    expect(await screen.findByText('Files that could not be backed up (7)')).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/outstanding'))).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Folders not yet backed up' }));
    expect(screen.getByTestId('seed-folders-loading')).toBeTruthy();
    expect((await screen.findByText('/<img src=x>')).tagName).toBe('LI');
    expect(screen.getByRole('list', { name: 'Folders not yet backed up' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('seed-folders-truncated')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    expect(screen.getByRole('button', { name: /Full restore/i })).toBeDisabled();
    expect(screen.getByTestId('seed-restore-notice').textContent).toContain('Only listed files');
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    expect(screen.getByTestId('restore-wizard-current-dir')).toBeTruthy();
  });

  it.each([
    ['private_checkpoint', 'Choose a complete backup.'],
    ['checkpoint_not_ready', 'This checkpoint is not ready'],
    ['checkpoint_selective_only', 'Only listed files'],
  ])('explains a server refusal for an unmarked checkpoint %s', async (code, reason) => {
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'old', label: 'Earlier' }] });
      if (input === '/backup/restore') return makeJsonResponse({ code, error: 'Server refusal' }, false, 409);
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Earlier');
    for (let i = 0; i < 4; i++) fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));
    expect((await screen.findByTestId('restore-refusal')).textContent).toContain(reason);
  });

  it.each([true, false])('explains a private restore point on an old link (still listed %s)', async listed => {
    fetchMock.mockImplementation(async input => {
      if (input === '/backup/snapshots') return makeJsonResponse({data: listed ? [{id: 'old', label: 'Earlier'}] : []});
      if (String(input).startsWith('/backup/snapshots/old')) return makeJsonResponse({code: 'private_checkpoint'}, false, 409);
      return makeJsonResponse({data: []});
    });
    render(<RestoreWizard orgId="org-1" initialSnapshotId="old" />);
    expect(await screen.findByText(/This is only part of a backup.*Choose a complete backup/)).toBeVisible();
    expect(screen.queryByText('Earlier')).toBeNull();
    expect(screen.getByRole('button', {name: /Continue/i})).toBeDisabled();
  });

  it('explains why the complete restore point is still available', async () => {
    fetchMock.mockImplementation(async input => makeJsonResponse({data: input === '/backup/snapshots'
      ? [{id: 'point', label: 'Complete', seedProtectedSince: '2026-12-18T12:00:00Z'}] : []}));
    render(<RestoreWizard orgId="org-1" />);
    expect(await screen.findByTestId('restore-point-protected')).toHaveTextContent(
      /Kept past its expiry date since .*2026.*Breeze removes it after a newer complete backup is verified./);
  });

  it('shows restore history and renders the latest restore job after creation', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            {
              id: 'snap-1',
              label: 'Server snapshot',
              deviceName: 'RECEPTION-PC',
              status: 'Ready',
              size: '4 GB',
            },
          ],
        });
      }

      if (url === '/backup/snapshots/snap-1/browse') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({
          data: [
            {
              id: 'restore-1',
              snapshotId: 'snap-1',
              deviceId: 'device-1',
              deviceName: 'FRONT-DESK-01',
              restoreType: 'full',
              status: 'completed',
              targetPath: null,
              createdAt: '2026-03-31T10:00:00.000Z',
              updatedAt: '2026-03-31T10:10:00.000Z',
              startedAt: '2026-03-31T10:01:00.000Z',
              completedAt: '2026-03-31T10:10:00.000Z',
              restoredSize: 2048,
              restoredFiles: 3,
              errorSummary: null,
              resultDetails: { status: 'completed' },
            },
          ],
        });
      }

      if (url === '/backup/restore' && method === 'POST') {
        return makeJsonResponse({
          id: 'restore-2',
          snapshotId: 'snap-1',
          deviceId: 'device-1',
          restoreType: 'full',
          status: 'pending',
          targetPath: null,
          createdAt: '2026-03-31T11:00:00.000Z',
          updatedAt: '2026-03-31T11:00:00.000Z',
          startedAt: null,
          completedAt: null,
          restoredSize: null,
          restoredFiles: null,
          commandId: 'cmd-1',
          errorSummary: null,
          resultDetails: null,
        });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);

    await screen.findByText('Restore Wizard');
    expect(await screen.findByText('Recent restore history')).toBeTruthy();
    expect(screen.getByTestId('restore-job-summary')).toHaveTextContent('FRONT-DESK-01');
    expect(screen.queryByText('restore-1')).toBeNull();

    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }

    fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));

    // A readable confirmation naming the device, never the raw job UUID.
    const banner = await screen.findByTestId('restore-success-banner');
    expect(banner.textContent).toContain('Restore queued on RECEPTION-PC.');
    expect(banner.textContent).not.toContain('restore-2');
    expect(screen.getByText('Latest restore job')).toBeTruthy();
    expect(screen.getByText('Queued')).toBeTruthy();

    // "View progress" takes the operator to the Latest restore job panel.
    fireEvent.click(screen.getByRole('button', { name: /View progress/i }));
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    expect(scrollWithinNearest.mock.calls[0][0]).toBe(screen.getByTestId('restore-latest-job'));
    expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByTestId('restore-latest-job'), { block: 'start', behavior: 'smooth' });
  });

  it('asks for confirmation before restoring a backup without an integrity attestation, then resubmits', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', deviceName: 'RECEPTION-PC' }] });
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore' && method === 'POST') {
        posts += 1;
        if (posts === 1) return makeJsonResponse({
          error: 'Confirm the restore.',
          code: 'STEP_UP_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'confirm',
            reason: 'unattested_legacy',
            resource: { snapshotId: 'snapshot-1', targetDeviceId: 'device-1', commandType: 'bmr_recover' },
          },
        }, false, 403);
        return makeJsonResponse({ id: 'restore-2', snapshotId: 'snap-1', status: 'pending', restoreType: 'full' });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');
    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
    fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));

    const prompt = await screen.findByTestId('unattested-restore-stepup');
    expect(prompt.textContent).toMatch(/no integrity attestation/i);
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(screen.queryByTestId('restore-success-banner')).toBeNull();

    fireEvent.click(screen.getByTestId('unattested-restore-stepup-confirm'));
    await screen.findByTestId('restore-success-banner');
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => url === '/backup/restore' && init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init!.body)));
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toHaveProperty('confirmUnattestedRestore');
    expect(bodies[1]).toMatchObject({ snapshotId: 'snap-1', confirmUnattestedRestore: true });
  });

  it('sends a user without a second factor to set one up, and Retry resubmits the restore', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', deviceName: 'RECEPTION-PC' }] });
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore' && method === 'POST') {
        posts += 1;
        if (posts === 1) return makeJsonResponse({
          error: 'Enroll a second factor to confirm this restore.',
          code: 'MFA_ENROLLMENT_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'enroll',
            reason: 'unattested_legacy',
            resource: { snapshotId: 'snap-1', targetDeviceId: 'device-1', commandType: 'backup_restore' },
          },
        }, false, 403);
        return makeJsonResponse({ id: 'restore-2', snapshotId: 'snap-1', status: 'pending', restoreType: 'full' });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');
    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
    fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));

    await screen.findByTestId('unattested-restore-stepup');
    expect(screen.getByTestId('unattested-restore-stepup-enroll').getAttribute('href')).toBe('/settings/profile');
    expect(screen.queryByTestId('unattested-restore-stepup-confirm')).toBeNull();
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(screen.queryByTestId('restore-success-banner')).toBeNull();

    fireEvent.click(screen.getByTestId('unattested-restore-stepup-retry'));
    await screen.findByTestId('restore-success-banner');
    const bodies = fetchMock.mock.calls
      .filter(([url, init]) => url === '/backup/restore' && init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init!.body)));
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[1]).not.toHaveProperty('stepUpGrant');
    expect(bodies[1]).not.toHaveProperty('confirmUnattestedRestore');
  });

  it('a Retry that fails keeps the set-up link and Retry visible; nothing was restored', async () => {
    let posts = 0;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', deviceName: 'RECEPTION-PC' }] });
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore' && method === 'POST') {
        posts += 1;
        if (posts === 1) return makeJsonResponse({
          error: 'Enroll a second factor to confirm this restore.',
          code: 'MFA_ENROLLMENT_REQUIRED',
          stepUp: {
            operation: 'backup_unattested_restore',
            method: 'enroll',
            reason: 'unattested_legacy',
            resource: { snapshotId: 'snap-1', targetDeviceId: 'device-1', commandType: 'backup_restore' },
          },
        }, false, 403);
        return makeJsonResponse({ error: 'Restore service unavailable', code: 'restore_job_not_created' }, false, 500);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');
    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
    fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));
    await screen.findByTestId('unattested-restore-stepup-enroll');

    fireEvent.click(screen.getByTestId('unattested-restore-stepup-retry'));
    await waitFor(() => expect(posts).toBe(2));
    await waitFor(() => expect(screen.getByTestId('unattested-restore-stepup-retry')).not.toBeDisabled());
    expect(screen.getByTestId('unattested-restore-stepup-enroll')).toBeTruthy();
    expect(screen.queryByTestId('restore-success-banner')).toBeNull();
    expect(await screen.findByText('Restore service unavailable')).toBeTruthy();
  });

  it('shows each snapshot\'s integrity status on its card and in the review', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [
          { id: 'snap-1', label: 'Server snapshot', integrityStatus: 'unattested_legacy' },
          { id: 'snap-2', label: 'Newer snapshot', integrityStatus: 'attested' },
          { id: 'snap-3', label: 'Old API snapshot' },
        ] });
      }
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({ data: [] });
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Server snapshot');
    const labels = screen.getAllByTestId('snapshot-integrity-badge').map((el) => el.textContent);
    expect(labels).toEqual(['Not verified', 'Verified']);

    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
    expect(screen.getByTestId('restore-review-snapshot').textContent).toContain('Not verified');
  });

  const goToReview = async (integrityStatus?: string) => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', integrityStatus }] });
      }
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Server snapshot');
    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
  };

  it('tells a user with a second factor, on the Review step, that an unverified restore will ask for it (#9629)', async () => {
    await goToReview('unattested');
    const note = screen.getByTestId('restore-review-second-factor-note');
    expect(note.textContent).toContain('This restore point is not verified');
    expect(note.textContent).toContain('confirm with your second factor');
    expect(note.getAttribute('data-tone')).toBe('info');
    expect(screen.queryByRole('link', { name: /set up/i })).toBeNull();
  });

  it('warns a user without a second factor, with a set-up link, before Start (#9629)', async () => {
    authState.user = { mfaEnabled: false, permissions };
    await goToReview('unattested_legacy');
    const note = screen.getByTestId('restore-review-second-factor-note');
    expect(note.getAttribute('data-tone')).toBe('warning');
    const link = within(note).getByRole('link');
    expect(link.getAttribute('href')).toBe('/settings/profile');
  });

  it.each(['attested', 'producer_only', 'pending', 'attestation_failed', 'something_new', undefined])('shows no second-factor note for a %s snapshot (#9629)', async (status) => {
    authState.user = { mfaEnabled: false, permissions };
    await goToReview(status);
    expect(screen.queryByTestId('restore-review-second-factor-note')).toBeNull();
  });

  it('puts a short "needs second factor" hint on an unverified snapshot card only when none is enrolled (#9629)', async () => {
    authState.user = { mfaEnabled: false, permissions };
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [
          { id: 'snap-1', label: 'Server snapshot', integrityStatus: 'unattested' },
          { id: 'snap-2', label: 'Newer snapshot', integrityStatus: 'attested' },
        ] });
      }
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Server snapshot');
    const hints = screen.getAllByTestId('snapshot-second-factor-hint');
    expect(hints).toHaveLength(1);
    expect(hints[0].textContent).toBe('Needs second factor');
  });

  it('keeps the helper detail in the latest restore and its history row', async () => {
    fetchMock.mockImplementation(async (input) => {
      if (String(input) === '/backup/restore?limit=6') {
        return makeJsonResponse({ data: [{
          id: 'restore-1', snapshotId: 'snap-1', deviceId: 'device-1', restoreType: 'full', status: 'failed',
          createdAt: '2026-03-31T11:00:00.000Z', updatedAt: '2026-03-31T11:05:00.000Z',
          errorSummary: 'Session ended', resultDetails: { errorDetail: 'Restore detail' },
        }] });
      }
      return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
    });
    render(<RestoreWizard orgId="org-1" />);
    expect(await screen.findAllByText('Restore detail')).toHaveLength(2);
  });

  it('leads the Latest restore job panel with device and restore type; the command id is behind a copy control (#9626)', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({ data: [{
          id: 'restore-1', snapshotId: 'snap-1', deviceId: 'device-1', deviceName: 'DC01',
          restoreType: 'selective', status: 'completed', targetPath: null,
          createdAt: '2026-03-31T11:00:00.000Z', updatedAt: '2026-03-31T11:05:00.000Z',
          completedAt: '2026-03-31T11:05:00.000Z', commandId: 'cmd-9f3a', errorSummary: null,
        }] });
      }
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Latest restore job');
    const summary = screen.getByTestId('restore-job-summary');
    expect(summary.textContent).toContain('DC01');
    expect(summary.textContent).toContain('Selective');
    expect(summary.textContent).not.toContain('cmd-9f3a');
    fireEvent.click(screen.getByRole('button', { name: /copy command id/i }));
    expect(writeText).toHaveBeenCalledWith('cmd-9f3a');
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({ type: 'success', message: 'Command ID copied' }));
  });

  // #12736: a restore with no target path lands in the agent's staging
  // folder; the panel names the folder the device reported.
  it('shows the folder the device wrote the files under (#12736)', async () => {
    const staging = 'C:\\ProgramData\\Breeze\\data\\backup\\restore-work\\restored\\snap-1';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({ data: [{
          id: 'restore-1', snapshotId: 'snap-1', deviceId: 'device-1', restoreType: 'full', status: 'completed',
          targetPath: null, restoredTo: staging,
          createdAt: '2026-03-31T11:00:00.000Z', updatedAt: '2026-03-31T11:05:00.000Z',
        }] });
      }
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Latest restore job');
    expect(screen.getByTestId('restore-job-restored-to').textContent).toBe(`Files written to: ${staging}`);
  });

  it('names no folder when the device did not report one (#12736)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({ data: [{
          id: 'restore-1', snapshotId: 'snap-1', deviceId: 'device-1', restoreType: 'full', status: 'completed',
          targetPath: null, restoredTo: null,
          createdAt: '2026-03-31T11:00:00.000Z', updatedAt: '2026-03-31T11:05:00.000Z',
        }] });
      }
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Latest restore job');
    expect(screen.queryByTestId('restore-job-restored-to')).toBeNull();
  });

  it('toasts an error when the command id cannot be copied (#9626)', async () => {
    const writeText = vi.fn(async () => { throw new Error('denied'); });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({ data: [{
          id: 'restore-1', snapshotId: 'snap-1', deviceId: 'device-1', restoreType: 'full', status: 'completed',
          createdAt: '2026-03-31T11:00:00.000Z', updatedAt: '2026-03-31T11:05:00.000Z', commandId: 'cmd-9f3a',
        }] });
      }
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Latest restore job');
    fireEvent.click(screen.getByRole('button', { name: /copy command id/i }));
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith({ type: 'error', message: 'Could not copy the command ID' }));
  });

  it.each([null, {}])('treats an unknown second-factor state (%j) as informational, not a set-up warning (#9629)', async (user) => {
    authState.user = user && { permissions, ...user as object };
    await goToReview('unattested');
    expect(screen.getByTestId('restore-review-second-factor-note').getAttribute('data-tone')).toBe('info');
    expect(screen.queryByTestId('snapshot-second-factor-hint')).toBeNull();
  });

  it('names the device of the snapshot when a restore is cancelled before the first poll', async () => {
    const created = { id: 'restore-2', snapshotId: 'snap-1', deviceId: 'device-1', status: 'pending', restoreType: 'full' };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [
        { id: 'snap-1', deviceId: 'device-1', label: 'Server snapshot', deviceName: 'RECEPTION-PC' },
        { id: 'snap-2', deviceId: 'device-2', label: 'Other snapshot', deviceName: 'ACCOUNTING-02' },
      ] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore' && init?.method === 'POST') return makeJsonResponse(created);
      return makeJsonResponse({ data: [] });
    });
    render(<RestoreWizard orgId="org-1" />);
    fireEvent.change(await screen.findByTestId('restore-device-select'), { target: { value: 'device-1' } });
    for (let index = 0; index < 4; index += 1) fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Cancel restore/i }));
    expect(screen.getByTestId('restore-cancel-dialog')).toHaveTextContent('RECEPTION-PC');
    expect(screen.queryByText(/Unknown device/)).toBeNull();
  });

  it('cancels a queued restore from the Latest restore job panel', async () => {
    const pendingJob = {
      id: 'restore-2',
      snapshotId: 'snap-1',
      deviceId: 'device-1',
      deviceName: 'FRONT-DESK-01',
      restoreType: 'full',
      status: 'pending',
      targetPath: null,
      createdAt: '2026-03-31T11:00:00.000Z',
      updatedAt: '2026-03-31T11:00:00.000Z',
      restoredSize: null,
      restoredFiles: null,
      commandId: 'cmd-1',
      errorSummary: null,
      resultDetails: null,
    };
    let history: unknown[] = [pendingJob];
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: history });
      if (url === '/backup/restore/restore-2/cancel' && method === 'POST') {
        const cancelled = { ...pendingJob, status: 'cancelled', errorSummary: 'Cancelled by user' };
        history = [cancelled];
        return makeJsonResponse({ data: cancelled });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);

    const cancel = await screen.findByRole('button', { name: /Cancel restore/i });
    fireEvent.click(cancel);
    // F28: it asks first, names the device and says what stays behind.
    const dialog = screen.getByTestId('restore-cancel-dialog');
    expect(dialog).toHaveTextContent('Cancel the restore on FRONT-DESK-01?');
    expect(dialog).toHaveTextContent('Files that were already written stay on the device');
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/cancel'))).toBe(false);
    fireEvent.click(screen.getByTestId('restore-cancel-confirm'));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/backup/restore/restore-2/cancel', expect.objectContaining({ method: 'POST' }))
    );
    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Restore cancelled.' })));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Cancel restore/i })).toBeNull());
  });

  it('surfaces the stop-signal warning when a running restore is cancelled but the agent was not reached', async () => {
    const runningJob = {
      id: 'restore-3',
      snapshotId: 'snap-1',
      deviceId: 'device-1',
      restoreType: 'full',
      status: 'running',
      createdAt: '2026-03-31T11:00:00.000Z',
      updatedAt: '2026-03-31T11:00:00.000Z',
    };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [runningJob] });
      if (url === '/backup/restore/restore-3/cancel' && method === 'POST') {
        return makeJsonResponse({
          data: { ...runningJob, status: 'cancelled' },
          warning: 'Restore marked as cancelled but the stop signal could not be delivered to the agent.',
        });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Cancel restore/i }));
    fireEvent.click(screen.getByTestId('restore-cancel-confirm'));

    await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({
      type: 'warning',
      message: 'Restore marked as cancelled but the stop signal could not be delivered to the agent.',
    })));
    // Partial success: the warning replaces the clean "Restore cancelled." toast.
    expect(showToastMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it.each([
    { restoreMode: 'rebuild', label: 'Rebuild to VHDX' },
    { restoreMode: 'vm', label: 'Restore as VM' },
    { restoreMode: 'instant_boot', label: 'Instant boot' },
  ])('offers no Cancel for a queued $restoreMode job (it has its own lifecycle)', async ({ restoreMode, label }) => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({ data: [{ id: 'restore-9', snapshotId: 'snap-1', deviceId: 'device-1', deviceName: 'HV-HOST', restoreType: 'full', restoreMode, status: 'pending', createdAt: '2026-03-31T10:00:00.000Z', updatedAt: '2026-03-31T10:00:00.000Z' }] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    expect(await screen.findByText(new RegExp(`^${label} ·`))).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Cancel restore/i })).toBeNull();
  });

  it('offers no Cancel for a restore that already finished', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({ data: [{ id: 'restore-1', snapshotId: 'snap-1', deviceId: 'device-1', restoreType: 'full', status: 'completed', createdAt: '2026-03-31T10:00:00.000Z', updatedAt: '2026-03-31T10:10:00.000Z' }] });
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Latest restore job');
    expect(screen.queryByRole('button', { name: /Cancel restore/i })).toBeNull();
  });

  it('surfaces the restore API error when restore startup fails', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';

      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            {
              id: 'snap-1',
              label: 'Server snapshot',
              status: 'Ready',
              size: '4 GB',
            },
          ],
        });
      }

      if (url === '/backup/snapshots/snap-1/browse') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/restore' && method === 'POST') {
        return makeJsonResponse({
          error: 'Device is offline, cannot execute command',
        }, false, 409);
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);

    await screen.findByText('Restore Wizard');

    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }

    fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));

    await waitFor(() => {
      expect(screen.getByText('Device is offline, cannot execute command')).toBeTruthy();
    });
  });

  describe('a start whose answer is lost', () => {
    const page = (status: number): Response =>
      ({ ok: status < 400, status, statusText: '', json: async () => { throw new SyntaxError('Unexpected token <'); } }) as unknown as Response;
    const lost: Array<[string, () => Response | Promise<Response>]> = [
      ['the connection was lost', () => Promise.reject(new TypeError('Failed to fetch'))],
      ['a proxy sent its page with 502', () => page(502)],
      ['a proxy sent its page with 200', () => page(200)],
    ];
    let answer: () => Response | Promise<Response>;
    let history: object[];
    const posts = () => fetchMock.mock.calls.filter(([url, init]) => url === '/backup/restore' && init?.method === 'POST');
    beforeEach(() => {
      HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
      HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
      history = [];
      fetchMock.mockImplementation(async (input, init) => {
        if (input === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Nightly', deviceName: 'SRV01' }] });
        if (input === '/backup/restore' && init?.method === 'POST') return answer();
        return makeJsonResponse({ data: input === '/backup/restore?limit=6' ? history : [] });
      });
    });
    const start = () => screen.getByRole('button', { name: /Start restore/i });
    const review = async (orgId = 'org-1') => {
      render(<RestoreWizard orgId={orgId} />);
      await screen.findByText('Restore Wizard');
      fireEvent.click(screen.getByRole('button', { name: /Review/i }));
    };

    it.each(lost)('is not called a failure when %s, and Start comes back only after a yes', async (_name, response) => {
      answer = response;
      await review();
      fireEvent.click(start());
      const notice = await screen.findByTestId('restore-start-unknown');
      expect(notice).toHaveTextContent('it is not known whether it started');
      expect(notice).toHaveTextContent('SRV01');
      expect(screen.queryByTestId('restore-refusal')).toBeNull();
      expect(showToastMock.mock.calls.map(([toast]) => toast.message)).toEqual([expect.stringContaining('not known whether the restore started')]);
      expect(start()).toBeDisabled();
      // The history is read again, and one click away.
      expect(fetchMock.mock.calls.filter(([url]) => url === '/backup/restore?limit=6').length).toBeGreaterThan(1);
      fireEvent.click(screen.getByTestId('restore-start-unknown-history'));
      expect(scrollWithinNearest).toHaveBeenCalled();
      expect((await screen.findAllByText('No restore history yet.')).length).toBeGreaterThan(0);

      fireEvent.click(screen.getByTestId('restore-start-unknown-allow'));
      expect(screen.getByTestId('restore-start-unknown-dialog')).toHaveTextContent('overwrites what was changed since the first');
      expect(start()).toBeDisabled();
      fireEvent.click(screen.getByTestId('restore-start-unknown-confirm'));
      expect(start()).toBeEnabled();
      expect(screen.queryByTestId('restore-start-unknown')).toBeNull();
      expect(posts()).toHaveLength(1);
    });

    it('stays off when the wizard is left and opened again, only in its organization', async () => {
      answer = lost[0]![1];
      await review();
      fireEvent.click(start());
      await screen.findByTestId('restore-start-unknown');
      cleanup();
      await review('org-2');
      expect(screen.queryByTestId('restore-start-unknown')).toBeNull();
      expect(start()).toBeEnabled();
      cleanup();
      await review();
      expect(screen.getByTestId('restore-start-unknown')).toBeTruthy();
      expect(start()).toBeDisabled();
    });

    it('is off while a start from before still waits, and on again when its answer comes', async () => {
      let settle!: (r: Response) => void;
      answer = () => new Promise<Response>((resolve) => { settle = resolve; });
      await review();
      fireEvent.click(start());
      cleanup();
      await review();
      expect(start()).toBeDisabled();
      // Nothing is lost yet, so there is nothing to release.
      expect(screen.getByTestId('restore-start-unknown')).toHaveTextContent('Waiting for the answer');
      expect(screen.queryByTestId('restore-start-unknown-allow')).toBeNull();
      await act(async () => settle(makeJsonResponse({ error: 'Device is offline' }, false, 409)));
      expect(start()).toBeEnabled();
      expect(screen.queryByTestId('restore-start-unknown')).toBeNull();
    });

    it('drops an open confirmation prompt when another restore is started', async () => {
      const stepUp = { operation: 'backup_unattested_restore', method: 'confirm', reason: 'unattested', resource: {} };
      answer = () => makeJsonResponse({ error: 'x', code: 'STEP_UP_REQUIRED', stepUp }, false, 403);
      await review();
      fireEvent.click(start());
      await screen.findByTestId('unattested-restore-stepup-confirm');
      answer = lost[0]![1];
      fireEvent.click(start());
      await screen.findByTestId('restore-start-unknown');
      expect(screen.queryByTestId('unattested-restore-stepup-confirm')).toBeNull();
    });

    it('stays a failure when the API itself refused it with 502', async () => {
      answer = () => makeJsonResponse({ error: 'Command bus unavailable', code: 'dispatch_refused' }, false, 502);
      await review();
      fireEvent.click(start());
      expect(await screen.findByTestId('restore-refusal')).toHaveTextContent('Command bus unavailable');
      expect(start()).toBeEnabled();
    });

    it('closes the confirmation prompt, so that it cannot send the restore again', async () => {
      const stepUp = { operation: 'backup_unattested_restore', method: 'confirm', reason: 'unattested', resource: {} };
      answer = () => makeJsonResponse({ error: 'x', code: 'STEP_UP_REQUIRED', stepUp }, false, 403);
      await review();
      fireEvent.click(start());
      const confirm = await screen.findByTestId('unattested-restore-stepup-confirm');
      expect(screen.queryByTestId('restore-start-unknown')).toBeNull();
      answer = lost[0]![1];
      fireEvent.click(confirm);
      await screen.findByTestId('restore-start-unknown');
      await waitFor(() => expect(screen.queryByTestId('unattested-restore-stepup')).toBeNull());
      expect(posts()).toHaveLength(2);
    });
  });

  it('hydrates the latest restore job from restore history before a new restore is started', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);

      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            {
              id: 'snap-1',
              label: 'Server snapshot',
              status: 'Ready',
              size: '4 GB',
            },
          ],
        });
      }

      if (url === '/backup/snapshots/snap-1/browse') {
        return makeJsonResponse({ data: [] });
      }

      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({
          data: [
            {
              id: 'restore-history-1',
              snapshotId: 'snap-1',
              deviceId: 'device-1',
              restoreType: 'full',
              status: 'running',
              targetPath: '/restore-target',
              createdAt: '2026-03-31T11:00:00.000Z',
              updatedAt: '2026-03-31T11:05:00.000Z',
              startedAt: '2026-03-31T11:01:00.000Z',
              completedAt: null,
              restoredSize: 1024,
              restoredFiles: 2,
              commandId: 'cmd-history-1',
              errorSummary: null,
              resultDetails: { status: 'running' },
            },
          ],
        });
      }

      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);

    await screen.findByText('Latest restore job');
    expect(screen.getAllByText('Running').length).toBeGreaterThan(0);
    expect(screen.getByText('cmd-history-1')).toBeTruthy();
    expect(screen.getByText(/Target path: \/restore-target/i)).toBeTruthy();
  });

  const renderWithLatestResult = async (resultDetails: Record<string, unknown>, status = 'completed') => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', size: '4 GB' }] });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') {
        return makeJsonResponse({
          data: [{
            id: 'restore-q',
            snapshotId: 'snap-1',
            deviceId: 'device-1',
            restoreType: 'full',
            status,
            targetPath: null,
            createdAt: '2026-03-31T11:00:00.000Z',
            updatedAt: '2026-03-31T11:05:00.000Z',
            completedAt: '2026-03-31T11:05:00.000Z',
            restoredSize: 1024,
            restoredFiles: 3,
            commandId: 'cmd-q',
            errorSummary: null,
            resultDetails,
          }],
        });
      }
      return makeJsonResponse({}, false, 404);
    });
    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Latest restore job');
  };

  it('shows the restricted-descriptor count and a collapsible path list', async () => {
    await renderWithLatestResult({
      status: 'completed',
      securityDescriptorQuarantined: 3,
      securityDescriptorQuarantinedPaths: ['C:\\Data\\a.txt', 'C:\\Data\\b.txt'],
    });

    const notice = await screen.findByTestId('restore-result-restricted-descriptors');
    expect(notice.textContent).toContain('3');
    const list = screen.getByTestId('restore-result-restricted-descriptors-paths');
    expect(list.tagName).toBe('DETAILS');
    expect(list.textContent).toContain('C:\\Data\\a.txt');
    expect(list.textContent).toContain('C:\\Data\\b.txt');
    // The count exceeds the listed paths — say so rather than implying the list is complete.
    expect(screen.getByTestId('restore-result-restricted-descriptors-unlisted').textContent).toContain('1');
  });

  it('shows the restricted-descriptor count without a list when the helper sent none', async () => {
    await renderWithLatestResult({ status: 'completed', securityDescriptorQuarantined: 4 });
    expect((await screen.findByTestId('restore-result-restricted-descriptors')).textContent).toContain('4');
    expect(screen.queryByTestId('restore-result-restricted-descriptors-paths')).toBeNull();
  });

  it('renders no restricted-descriptor notice for a result without the fields', async () => {
    await renderWithLatestResult({ status: 'completed' });
    expect(screen.queryByTestId('restore-result-restricted-descriptors')).toBeNull();
    expect(screen.queryByTestId('restore-result-restricted-descriptors')).toBeNull();
  });

  describe('restore to another device (#13905)', () => {
    let posts: Record<string, unknown>[];
    beforeEach(() => {
      posts = [];
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/backup/snapshots') return makeJsonResponse({ data: [
          { id: 'snap-1', deviceId: 'old', deviceName: 'OLD-PC', deviceOsType: 'windows', label: 'Old' },
          { id: 'snap-2', deviceId: 'mac', deviceName: 'MAC', deviceOsType: 'macos', label: 'Mac' },
        ] });
        if (url.startsWith('/devices/options?')) {
          return makeJsonResponse({
            data: [{ id: 'new', hostname: 'new-pc', displayName: 'NEW-PC', osType: 'windows', status: 'online' }],
            page: { hasMore: false, total: 1, nextCursor: null },
          });
        }
        if (url === '/backup/restore' && init?.method === 'POST') {
          posts.push(JSON.parse(String(init.body)));
          return makeJsonResponse({ id: 'job', snapshotId: 'snap-1', deviceId: 'new', status: 'pending' });
        }
        return makeJsonResponse({ data: [] });
      });
    });
    const step = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
    async function openDestination(source = 'old') {
      render(<RestoreWizard orgId="org-1" />);
      fireEvent.change(await screen.findByTestId('restore-device-select'), { target: { value: source } });
      step(/^Destination$|Destination/i);
    }

    it('offers online devices of the organization with the same system, and restores to the chosen one', async () => {
      await openDestination();
      expect(screen.getByTestId('restore-target-source')).toBeChecked();
      expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/devices/options'))).toBe(false);

      fireEvent.click(screen.getByTestId('restore-target-other'));
      fireEvent.click(await screen.findByRole('radio', { name: /NEW-PC/ }));
      const asked = new URLSearchParams(String(fetchMock.mock.calls.find(([url]) => String(url).startsWith('/devices/options'))![0]).split('?')[1]);
      expect(Object.fromEntries(asked)).toMatchObject({ orgId: 'org-1', osType: 'windows', status: 'online' });

      step(/Review/i);
      expect(screen.getByTestId('restore-review-device')).toHaveTextContent('OLD-PC');
      expect(screen.getByTestId('restore-review-target')).toHaveTextContent('NEW-PC');
      step(/Start restore/i);
      expect(await screen.findByTestId('restore-success-banner')).toHaveTextContent('Restore queued on NEW-PC.');
      expect(posts).toEqual([expect.objectContaining({ snapshotId: 'snap-1', deviceId: 'new' })]);
      expect(posts[0]).not.toHaveProperty('targetPath');
    });

    it('does not start without a chosen device', async () => {
      await openDestination();
      fireEvent.click(screen.getByTestId('restore-target-other'));
      expect(screen.getByTestId('restore-missing')).toHaveTextContent('Choose a device to continue.');
      expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /5\. Review/i })).toBeDisabled();
    });

    it('sends no device for the backed-up one, and forgets the choice with another backup', async () => {
      await openDestination();
      fireEvent.click(screen.getByTestId('restore-target-other'));
      fireEvent.click(await screen.findByRole('radio', { name: /NEW-PC/ }));
      step(/Select snapshot/i);
      fireEvent.change(screen.getByTestId('restore-device-select'), { target: { value: 'mac' } });
      step(/Review/i);
      expect(screen.queryByTestId('restore-review-target')).toBeNull();
      step(/Start restore/i);
      await waitFor(() => expect(posts).toHaveLength(1));
      expect(posts[0]).toMatchObject({ snapshotId: 'snap-2' });
      expect(posts[0]).not.toHaveProperty('deviceId');
    });
  });

  it('blocks the restore until an alternate destination path is typed (#6349)', async () => {
    // The wizard shipped with the demo path '/restore/nyc-db-14' pre-filled.
    // It was unreachable so nobody saw it; mounted, that is a restore pointed
    // at the wrong directory one click away.
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', status: 'Ready', size: '4 GB' }] });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');

    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }

    fireEvent.click(screen.getByRole('button', { name: /Alternate path/i }));

    const input = screen.getByLabelText('Alternate path') as HTMLInputElement;
    expect(input.value).toBe('');

    expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /5\. Review/i })).toBeDisabled();
    expect(screen.getByTestId('restore-missing')).toHaveTextContent('Enter a destination path to continue.');

    fireEvent.change(screen.getByLabelText('Alternate path'), { target: { value: '/var/restore' } });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    expect((screen.getByRole('button', { name: /Start restore/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('toasts a failed restore through runAction, not just the inline banner (#6349)', async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', status: 'Ready', size: '4 GB' }] });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore' && method === 'POST') {
        return makeJsonResponse({ error: 'Device is offline, cannot execute command' }, false, 409);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');

    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
    fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Device is offline, cannot execute command' }),
      );
    });
  });

  it('pre-populates the snapshot + selective-file selection carried from SnapshotBrowser (#6456)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [
            { id: 'snap-1', label: 'Server snapshot', status: 'Ready', size: '4 GB' },
            { id: 'snap-2', label: 'Other snapshot', status: 'Ready', size: '2 GB' },
          ],
        });
      }
      if (url === '/backup/snapshots/snap-2/browse') {
        return makeJsonResponse({
          data: [
            { name: 'report.txt', path: '/Documents/report.txt', type: 'file', sizeBytes: 10 },
            { name: 'notes.txt', path: '/Documents/notes.txt', type: 'file', sizeBytes: 20 },
          ],
        });
      }
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(
      <RestoreWizard orgId="org-1"
        initialSnapshotId="snap-2"
        initialSelectedPaths={['/Documents/report.txt']}
      />
    );

    await screen.findByText('Restore Wizard');

    // Step 0: the carried snapshot is selected, not the first one in the list.
    expect(screen.getByRole('button', { name: /Other snapshot/i }).className).toContain('border-primary');

    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    // Step 1: restore type defaults to selective because paths were carried.
    expect(screen.getByRole('button', { name: /Selective Restore/i }).className).toContain('border-primary');

    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    // Step 2: the carried file is pre-checked without the operator re-selecting it.
    const checkbox = await screen.findByRole('checkbox', { name: /report\.txt/i });
    expect((checkbox as HTMLInputElement).checked).toBe(true);
  });

  it('formats the snapshot size from the real API field (sizeBytes) instead of showing "--" (#6496)', async () => {
    // The real /backup/snapshots response carries `sizeBytes` (a number), never
    // a pre-formatted `size` string — reading `snapshot.size` always fell back
    // to '--' in production.
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [{ id: 'snap-1', label: 'Server snapshot', sizeBytes: 1181116006 }],
        });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');

    expect(await screen.findByText('1.10 GB')).toBeTruthy();
    expect(screen.queryByText('--')).toBeNull();
  });

  it('shows the snapshot capture time instead of a hard-coded "Ready" status (#6496)', async () => {
    // /backup/snapshots carries no status field; the card used to print a
    // fabricated "Ready" for every row. It now shows the real createdAt.
    const createdAt = '2026-09-20T14:08:00.000Z';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [{ id: 'snap-1', label: 'Server snapshot', sizeBytes: 1024, createdAt }],
        });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Server snapshot');

    expect(screen.queryByText('Ready')).toBeNull();
    expect(screen.getByText(formatDateTime(createdAt))).toBeTruthy();
  });

  it('names a chosen snapshot without a label on Review by its time, and draws a part of a long list', async () => {
    const createdAt = (i: number) => new Date(Date.UTC(2026, 2, 28, 10) - i * 3_600_000).toISOString();
    fetchMock.mockImplementation(async (input) => (String(input) === '/backup/snapshots'
      ? makeJsonResponse({ data: Array.from({ length: 40 }, (_, i) => ({ id: `s-${i}`, label: null, deviceId: 'dev-a', deviceName: 'SRV-A', createdAt: createdAt(i) })) })
      : makeJsonResponse({ data: [] })));
    render(<RestoreWizard orgId="org-1" initialSnapshotId="s-20" />);
    // The snapshot the wizard was opened with is on screen, whatever its place in the list.
    expect(await screen.findAllByTestId('restore-snapshot')).toHaveLength(24);
    fireEvent.click(screen.getByTestId('snapshots-show-more'));
    expect(screen.getAllByTestId('restore-snapshot')).toHaveLength(36);
    fireEvent.click(screen.getByRole('button', { name: /5\. Review/i }));
    expect(screen.getByTestId('restore-review-snapshot')).toHaveTextContent(formatDateTime(createdAt(20)));
    expect(screen.getByTestId('restore-review-snapshot')).not.toHaveTextContent('No snapshot selected');
  });

  it('renders no status text when the snapshot has no createdAt (#6496)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [{ id: 'snap-1', label: 'Server snapshot', sizeBytes: 1024, createdAt: null }],
        });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    const label = await screen.findByText('Server snapshot');

    const meta = label.previousElementSibling as HTMLElement;
    expect(meta.children).toHaveLength(1);
    expect(meta.textContent).toBe('1.00 KB');
    expect(screen.queryByText('Ready')).toBeNull();
  });

  it('formats snapshot file sizes as bytes/KB/MB instead of raw byte counts (#6496)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({
          data: [{ id: 'snap-1', label: 'Server snapshot', sizeBytes: 2097152 }],
        });
      }
      if (url === '/backup/snapshots/snap-1/browse') {
        return makeJsonResponse({
          data: [{ name: 'db.bak', path: '/db.bak', type: 'file', sizeBytes: 2097152 }],
        });
      }
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');

    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /Selective restore/i }));
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    expect(await screen.findByText('2.00 MB')).toBeTruthy();
    expect(screen.queryByText('2097152 B')).toBeNull();
  });

  it('does not claim the default destination restores in place (#2562)', async () => {
    // With no targetPath the agent writes under <temp>/breeze-restore/<source
    // path> and never touches the originals. The card used to be labelled
    // "Original location — Restore files in place", which is the opposite.
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', sizeBytes: 1024 }] });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');
    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }

    expect(screen.queryByText(/Restore files in place/i)).toBeNull();
    expect(screen.queryByText(/^Original location$/i)).toBeNull();
    expect(screen.getByRole('button', { name: /Staging folder on the device/i })).toBeTruthy();
    expect(screen.getByText(/originals are never overwritten/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    expect(screen.queryByText(/^Original path$/)).toBeNull();
    expect(screen.getAllByText(/Staging folder on the device/i).length).toBeGreaterThan(0);
  });

  describe('#12638 a volume-root destination overwrites the originals', () => {
    const restoreRequests: Array<Record<string, unknown>> = [];
    let deviceOsType: string | undefined;
    beforeEach(() => {
      restoreRequests.length = 0;
      deviceOsType = undefined;
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/backup/snapshots') {
          return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', sizeBytes: 1024, deviceOsType }] });
        }
        if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
        if (url.startsWith('/backup/restore?')) return makeJsonResponse({ data: [] });
        if (url === '/backup/restore' && init?.method === 'POST') {
          restoreRequests.push(JSON.parse(String(init.body)));
          return makeJsonResponse({ id: 'restore-1', status: 'pending', snapshotId: 'snap-1' }, true, 201);
        }
        return makeJsonResponse({}, false, 404);
      });
    });

    async function chooseDestination(path: string) {
      render(<RestoreWizard orgId="org-1" />);
      await screen.findByText('Restore Wizard');
      for (let index = 0; index < 3; index += 1) {
        fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      }
      fireEvent.click(screen.getByRole('button', { name: /Alternate path/i }));
      fireEvent.change(screen.getByLabelText('Alternate path'), { target: { value: path } });
    }

    it('warns, and blocks Start until the operator confirms overwriting the originals', async () => {
      await chooseDestination('C:\\');
      expect(screen.getByTestId('restore-root-target-warning').textContent).toMatch(/original/i);
      expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled();
      expect(screen.getByTestId('restore-missing')).toHaveTextContent('Confirm that the originals may be overwritten');

      fireEvent.click(screen.getByTestId('restore-overwrite-originals'));
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      expect(screen.getByTestId('restore-review-overwrites-originals')).toBeTruthy();
      const start = screen.getByRole('button', { name: /Start restore/i }) as HTMLButtonElement;
      expect(start.disabled).toBe(false);
      fireEvent.click(start);
      await waitFor(() => expect(restoreRequests).toHaveLength(1));
      expect(restoreRequests[0]).toMatchObject({ targetPath: 'C:\\', allowOverwriteOriginals: true });
    });

    // #12671: the wizard asks for the same confirmation the server requires,
    // for every spelling the shared check classifies as needing one.
    it.each(['/??/C:/', '//./', '\\\\localhost\\', '\\\\?\\UNC\\nas\\share\\restore', '/System/Volumes/Data'])(
      'asks for confirmation before restoring to %j',
      async (path) => {
        await chooseDestination(path);
        expect(screen.getByTestId('restore-root-target-warning')).toBeTruthy();
        expect(screen.getByRole('button', { name: /Continue/i })).toBeDisabled();
      },
    );

    // #12747: a folder on Linux, where a disk is mounted on macOS.
    it.each([['linux', false], ['macos', true], ['windows', true], [undefined, true]])(
      '/Volumes/restore on %s: asks %s', async (os, asks) => {
        deviceOsType = os;
        await chooseDestination('/Volumes/restore');
        expect(screen.queryByTestId('restore-root-target-warning') !== null).toBe(asks);
        fireEvent.change(screen.getByLabelText('Alternate path'), { target: { value: '/' } });
        expect(screen.getByTestId('restore-root-target-warning')).toBeTruthy();
      },
    );

    // #12747: a folder on Linux, where a disk is mounted on macOS.
    it.each([['linux', false], ['macos', true], ['windows', true], [undefined, true]])(
      '/Volumes/restore on %s: asks %s', async (os, asks) => {
        deviceOsType = os;
        await chooseDestination('/Volumes/restore');
        expect(screen.queryByTestId('restore-root-target-warning') !== null).toBe(asks);
        fireEvent.change(screen.getByLabelText('Alternate path'), { target: { value: '/' } });
        expect(screen.getByTestId('restore-root-target-warning')).toBeTruthy();
      },
    );

    it('caps the alternate path input at the longest real path (#12654)', async () => {
      await chooseDestination('D:\\Restored');
      expect((screen.getByLabelText('Alternate path') as HTMLInputElement).maxLength).toBe(32767);
    });

    it('a folder destination needs no confirmation and sends no flag', async () => {
      await chooseDestination('D:\\Restored');
      expect(screen.queryByTestId('restore-root-target-warning')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));
      await waitFor(() => expect(restoreRequests).toHaveLength(1));
      expect(restoreRequests[0]).not.toHaveProperty('allowOverwriteOriginals');
    });

    it('switching back to the staging folder after confirming sends no flag', async () => {
      await chooseDestination('C:\\');
      fireEvent.click(screen.getByTestId('restore-overwrite-originals'));
      fireEvent.click(screen.getByRole('button', { name: /Staging folder/i }));
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));
      await waitFor(() => expect(restoreRequests).toHaveLength(1));
      expect(restoreRequests[0]).not.toHaveProperty('allowOverwriteOriginals');
      expect(restoreRequests[0]!.targetPath).toBeUndefined();
    });

    it('a confirmation given for a root does not carry over to a later folder path', async () => {
      await chooseDestination('/');
      fireEvent.click(screen.getByTestId('restore-overwrite-originals'));
      fireEvent.change(screen.getByLabelText('Alternate path'), { target: { value: '/var/restore' } });
      fireEvent.change(screen.getByLabelText('Alternate path'), { target: { value: '/' } });
      expect((screen.getByTestId('restore-overwrite-originals') as HTMLInputElement).checked).toBe(false);
    });
  });

  it('echoes the typed alternate destination path on the Review step (#6496)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', sizeBytes: 4 * 1024 ** 3 }] });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');

    for (let index = 0; index < 3; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
    fireEvent.click(screen.getByRole('button', { name: /Alternate path/i }));
    fireEvent.change(screen.getByLabelText('Alternate path'), { target: { value: '/var/restore/target' } });
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    expect(await screen.findByText(/\/var\/restore\/target/)).toBeTruthy();
  });

  it('leaves a 401 to the auth redirect instead of banner-ing "Unauthorized" (#6349)', async () => {
    // fetchWithAuth has already kicked off the session-expired redirect by the
    // time runAction sees a 401, so the wizard must stay quiet rather than
    // flashing a meaningless error under a navigating page.
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', status: 'Ready', size: '4 GB' }] });
      }
      if (url === '/backup/snapshots/snap-1/browse') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      if (url === '/backup/restore' && method === 'POST') {
        return makeJsonResponse({ error: 'Unauthorized' }, false, 401);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" />);
    await screen.findByText('Restore Wizard');

    for (let index = 0; index < 4; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
    const start = screen.getByRole('button', { name: /Start restore/i }) as HTMLButtonElement;
    fireEvent.click(start);

    // The button un-disables once the in-flight flag clears, which is the
    // observable signal that the catch/finally ran.
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(showToastMock).not.toHaveBeenCalled();
    expect(screen.queryByText('Unauthorized')).toBeNull();
  });

  describe('names the device and drops raw internals (#7213)', () => {
    const historyRow = (over: Record<string, unknown>) => ({
      id: '6f1c2b1e-0000-4000-8000-00000000abcd',
      snapshotId: 'snap-1',
      deviceId: 'device-1',
      deviceName: 'FRONT-DESK-01',
      restoreType: 'full',
      restoreMode: null,
      status: 'completed',
      targetPath: null,
      createdAt: '2026-03-31T10:00:00.000Z',
      updatedAt: '2026-03-31T10:10:00.000Z',
      startedAt: null,
      completedAt: null,
      restoredSize: 2048,
      restoredFiles: 3,
      errorSummary: null,
      resultDetails: { status: 'completed', secretInternalKey: 'raw-json-marker' },
      ...over,
    });

    const mockApi = (history: unknown[], browse: unknown[] = []) => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/snapshots') {
          return makeJsonResponse({
            data: [
              { id: 'snap-1', label: 'Nightly', deviceId: 'device-1', deviceName: 'FRONT-DESK-01', sizeBytes: 1024 },
              { id: 'snap-2', label: 'Nightly', deviceId: 'device-2', deviceName: 'ACCOUNTING-02', sizeBytes: 1024 },
            ],
          });
        }
        if (url.startsWith('/backup/snapshots/') && url.endsWith('/browse')) return makeJsonResponse({ data: browse });
        if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: history });
        return makeJsonResponse({}, false, 404);
      });
    };

    it('names each device in the picker and on the chosen device\'s snapshot card', async () => {
      mockApi([]);
      render(<RestoreWizard orgId="org-1" />);
      const select = await screen.findByTestId('restore-device-select');
      // #9627: devices are picked first; the cards list one device at a time.
      expect(screen.getByRole('option', { name: 'FRONT-DESK-01 (1 snapshot)' })).toBeTruthy();
      expect(screen.getByRole('option', { name: 'ACCOUNTING-02 (1 snapshot)' })).toBeTruthy();
      fireEvent.change(select, { target: { value: 'device-1' } });
      expect(screen.getByRole('button', { name: /Nightly/i }).textContent).toContain('FRONT-DESK-01');
    });

    it('titles history rows with the device, not the restore job UUID', async () => {
      const row = historyRow({});
      mockApi([row]);
      render(<RestoreWizard orgId="org-1" />);
      await screen.findByText('Restore Wizard');
      await waitFor(() => expect(screen.getAllByText(/FRONT-DESK-01/).length).toBeGreaterThan(0));
      expect(screen.queryByText(row.id)).toBeNull();
    });

    it('labels VM restores and instant boots by what they are, not "full restore"', async () => {
      mockApi([
        historyRow({ id: 'r-vm', restoreMode: 'vm' }),
        historyRow({ id: 'r-ib', restoreMode: 'instant_boot' }),
      ]);
      render(<RestoreWizard orgId="org-1" />);
      await screen.findByText('Restore Wizard');
      expect((await screen.findAllByText(/Restore as VM/i)).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/Instant boot/i).length).toBeGreaterThan(0);
    });

    it('does not dump the raw result payload JSON', async () => {
      mockApi([historyRow({})]);
      render(<RestoreWizard orgId="org-1" />);
      await screen.findByText('Restore Wizard');
      await waitFor(() => expect(screen.getAllByText(/FRONT-DESK-01/).length).toBeGreaterThan(0));
      expect(screen.queryByText('Result payload')).toBeNull();
      expect(screen.queryByText(/raw-json-marker/)).toBeNull();
    });

    it('uses the singular for a single selected file on Review', async () => {
      mockApi([], [{ name: 'a.txt', path: '/a.txt', type: 'file', sizeBytes: 1 }]);
      render(<RestoreWizard orgId="org-1" />);
      fireEvent.change(await screen.findByTestId('restore-device-select'), { target: { value: 'device-1' } });
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      fireEvent.click(screen.getByRole('button', { name: /Selective Restore/i }));
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      fireEvent.click(await screen.findByRole('checkbox', { name: /a\.txt/i }));
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      expect(await screen.findByText('1 file selected')).toBeTruthy();
      expect(screen.queryByText('1 files selected')).toBeNull();
    });
  });

  describe('#11026 file list states on the select step', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const arrange = (browse: (url: string) => unknown) => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/snapshots') {
          return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', status: 'Ready', size: '4 GB' }] });
        }
        if (url.startsWith('/backup/snapshots/snap-1/browse') || url.endsWith('/file-index/rebuild')) {
          const body = browse(url);
          return body instanceof Response ? body : makeJsonResponse(body);
        }
        if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
        return makeJsonResponse({}, false, 404);
      });
    };
    const openSelectStep = async () => {
      render(<RestoreWizard orgId="org-1" initialSnapshotId="snap-1" />);
      await screen.findByText('Restore Wizard');
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      fireEvent.click(screen.getByRole('button', { name: /Selective Restore/i }));
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    };

    it('shows building instead of "no files", polls, and lists the folders once ready', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let ready = false;
      arrange(() => (ready
        ? { index: { state: 'ready' }, data: [{ name: 'C:', path: '/C:', type: 'directory' }], nextCursor: null }
        : { index: { state: 'building' }, manifestUnavailable: true, data: [], nextCursor: null }));
      await openSelectStep();

      expect((await screen.findByTestId('snapshot-index-building')).textContent).toMatch(/Preparing this snapshot's file list/);
      expect(screen.queryByText('No files available for this snapshot.')).toBeNull();

      ready = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });

      expect(await screen.findByRole('checkbox', { name: /Select folder C:/i })).toBeTruthy();
      expect(screen.queryByTestId('snapshot-index-building')).toBeNull();
    });

    it('an integrity failure says so and offers no retry', async () => {
      arrange(() => ({ index: { state: 'unavailable', failure: 'manifest_differs_from_attestation', retryable: false, deviceLocal: false }, data: [] }));
      await openSelectStep();
      expect((await screen.findByTestId('snapshot-index-unavailable')).textContent).toMatch(/failed its integrity check/);
      expect(screen.queryByTestId('snapshot-index-retry')).toBeNull();
    });

    it('a device-local snapshot says the list cannot be read from there', async () => {
      arrange(() => ({ index: { state: 'unavailable', failure: 'manifest_missing', retryable: true, deviceLocal: true }, data: [] }));
      await openSelectStep();
      expect((await screen.findByTestId('snapshot-index-unavailable')).textContent).toMatch(/stored on the device/);
    });

    it('a retryable failure retries through runAction and shows building', async () => {
      arrange((url) => (url.endsWith('/file-index/rebuild')
        ? makeJsonResponse({ index: { state: 'building' } }, true, 202)
        : { index: { state: 'unavailable', failure: 'provider_error', retryable: true, deviceLocal: false }, data: [] }));
      await openSelectStep();
      fireEvent.click(await screen.findByTestId('snapshot-index-retry'));
      expect(await screen.findByTestId('snapshot-index-building')).toBeTruthy();
      expect(fetchMock).toHaveBeenCalledWith('/backup/snapshots/snap-1/file-index/rebuild', { method: 'POST' });
    });

    it('a truly empty snapshot keeps the existing empty message', async () => {
      arrange(() => ({ index: { state: 'ready' }, data: [], nextCursor: null }));
      await openSelectStep();
      expect(await screen.findByText('No files available for this snapshot.')).toBeTruthy();
    });
  });

  describe('a failed read is said, never drawn as empty (F13, F14)', () => {
    const answers = (browse: () => Response, history: () => Response) => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/snapshots') return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot' }] });
        if (url.startsWith('/backup/snapshots/snap-1/browse')) return browse();
        if (url === '/backup/restore?limit=6') return history();
        return makeJsonResponse({}, false, 404);
      });
    };
    const row = (id: string, status: string) => ({
      id, status, snapshotId: 'snap-1', deviceId: 'd', deviceName: `PC-${status}`, restoreType: 'full',
      createdAt: '2026-03-31T10:00:00.000Z', updatedAt: '2026-03-31T10:00:00.000Z',
    });

    it('shows the history error with Retry in place of the history', async () => {
      let broken = true;
      answers(() => makeJsonResponse({ data: [] }), () => (broken ? makeJsonResponse({}, false) : makeJsonResponse({ data: [row('r1', 'completed')] })));
      render(<RestoreWizard orgId="org-1" />);
      const failed = await screen.findByTestId('restore-history-error');
      expect(screen.queryByText(/No restore history yet/)).toBeNull();
      broken = false;
      fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
      expect((await screen.findAllByText(/PC-completed/)).length).toBeGreaterThan(0);
      expect(screen.queryByTestId('restore-history-error')).toBeNull();
    });

    it('says the files could not be read and reads them again on Retry', async () => {
      let broken = true;
      answers(
        () => (broken ? makeJsonResponse({}, false) : makeJsonResponse({ data: [{ name: 'a.txt', path: '/a.txt', type: 'file' }] })),
        () => makeJsonResponse({ data: [] }),
      );
      render(<RestoreWizard orgId="org-1" initialSnapshotId="snap-1" />);
      await screen.findByText('Restore Wizard');
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      fireEvent.click(screen.getByRole('button', { name: /Selective Restore/i }));
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      const failed = await screen.findByTestId('restore-files-error');
      expect(screen.queryByText('No files available for this snapshot.')).toBeNull();
      broken = false;
      fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('a.txt')).toBeTruthy();
      expect(screen.queryByTestId('restore-files-error')).toBeNull();
    });

    it('draws only a completed restore as a success (F3)', async () => {
      const tones = {
        completed: 'success', cancelled: 'neutral', partial: 'warning', completed_with_errors: 'warning',
        failed: 'destructive', running: 'running', pending: 'running', something_new: 'warning',
      };
      answers(() => makeJsonResponse({ data: [] }), () => makeJsonResponse({ data: Object.keys(tones).map((status) => row(status, status)) }));
      render(<RestoreWizard orgId="org-1" />);
      for (const [status, tone] of Object.entries(tones)) {
        expect(await screen.findByTestId(`restore-history-status-${status}`)).toHaveAttribute('data-tone', tone);
      }
    });
  });

  it('browses selective-restore files one directory at a time and keeps selections across directories (#8230)', async () => {
    const browseCalls: string[] = [];
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', status: 'Ready', size: '4 GB' }] });
      }
      if (url.startsWith('/backup/snapshots/snap-1/browse')) {
        browseCalls.push(url);
        if (url === '/backup/snapshots/snap-1/browse') {
          return makeJsonResponse({
            data: [
              { name: 'C:', path: '/C:', type: 'directory' },
              { name: 'root.txt', path: 'root.txt', type: 'file', sizeBytes: 1 },
            ],
            nextCursor: null,
          });
        }
        if (url === '/backup/snapshots/snap-1/browse?dir=%2FC%3A') {
          return makeJsonResponse({
            data: [{ name: 'a.txt', path: 'C:/a.txt', type: 'file', sizeBytes: 2 }],
            nextCursor: null,
          });
        }
      }
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });

    render(<RestoreWizard orgId="org-1" initialSnapshotId="snap-1" initialSelectedPaths={['root.txt']} />);
    await screen.findByText('Restore Wizard');
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));

    expect(((await screen.findByRole('checkbox', { name: /root\.txt/i })) as HTMLInputElement).checked).toBe(true);
    expect(browseCalls).toEqual(['/backup/snapshots/snap-1/browse']);

    fireEvent.click(screen.getByRole('button', { name: 'C:/' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /a\.txt/i }));
    expect(browseCalls).toEqual([
      '/backup/snapshots/snap-1/browse',
      '/backup/snapshots/snap-1/browse?dir=%2FC%3A',
    ]);

    // Back at the root, the earlier selection is still checked.
    fireEvent.click(screen.getByRole('button', { name: 'Up' }));
    expect(((await screen.findByRole('checkbox', { name: /root\.txt/i })) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/2 files? selected|2/)).toBeTruthy();
  });
  describe('scopes step 1 to one device (#9627)', () => {
    // Newest-first, as GET /backup/snapshots returns them: the org's newest
    // snapshot belongs to FILESERVER, not the device the operator came for.
    const multiDeviceSnapshots = [
      { id: 'snap-b2', deviceId: 'dev-b', deviceName: 'FILESERVER', label: 'FS newest', createdAt: '2026-10-20T10:00:00.000Z' },
      { id: 'snap-a1', deviceId: 'dev-a', deviceName: 'DC01', label: 'DC nightly', createdAt: '2026-10-19T10:00:00.000Z' },
      { id: 'snap-b1', deviceId: 'dev-b', deviceName: 'FILESERVER', label: 'FS older', createdAt: '2026-10-18T10:00:00.000Z' },
    ];

    beforeEach(() => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/snapshots') return makeJsonResponse({ data: multiDeviceSnapshots });
        if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
        return makeJsonResponse({ data: [] });
      });
    });

    it('preselects no snapshot and lists none until a device is chosen', async () => {
      render(<RestoreWizard orgId="org-1" />);
      const select = await screen.findByTestId('restore-device-select');

      expect((select as HTMLSelectElement).value).toBe('');
      expect(screen.queryByRole('button', { name: /FS newest/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /DC nightly/i })).toBeNull();
      expect((screen.getByRole('button', { name: /Continue/i }) as HTMLButtonElement).disabled).toBe(true);
      // Nothing reached the browse endpoint: no snapshot is selected.
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/browse'))).toBe(false);
    });

    it('lists only the chosen device\'s snapshots and names the device on Review', async () => {
      render(<RestoreWizard orgId="org-1" />);
      fireEvent.change(await screen.findByTestId('restore-device-select'), { target: { value: 'dev-a' } });

      const dcCard = screen.getByRole('button', { name: /DC nightly/i });
      expect(dcCard.className).toContain('border-primary');
      expect(screen.queryByRole('button', { name: /FS newest/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /FS older/i })).toBeNull();

      for (let index = 0; index < 4; index += 1) {
        fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      }
      expect(screen.getByTestId('restore-review-device').textContent).toContain('DC01');
      expect(screen.getByTestId('restore-review-snapshot').textContent).toContain('DC nightly');
    });

    it('switching device drops the previous device\'s snapshot', async () => {
      render(<RestoreWizard orgId="org-1" />);
      const select = await screen.findByTestId('restore-device-select');
      fireEvent.change(select, { target: { value: 'dev-a' } });
      expect(screen.getByRole('button', { name: /DC nightly/i }).className).toContain('border-primary');

      fireEvent.change(select, { target: { value: 'dev-b' } });
      expect(screen.queryByRole('button', { name: /DC nightly/i })).toBeNull();
      // The newest snapshot of the newly chosen device, never the old pick.
      expect(screen.getByRole('button', { name: /FS newest/i }).className).toContain('border-primary');
      expect(screen.getByRole('button', { name: /FS older/i }).className).not.toContain('border-primary');
    });

    it('does not swap a carried snapshot that is no longer listed for another one', async () => {
      // Single-device org: without the guard, the device would be implied and
      // its newest snapshot silently substituted for the one the link named.
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/snapshots') return makeJsonResponse({ data: multiDeviceSnapshots.filter((snap) => snap.deviceId === 'dev-b') });
        if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
        return makeJsonResponse({ data: [] });
      });
      render(<RestoreWizard orgId="org-1" initialSnapshotId="snap-gone" initialSelectedPaths={['/a.txt']} />);
      const select = await screen.findByTestId('restore-device-select');

      expect((select as HTMLSelectElement).value).toBe('');
      expect(screen.getByTestId('restore-carried-snapshot-missing')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /FS newest/i })).toBeNull();
      expect((screen.getByRole('button', { name: /Continue/i }) as HTMLButtonElement).disabled).toBe(true);

      // An explicit device choice then works as usual.
      fireEvent.change(select, { target: { value: 'dev-b' } });
      expect(screen.getByRole('button', { name: /FS newest/i }).className).toContain('border-primary');
    });

    it('restores the chosen device\'s snapshot after a switch, not the earlier pick', async () => {
      fetchMock.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === '/backup/snapshots') return makeJsonResponse({ data: multiDeviceSnapshots });
        if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
        if (url === '/backup/restore' && init?.method === 'POST') {
          return makeJsonResponse({ data: { id: 'restore-1', snapshotId: 'snap-a1', deviceId: 'dev-a', restoreType: 'full', status: 'pending', createdAt: '2026-10-21T10:00:00.000Z', updatedAt: '2026-10-21T10:00:00.000Z' } });
        }
        return makeJsonResponse({ data: [] });
      });
      render(<RestoreWizard orgId="org-1" />);
      const select = await screen.findByTestId('restore-device-select');
      fireEvent.change(select, { target: { value: 'dev-b' } });
      fireEvent.click(screen.getByRole('button', { name: /FS older/i }));
      fireEvent.change(select, { target: { value: 'dev-a' } });

      for (let index = 0; index < 4; index += 1) {
        fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      }
      expect(screen.getByTestId('restore-review-device').textContent).toContain('DC01');
      fireEvent.click(screen.getByRole('button', { name: /Start restore/i }));

      await waitFor(() => {
        const post = fetchMock.mock.calls.find(([url, init]) => String(url) === '/backup/restore' && init?.method === 'POST');
        expect(post).toBeTruthy();
        expect(JSON.parse(String(post![1]!.body)).snapshotId).toBe('snap-a1');
      });
    });

    it('selects nothing for a carried snapshot no longer listed in a multi-device org', async () => {
      render(<RestoreWizard orgId="org-1" initialSnapshotId="snap-gone" />);
      const select = await screen.findByTestId('restore-device-select');

      expect((select as HTMLSelectElement).value).toBe('');
      expect(screen.getByTestId('restore-carried-snapshot-missing')).toBeTruthy();
      expect((screen.getByRole('button', { name: /Continue/i }) as HTMLButtonElement).disabled).toBe(true);
    });

    it('scopes a single-device org to that device and its newest snapshot without a click', async () => {
      fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url === '/backup/snapshots') return makeJsonResponse({ data: multiDeviceSnapshots.filter((snap) => snap.deviceId === 'dev-b') });
        if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
        return makeJsonResponse({ data: [] });
      });
      render(<RestoreWizard orgId="org-1" />);
      const select = await screen.findByTestId('restore-device-select');

      expect((select as HTMLSelectElement).value).toBe('dev-b');
      expect(screen.getByRole('button', { name: /FS newest/i }).className).toContain('border-primary');
      expect(screen.queryByTestId('restore-carried-snapshot-missing')).toBeNull();
    });

    it('clears carried selective paths when the operator switches to another device', async () => {
      render(<RestoreWizard orgId="org-1" initialSnapshotId="snap-b1" initialSelectedPaths={['/Documents/report.txt']} />);
      const select = await screen.findByTestId('restore-device-select');
      fireEvent.change(select, { target: { value: 'dev-a' } });

      for (let index = 0; index < 2; index += 1) {
        fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
      }
      expect(screen.getByTestId('restore-missing')).toHaveTextContent('Choose at least one file or folder to continue.');
      expect(screen.getByRole('button', { name: /5\. Review/i })).toBeDisabled();
    });

    it('scopes to the device of a snapshot carried in from SnapshotBrowser', async () => {
      render(<RestoreWizard orgId="org-1" initialSnapshotId="snap-b1" />);
      const select = await screen.findByTestId('restore-device-select');

      expect((select as HTMLSelectElement).value).toBe('dev-b');
      expect(screen.getByRole('button', { name: /FS older/i }).className).toContain('border-primary');
      expect(screen.getByRole('button', { name: /FS newest/i }).className).not.toContain('border-primary');
      expect(screen.queryByRole('button', { name: /DC nightly/i })).toBeNull();
    });
  });
});

describe('RestoreWizard folder selection (#9628)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const mockTree = (fileCount: number) => {
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/backup/snapshots') {
        return makeJsonResponse({ data: [{ id: 'snap-1', label: 'Server snapshot', status: 'Ready', size: '4 GB' }] });
      }
      if (url === '/backup/snapshots/snap-1/browse') {
        return makeJsonResponse({
          data: [{ name: 'Finance', path: '/Finance', type: 'directory', fileCount }],
        });
      }
      if (url === '/backup/restore?limit=6') return makeJsonResponse({ data: [] });
      return makeJsonResponse({}, false, 404);
    });
  };

  const openSelectStep = async (initialSelectedPaths?: string[]) => {
    render(<RestoreWizard orgId="org-1" initialSnapshotId="snap-1" initialSelectedPaths={initialSelectedPaths} />);
    await screen.findByText('Restore Wizard');
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    if (!initialSelectedPaths) fireEvent.click(screen.getByRole('button', { name: /Selective Restore/i }));
    fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    return screen.findByRole('checkbox', { name: /Select folder Finance/i });
  };

  it('renders a checkbox with the file count on a directory row and selects it', async () => {
    mockTree(12);
    const checkbox = (await openSelectStep()) as HTMLInputElement;
    expect(screen.getByText('12 files')).toBeTruthy();
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);
  });

  it('shows the folder as indeterminate when only some of its files are selected', async () => {
    mockTree(12);
    const checkbox = (await openSelectStep(['/Finance/q3.xlsx'])) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.indeterminate).toBe(true);
  });

  it('asks (in-app dialog, not window.confirm) before selecting a folder past 1,000 files, and respects a refusal', async () => {
    mockTree(5000);
    const nativeConfirm = vi.spyOn(window, 'confirm');
    const checkbox = (await openSelectStep()) as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(screen.getByTestId('restore-large-folder-dialog').textContent).toContain('5,000');
    expect(checkbox.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));
    expect(screen.queryByTestId('restore-large-folder-dialog')).toBeNull();
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    fireEvent.click(screen.getByTestId('restore-large-folder-confirm'));
    expect(checkbox.checked).toBe(true);
    expect(nativeConfirm).not.toHaveBeenCalled();
    nativeConfirm.mockRestore();
  });

  it('summarises a selected folder as a folder, not "1 file", and formats large counts', async () => {
    mockTree(10001);
    const checkbox = (await openSelectStep(['/Finance/q3.xlsx'])) as HTMLInputElement;
    expect(screen.getByText((10001).toLocaleString() + ' files')).toBeTruthy();
    fireEvent.click(checkbox);
    expect(screen.getByTestId('restore-large-folder-dialog').textContent).toContain((10001).toLocaleString());
    fireEvent.click(screen.getByTestId('restore-large-folder-confirm'));
    for (let index = 0; index < 2; index += 1) {
      fireEvent.click(screen.getByRole('button', { name: /Continue/i }));
    }
    expect(screen.getByText('1 file, 1 folder')).toBeTruthy();
    expect(screen.queryByText('2 files selected')).toBeNull();
  });
});
