import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MergeOrgModal, { MERGE_POLL_INTERVAL_MS, MERGE_POLL_MAX_FAILURES } from './MergeOrgModal';
import type { Organization } from './organizationTypes';
import { fetchWithAuth, handleSessionExpired } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const sessionExpiredMock = vi.mocked(handleSessionExpired);
const toastMock = vi.mocked(showToast);

const jsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const LOSER: Organization = {
  id: 'loser-1111-1111-1111-111111111111',
  name: 'Acme Legacy',
  status: 'active',
  deviceCount: 3,
  createdAt: '2026-01-01T00:00:00Z',
};

const SURVIVOR: Organization = {
  id: 'survivor-2222-2222-2222-222222222222',
  name: 'Acme Corp',
  status: 'active',
  deviceCount: 40,
  createdAt: '2026-01-01T00:00:00Z',
};

const TRIAL_ORG: Organization = {
  id: 'trial-3333-3333-3333-333333333333',
  name: 'Trial Co',
  status: 'trial',
  deviceCount: 1,
  createdAt: '2026-01-01T00:00:00Z',
};

const SUSPENDED_ORG: Organization = {
  id: 'suspended-4444-4444-4444-444444444444',
  name: 'Suspended Co',
  status: 'suspended',
  deviceCount: 1,
  createdAt: '2026-01-01T00:00:00Z',
};

const QUICK_SUPPORT_ORG: Organization = {
  id: 'qs-5555-5555-5555-555555555555',
  name: 'Quick Support',
  status: 'active',
  type: 'quick_support',
  deviceCount: 0,
  createdAt: '2026-01-01T00:00:00Z',
};

const ALL_ORGS = [LOSER, SURVIVOR, TRIAL_ORG, SUSPENDED_ORG, QUICK_SUPPORT_ORG];

const PREVIEW_OK = {
  tables: [
    { table: 'devices', policy: 'repoint-dedupe', loserRows: 12, wouldDrop: 0 },
    { table: 'alerts', policy: 'keep-survivor', loserRows: 4, wouldDrop: 1 },
  ],
  totalMovableRows: 16,
  verdict: 'ok' as const,
  warnings: [
    'this merge will REVOKE 1 live API key belonging to the merged-away organization',
    "the merged-away organization's audit and provenance trail is PERMANENTLY DESTROYED by this merge",
  ],
};

const PREVIEW_TOO_LARGE = {
  tables: [],
  totalMovableRows: 999999,
  verdict: 'too-large' as const,
  warnings: ['this merge will REVOKE 3 live API keys belonging to the merged-away organization'],
};

const PREVIEW_BLOCKED = {
  tables: [{ table: 'pam_actuations', policy: 'blocks-merge', loserRows: 3, wouldDrop: 0 }],
  totalMovableRows: 0,
  verdict: 'blocked' as const,
  warnings: [],
  blockers: [
    'merge blocked: the merged-away organization holds durable PAM lifecycle evidence ' +
      '(3 pam_actuations row(s), 0 pam_actuation_results row(s)). Privileged-access evidence is never ' +
      're-tenanted, destroyed, or bypassed by a merge. If the surviving organization is the one without ' +
      'PAM evidence, merge in the opposite direction; otherwise these organizations cannot be merged. ' +
      'Audit-admin retention is not a merge mechanism.',
  ],
};

interface MergeResponse {
  payload: unknown;
  status?: number;
}

function routeFetch(handlers: {
  preview?: (body: unknown) => unknown;
  merge?: (body: unknown) => MergeResponse;
  poll?: (jobId: string) => unknown;
}) {
  fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST' && url.endsWith('/merge-preview')) {
      const body = JSON.parse(String(init.body));
      return jsonResponse(handlers.preview?.(body) ?? PREVIEW_OK);
    }
    if (init?.method === 'POST' && /\/organizations\/[^/]+\/merge$/.test(url)) {
      const body = JSON.parse(String(init.body));
      const { payload, status = 202 } = handlers.merge?.(body) ?? { payload: { jobId: 'job-1' } };
      return jsonResponse(payload, status < 400, status);
    }
    if (url.includes('/merge-runs/')) {
      const jobId = url.split('/merge-runs/')[1];
      return jsonResponse(handlers.poll?.(jobId) ?? { state: 'active' });
    }
    return jsonResponse({});
  });
}

async function selectSurvivorAndTypeName() {
  fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
  await waitFor(() => screen.getByTestId('org-merge-confirm-input'));
  fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: LOSER.name } });
}

beforeEach(() => {
  fetchMock.mockReset();
  sessionExpiredMock.mockReset();
  toastMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('MergeOrgModal — survivor picker', () => {
  it('excludes the loser, quick_support orgs, and non-active/trial orgs', () => {
    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
    );

    const select = screen.getByTestId('org-merge-survivor-select');
    const optionNames = within(select)
      .getAllByRole('option')
      .map((o) => o.textContent);

    expect(optionNames).toContain('Acme Corp');
    expect(optionNames).toContain('Trial Co');
    expect(optionNames).not.toContain('Acme Legacy'); // the loser itself
    expect(optionNames).not.toContain('Suspended Co');
    expect(optionNames).not.toContain('Quick Support');
  });
});

describe('MergeOrgModal — preview', () => {
  it('names kinds of records, never the tables of the database', async () => {
    routeFetch({
      preview: () => ({
        ...PREVIEW_OK,
        tables: [
          { table: 'device_disks', policy: 'repoint', loserRows: 1200, wouldDrop: 0 },
          { table: 'devices', policy: 'repoint', loserRows: 5, wouldDrop: 2 },
          { table: 'zz_new_thing', policy: 'repoint', loserRows: 3, wouldDrop: 0 },
        ],
      }),
    });
    render(<MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    const list = await screen.findByTestId('org-merge-tables-list');
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Devices: 1,205 will move, 2 of them will not be kept',
      'Other records: 3 will move',
    ]);
    expect(list.innerHTML).not.toMatch(/device_disks|zz_new_thing/);
    expect(screen.getByText('Records of this organization')).toBeInTheDocument();
    expect(screen.queryByText('What moves')).toBeNull();
    expect(screen.queryByText(/tables|rows/i)).not.toBeInTheDocument();
  });

  it('says what stays and what is deleted, and the moving parts add up to the total', async () => {
    routeFetch({
      preview: () => ({
        ...PREVIEW_OK,
        totalMovableRows: 31,
        tables: [
          { table: 'devices', policy: 'repoint', loserRows: 20, wouldDrop: 0 },
          { table: 'device_ownership_epochs', policy: 'leave-for-erasure', loserRows: 6, wouldDrop: 6 },
          { table: 'users', policy: 'custom', loserRows: 1, wouldDrop: 0 },
          { table: 'pam_actuations', policy: 'epoch-frozen', loserRows: 7, wouldDrop: 0 },
          { table: 'invoice_collection_attempts', policy: 'blocks-merge', loserRows: 10, wouldDrop: 0 },
          { table: 'audit_logs', policy: 'leave-for-erasure', loserRows: 900, wouldDrop: 900 },
        ],
      }),
    });
    render(<MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    const list = await screen.findByTestId('org-merge-tables-list');
    const lines = within(list).getAllByRole('listitem').map((li) => li.textContent ?? '');
    expect(lines).toEqual([
      'Devices: 20 will move; 6 will be permanently deleted',
      'Contacts, users and access: 1 will move; 7 will stay with the old organization',
      'Billing and contracts: 10 will move',
      'Audit history: 900 will be permanently deleted',
    ]);
    const moving = lines.reduce((sum, line) => sum + Number(/(\d+) will move/.exec(line)?.[1] ?? 0), 0);
    expect(screen.getByTestId('org-merge-total-rows')).toHaveTextContent(`${moving} records will move`);
  });

  it('fetches and renders the preview on survivor selection', async () => {
    routeFetch({});
    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
    );

    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });

    await waitFor(() => expect(screen.getByTestId('org-merge-total-rows')).toHaveTextContent('16'));
    expect(within(screen.getByTestId('org-merge-tables-list')).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Devices: 12 will move',
      'Alerts and monitoring: 4 will move, 1 of them will not be kept',
    ]);
    for (const warning of PREVIEW_OK.warnings) {
      expect(screen.getByText(warning)).toBeInTheDocument();
    }

    const previewCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/merge-preview'));
    expect(previewCall).toBeTruthy();
    expect(String(previewCall![0])).toContain(LOSER.id);
    expect(JSON.parse(String((previewCall![1] as RequestInit).body))).toEqual({ survivorId: SURVIVOR.id });
  });

  it('disables the confirm path and shows refusal copy on a too-large verdict', async () => {
    routeFetch({ preview: () => PREVIEW_TOO_LARGE });
    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
    );

    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });

    await waitFor(() => expect(screen.getByTestId('org-merge-too-large')).toBeInTheDocument());
    expect(screen.queryByTestId('org-merge-confirm-input')).not.toBeInTheDocument();
    expect(screen.getByTestId('org-merge-submit')).toBeDisabled();
    // Warnings (audit-trail destruction, key revocation, ...) must still be
    // visible on a too-large refusal — a self-hosted operator raising the
    // row limit and retrying, or a partner deciding whether to contact
    // support, still needs to see what's at stake.
    for (const warning of PREVIEW_TOO_LARGE.warnings) {
      expect(screen.getByText(warning)).toBeInTheDocument();
    }
  });

  it('renders blockers and refuses to proceed when the preview verdict is blocked', async () => {
    routeFetch({ preview: () => PREVIEW_BLOCKED });
    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
    );

    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('durable PAM lifecycle evidence');
    expect(alert).toHaveTextContent('Audit-admin retention is not a merge mechanism');
    // Refused, not retryable — the typed-name confirm step never appears and
    // submit stays disabled, mirroring the too-large refusal above.
    expect(screen.queryByTestId('org-merge-confirm-input')).not.toBeInTheDocument();
    expect(screen.getByTestId('org-merge-submit')).toBeDisabled();
    expect(screen.queryByTestId('org-merge-too-large')).not.toBeInTheDocument();
  });
});

describe('MergeOrgModal — localized blockerCodes (PAM ownership epoch)', () => {
  const COPY: Array<[string, RegExp]> = [
    ['pam_open_actuation', /privileged-access \(PAM\) sessions that have not finished cleanup/i],
    ['pam_evidence', /not enabled on this deployment/i],
    ['payment_in_flight', /payment .* still in flight/i],
    ['lineage_depth', /merged too many times/i],
    // W4 (#11381) D8: the loser's proven Microsoft tenant vs any survivor tenant mapping.
    ['entra_tenant_conflict', /proven Microsoft tenant/i],
  ];

  for (const [code, copy] of COPY) {
    it(`renders localized copy for ${code} and keeps the raw server text as detail`, async () => {
      routeFetch({
        preview: () => ({ ...PREVIEW_BLOCKED, blockers: ['raw english server text'], blockerCodes: [code] }),
      });
      render(
        <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
      );
      fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(copy);
      expect(screen.getByTestId(`org-merge-blocker-${code}`)).toHaveTextContent(copy);
      expect(screen.getByTestId('org-merge-blocker-raw')).toHaveTextContent('raw english server text');
      expect(screen.getByTestId('org-merge-submit')).toBeDisabled();
    });
  }

  it('toasts localized copy when the merge POST is refused 422 ORG_MERGE_BLOCKED with blockerCodes', async () => {
    routeFetch({
      merge: () => ({
        payload: {
          error: 'raw english server text',
          code: 'ORG_MERGE_BLOCKED',
          blockers: ['raw english server text'],
          blockerCodes: ['pam_open_actuation'],
        },
        status: 422,
      }),
    });
    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
    );
    await selectSurvivorAndTypeName();
    fireEvent.click(screen.getByTestId('org-merge-submit'));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringMatching(/have not finished cleanup/i),
        }),
      ),
    );
  });
});

describe('MergeOrgModal — typed-name confirmation', () => {
  it('keeps the confirm button disabled until the typed name matches exactly (case-sensitive)', async () => {
    routeFetch({});
    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
    );
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    await waitFor(() => screen.getByTestId('org-merge-confirm-input'));

    const submit = screen.getByTestId('org-merge-submit');
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: 'acme legacy' } });
    expect(submit).toBeDisabled();

    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: LOSER.name } });
    expect(submit).not.toBeDisabled();
  });
});

describe('MergeOrgModal — submit + progress', () => {
  it('POSTs the merge with {survivorId, confirmName}, polls until completed, renders the result, and calls onMerged', async () => {
    vi.useFakeTimers();
    const onMerged = vi.fn();
    let pollCalls = 0;
    routeFetch({
      poll: () => {
        pollCalls += 1;
        return pollCalls < 2
          ? { state: 'active' }
          : {
              state: 'completed',
              result: {
                tables: { devices: { moved: 12, dropped: 0 }, alerts: { moved: 3, dropped: 1 } },
                warnings: ['w1'],
                mergeEventId: 'evt-1',
              },
            };
      },
    });

    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={onMerged} onDoneClose={vi.fn()} />,
    );
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: LOSER.name } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('org-merge-submit'));
      await vi.advanceTimersByTimeAsync(0);
    });

    const mergeCall = fetchMock.mock.calls.find(
      ([url, init]) => /\/organizations\/[^/]+\/merge$/.test(String(url)) && (init as RequestInit)?.method === 'POST',
    );
    expect(mergeCall).toBeTruthy();
    expect(JSON.parse(String((mergeCall![1] as RequestInit).body))).toEqual({
      survivorId: SURVIVOR.id,
      confirmName: LOSER.name,
    });
    expect(screen.getByTestId('org-merge-progress')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MERGE_POLL_INTERVAL_MS);
    });

    expect(screen.getByTestId('org-merge-done')).toBeInTheDocument();
    const summary = screen.getByTestId('org-merge-result-summary');
    expect(summary).toHaveTextContent('15');
    expect(summary).toHaveTextContent('1');
    expect(screen.getByText('w1')).toBeInTheDocument();
    expect(onMerged).toHaveBeenCalledWith(LOSER.id, SURVIVOR.id);
  });

  it('stops polling on unmount and drops an in-flight poll response that resolves after unmount', async () => {
    vi.useFakeTimers();
    const onMerged = vi.fn();
    let pollCalls = 0;
    let releaseSecondPoll: ((body: unknown) => void) | undefined;
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/merge-preview')) return jsonResponse(PREVIEW_OK);
      if (init?.method === 'POST' && /\/organizations\/[^/]+\/merge$/.test(url)) {
        return jsonResponse({ jobId: 'job-1' }, true, 202);
      }
      if (url.includes('/merge-runs/')) {
        pollCalls += 1;
        if (pollCalls === 1) return jsonResponse({ state: 'active' }); // proves ticking actually happens
        // The SECOND tick — the one that fires while unmounting is racing
        // it — is held open so the test can resolve it once the component is
        // already gone.
        return new Promise<Response>((resolve) => {
          releaseSecondPoll = (body: unknown) => resolve(jsonResponse(body));
        });
      }
      return jsonResponse({});
    });

    const { unmount } = render(
      <MergeOrgModal
        loserOrg={LOSER}
        orgs={ALL_ORGS}
        onClose={vi.fn()}
        onMerged={onMerged}
        onDoneClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: LOSER.name } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('org-merge-submit'));
      await vi.advanceTimersByTimeAsync(0); // the immediate first poll: 'active'
    });
    expect(pollCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MERGE_POLL_INTERVAL_MS); // the second, scheduled tick
    });
    expect(pollCalls).toBe(2);
    expect(releaseSecondPoll).toBeTruthy();

    unmount();

    // No further ticks are ever scheduled post-unmount...
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MERGE_POLL_INTERVAL_MS * 3);
    });
    expect(pollCalls).toBe(2);

    // ...and the already-in-flight second request, resolved only now (with a
    // genuine completed+result payload that WOULD otherwise finish the
    // merge), must be recognized as stale and dropped rather than updating
    // state on an unmounted component or firing onMerged late.
    await act(async () => {
      releaseSecondPoll!({
        state: 'completed',
        result: { tables: { devices: { moved: 1, dropped: 0 } }, warnings: [], mergeEventId: 'evt-late' },
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onMerged).not.toHaveBeenCalled();
  });

  it('drops a merge POST response that resolves after unmount (no phase change, no polling, no onMerged)', async () => {
    vi.useFakeTimers();
    const onMerged = vi.fn();
    let releaseMerge: ((body: unknown, status?: number) => void) | undefined;
    let pollCalls = 0;
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/merge-preview')) return jsonResponse(PREVIEW_OK);
      if (init?.method === 'POST' && /\/organizations\/[^/]+\/merge$/.test(url)) {
        // The merge POST itself never resolves until the test releases it —
        // this is the path finding #3's re-review flagged: `startPolling`
        // mints a FRESH token on every call, so if this resolves after
        // unmount, the poll-token guard (proven above) never even gets a
        // chance to catch it — the fix has to stop it before that.
        return new Promise<Response>((resolve) => {
          releaseMerge = (body: unknown, status = 202) => resolve(jsonResponse(body, status < 400, status));
        });
      }
      if (url.includes('/merge-runs/')) {
        pollCalls += 1;
        return jsonResponse({ state: 'active' });
      }
      return jsonResponse({});
    });

    const { unmount } = render(
      <MergeOrgModal
        loserOrg={LOSER}
        orgs={ALL_ORGS}
        onClose={vi.fn()}
        onMerged={onMerged}
        onDoneClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: LOSER.name } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('org-merge-submit'));
      await vi.advanceTimersByTimeAsync(0); // the merge POST itself is held pending
    });

    // Still on the pick phase — the POST hasn't resolved yet.
    expect(screen.getByTestId('org-merge-survivor-select')).toBeInTheDocument();
    expect(releaseMerge).toBeTruthy();
    expect(pollCalls).toBe(0);

    unmount();

    await act(async () => {
      releaseMerge!({ jobId: 'job-1' }, 202);
      await vi.advanceTimersByTimeAsync(0);
    });

    // No phase transition to 'progress' happened — proven by the fact that
    // startPolling (and therefore pollJob) never ran at all, even after
    // advancing well past a poll interval.
    expect(pollCalls).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MERGE_POLL_INTERVAL_MS * 3);
    });
    expect(pollCalls).toBe(0);
    expect(onMerged).not.toHaveBeenCalled();
  });

  it('treats a completed run with no result as a failure, not a fabricated zero-row summary', async () => {
    vi.useFakeTimers();
    const onMerged = vi.fn();
    routeFetch({
      // A `completed` state with no `result` payload at all — a contract
      // violation the UI must not paper over by inventing a done summary.
      poll: () => ({ state: 'completed' }),
    });

    render(
      <MergeOrgModal
        loserOrg={LOSER}
        orgs={ALL_ORGS}
        onClose={vi.fn()}
        onMerged={onMerged}
        onDoneClose={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: LOSER.name } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('org-merge-submit'));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByTestId('org-merge-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('org-merge-done')).not.toBeInTheDocument();
    expect(screen.getByTestId('org-merge-failed-reason')).toHaveTextContent('returned no result data');
    expect(screen.getByTestId('org-merge-retry')).toBeInTheDocument();
    expect(onMerged).not.toHaveBeenCalled();
  });

  it('renders failedReason on a failed run and retries by re-POSTing merge', async () => {
    vi.useFakeTimers();
    let mergeCalls = 0;
    const job2PollCounts: number[] = [];
    routeFetch({
      merge: () => {
        mergeCalls += 1;
        return { payload: { jobId: `job-${mergeCalls}` } };
      },
      poll: (jobId) => {
        if (jobId === 'job-1') return { state: 'failed', failedReason: 'boom' };
        job2PollCounts.push(1);
        return job2PollCounts.length < 2
          ? { state: 'active' }
          : { state: 'completed', result: { tables: {}, warnings: [], mergeEventId: 'evt-2' } };
      },
    });

    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={vi.fn()} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
    );
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: LOSER.name } });

    await act(async () => {
      fireEvent.click(screen.getByTestId('org-merge-submit'));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByTestId('org-merge-failed')).toBeInTheDocument();
    expect(screen.getByTestId('org-merge-failed-reason')).toHaveTextContent('boom');

    await act(async () => {
      fireEvent.click(screen.getByTestId('org-merge-retry'));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(mergeCalls).toBe(2);
    expect(screen.getByTestId('org-merge-progress')).toBeInTheDocument();
  });
});

describe('MergeOrgModal — server-side confirmName mismatch', () => {
  it('surfaces the 400 error without closing the modal', async () => {
    const onClose = vi.fn();
    routeFetch({
      merge: () => ({
        payload: { error: 'confirmName does not match the organization being merged away' },
        status: 400,
      }),
    });
    render(
      <MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} onClose={onClose} onMerged={vi.fn()} onDoneClose={vi.fn()} />,
    );
    await selectSurvivorAndTypeName();

    fireEvent.click(screen.getByTestId('org-merge-submit'));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('confirmName does not match'),
        }),
      ),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('org-merge-survivor-select')).toBeInTheDocument();
  });
});

describe('MergeOrgModal — stale preview race', () => {
  const SURVIVOR_B: Organization = {
    id: 'survivor-b-6666-6666-6666-666666666666',
    name: 'Beta Org',
    status: 'active',
    deviceCount: 5,
    createdAt: '2026-01-01T00:00:00Z',
  };
  const ORGS_WITH_B = [...ALL_ORGS, SURVIVOR_B];
  const PREVIEW_B = { ...PREVIEW_OK, totalMovableRows: 999, tables: [], warnings: [] };

  it('drops a stale preview response for a survivor that is no longer selected, even when it resolves last', async () => {
    let releaseA: ((data: unknown) => void) | undefined;
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/merge-preview')) {
        const body = JSON.parse(String(init.body)) as { survivorId: string };
        if (body.survivorId === SURVIVOR.id) {
          // Survivor A's request is requested FIRST but held open — it must
          // not win just because it started first.
          return new Promise<Response>((resolve) => {
            releaseA = (data: unknown) => resolve(jsonResponse(data));
          });
        }
        return jsonResponse(PREVIEW_B);
      }
      return jsonResponse({});
    });

    render(
      <MergeOrgModal
        loserOrg={LOSER}
        orgs={ORGS_WITH_B}
        onClose={vi.fn()}
        onMerged={vi.fn()}
        onDoneClose={vi.fn()}
      />,
    );

    // Select A, then rapidly reselect B before A's response ever arrives.
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR_B.id } });

    // B's (later) request resolves immediately.
    await waitFor(() => expect(screen.getByTestId('org-merge-total-rows')).toHaveTextContent('999'));

    // Now release A's (earlier) request — it resolves LAST. It must be
    // dropped rather than clobbering B's already-rendered preview.
    await act(async () => {
      releaseA!(PREVIEW_OK);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(screen.getByTestId('org-merge-total-rows')).toHaveTextContent('999');
  });
});

describe('MergeOrgModal: progress that cannot be read', () => {
  const done = { state: 'completed', result: { tables: { devices: { moved: 1, dropped: 0 } }, warnings: [], mergeEventId: 'evt' } };

  async function startMerge(poll: () => Promise<Response>) {
    vi.useFakeTimers();
    let polls = 0;
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/merge-preview')) return jsonResponse(PREVIEW_OK);
      if (url.endsWith('/merge')) return jsonResponse({ jobId: 'job-1' }, true, 202);
      polls += 1;
      return poll();
    });
    const handlers = { onClose: vi.fn(), onMerged: vi.fn(), onDoneClose: vi.fn(), onProgressUnknown: vi.fn() };
    render(<MergeOrgModal loserOrg={LOSER} orgs={ALL_ORGS} {...handlers} />);
    fireEvent.change(screen.getByTestId('org-merge-survivor-select'), { target: { value: SURVIVOR.id } });
    await tick(0);
    fireEvent.change(screen.getByTestId('org-merge-confirm-input'), { target: { value: LOSER.name } });
    fireEvent.click(screen.getByTestId('org-merge-submit'));
    await tick(0);
    return { ...handlers, polls: () => polls };
  }
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const failOut = async () => {
    for (let i = 1; i < MERGE_POLL_MAX_FAILURES; i += 1) await tick(MERGE_POLL_INTERVAL_MS);
  };

  it.each([
    ['answers 503', async () => jsonResponse({}, false, 503)],
    ['gets no answer', async () => { throw new TypeError('Failed to fetch'); }],
    ['answers something unreadable', async () => jsonResponse(null)],
  ])('stops asking after a while when the read %s, says that the merge goes on, and can be closed', async (_name, poll) => {
    const run = await startMerge(poll as () => Promise<Response>);
    expect(screen.queryByTestId('org-merge-progress-error')).toBeNull();
    await failOut();
    expect(screen.getByTestId('org-merge-progress-error')).toHaveTextContent('The progress of the merge could not be read');
    expect(screen.getByTestId('org-merge-progress-error')).toHaveTextContent('The merge goes on without this window.');
    expect(screen.queryByText('Merge in progress')).toBeNull();

    await tick(MERGE_POLL_INTERVAL_MS * 10);
    expect(run.polls()).toBe(MERGE_POLL_MAX_FAILURES);

    fireEvent.click(screen.getByTestId('org-merge-progress-close'));
    expect(run.onProgressUnknown).toHaveBeenCalledWith({ loser: LOSER, survivor: SURVIVOR, jobId: 'job-1' });
    expect(run.onClose).toHaveBeenCalledTimes(1);
    expect(run.onMerged).not.toHaveBeenCalled();
  });

  it('Escape closes it then, and not before', async () => {
    const run = await startMerge(async () => jsonResponse({}, false, 503));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(run.onClose).not.toHaveBeenCalled();
    await failOut();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(run.onProgressUnknown).toHaveBeenCalledTimes(1);
    expect(run.onClose).toHaveBeenCalledTimes(1);
  });

  it('a 404 for the run means that its result is not known: it stops at once, offers no Retry and points to the list', async () => {
    const run = await startMerge(async () => jsonResponse({ error: 'Merge run not found' }, false, 404));
    expect(screen.getByTestId('org-merge-progress-error')).toHaveTextContent('The result of the merge is not known');
    expect(screen.getByTestId('org-merge-progress-error')).toHaveTextContent('organization list');
    expect(screen.getByTestId('org-merge-progress-error')).not.toHaveTextContent('goes on');
    expect(screen.queryByTestId('org-merge-progress-error-retry')).toBeNull();
    await tick(MERGE_POLL_INTERVAL_MS * 10);
    expect(run.polls()).toBe(1);
    fireEvent.click(screen.getByTestId('org-merge-progress-close'));
    expect(run.onProgressUnknown).toHaveBeenCalledWith({ loser: LOSER, survivor: SURVIVOR, jobId: 'job-1', runNotFound: true });
    expect(run.onClose).toHaveBeenCalledTimes(1);
  });

  it('Retry reads the progress again and does not start a second merge', async () => {
    let up = false;
    const run = await startMerge(async () => (up ? jsonResponse(done) : jsonResponse({}, false, 503)));
    await failOut();
    up = true;
    fireEvent.click(screen.getByTestId('org-merge-progress-error-retry'));
    await tick(0);
    expect(screen.getByTestId('org-merge-done')).toBeInTheDocument();
    expect(run.onMerged).toHaveBeenCalledWith(LOSER.id, SURVIVOR.id);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/merge'))).toHaveLength(1);
  });

  it('a read that works in between starts the count again', async () => {
    let n = 0;
    await startMerge(async () => {
      n += 1;
      return n % MERGE_POLL_MAX_FAILURES === 0 ? jsonResponse({ state: 'active' }) : jsonResponse({}, false, 503);
    });
    for (let i = 0; i < MERGE_POLL_MAX_FAILURES * 3; i += 1) await tick(MERGE_POLL_INTERVAL_MS);
    expect(screen.queryByTestId('org-merge-progress-error')).toBeNull();
  });
});
