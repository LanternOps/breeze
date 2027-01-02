import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import CisBaselinesTab from './CisBaselinesTab';
import { fetchWithAuth } from '../../stores/auth';
import type { Baseline } from './types';

const ALL = [{ resource: '*', action: '*' }];
const user: { permissions: { resource: string; action: string }[]; canManagePartnerWide?: boolean } = { permissions: ALL };

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: typeof user }) => unknown) => selector({ user }),
  registerOrgIdProvider: vi.fn()
}));

// runAction's feedback channel. Same resolved module the component's
// runAction import pulls in, so this captures the real toast calls.
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const orgStoreState: {
  currentOrgId: string | null;
  organizations: unknown[];
  organizationsLoaded: boolean;
  allOrgs: boolean;
  error: string | null;
} = {
  currentOrgId: 'org-1',
  organizations: [{ id: 'org-1', name: 'Acme' }],
  organizationsLoaded: true,
  allOrgs: false,
  error: null
};

// useOrgScope imports the same module, so this mock covers the create gate too.
// Note it exposes no `.getState()`, so the non-hook `getOrgScope()` variant is
// NOT covered — move an org read into an event handler and this will throw.
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) =>
    selector ? selector(orgStoreState) : orgStoreState
}));

vi.mock('./CisBaselineDrawer', () => ({
  default: ({ baselineId, checkId, onClose }: { baselineId: string; checkId: string | null; onClose: () => void }) => (
    <button type="button" data-testid="drawer-of" onClick={onClose}>{baselineId} / {checkId ?? 'none'}</button>
  )
}));

vi.mock('./CisBaselineForm', () => ({
  default: ({ baseline: edited, onSaved }: { baseline: Baseline | null; onSaved: () => void }) => (
    <button type="button" data-testid="form-save" onClick={onSaved}>{edited?.name ?? 'new'}</button>
  )
}));

// The shared partner-wide capability gate (#2135). Mocked rather than driven
// through a forged JWT because the real hook reads useAuthStore out of the auth
// module this file already replaces.
const ownerScopeState: {
  isPartnerScope: boolean;
  defaultOwnerScope: 'organization' | 'partner';
} = { isPartnerScope: false, defaultOwnerScope: 'organization' };

vi.mock('@/hooks/useDefaultOwnerScope', () => ({
  useDefaultOwnerScope: () => ownerScopeState
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function listUrl(): string {
  const [url] = fetchWithAuthMock.mock.calls[0] as [string];
  return url;
}

const TWO_ORGS = [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }];

const baseline: Baseline = {
  id: 'baseline-1',
  orgId: 'org-1',
  partnerId: null,
  name: 'CIS Windows L1',
  osType: 'windows',
  level: 'l1',
  benchmarkVersion: '3.0.0',
  isActive: true,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z'
};

const partnerWideBaseline: Baseline = {
  ...baseline,
  id: 'baseline-2',
  orgId: null,
  partnerId: 'partner-1',
  name: 'CIS Windows L2 (fleet)'
};

/** Answers the list endpoint with `rows` and nothing else. */
function mockList(rows: Baseline[]): void {
  fetchWithAuthMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ data: rows, pagination: { total: rows.length } })
  } as unknown as Response);
}

/** Lists one active baseline, then answers POST /cis/scan with `scan`
 *  (the route's real success is a 202 with no row-visible effect). */
function mockScanFlow(scan: { ok: boolean; status: number; body: unknown } = {
  ok: true,
  status: 202,
  body: { message: 'CIS scan queued', jobId: 'job-1', baselineId: 'baseline-1' }
}): void {
  fetchWithAuthMock.mockImplementation((url: string) =>
    Promise.resolve(
      url.startsWith('/cis/scan')
        ? ({ ok: scan.ok, status: scan.status, json: async () => scan.body } as unknown as Response)
        : ({ ok: true, status: 200, json: async () => ({ data: [baseline], pagination: { total: 1 } }) } as unknown as Response)
    )
  );
}

describe('CisBaselinesTab org scoping', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.allOrgs = false;
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }];
    orgStoreState.organizationsLoaded = true;
    ownerScopeState.isPartnerScope = false;
    ownerScopeState.defaultOwnerScope = 'organization';
    showToast.mockClear();
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [], pagination: { total: 0 } })
    } as unknown as Response);
  });

  it('scopes the baseline list to the selected org', async () => {
    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(new URL(listUrl(), 'http://x').searchParams.get('orgId')).toBe('org-1');
  });

  it('refetches when the org selection changes', async () => {
    const { rerender } = render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));

    orgStoreState.currentOrgId = 'org-2';
    rerender(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    const [url] = fetchWithAuthMock.mock.calls[1] as [string];
    expect(new URL(url, 'http://x').searchParams.get('orgId')).toBe('org-2');
  });

  // The aborted request's `finally` still runs. If it cleared the loading flag,
  // the table would render "No baselines configured." over a pending load —
  // telling a user with data that they have none, until the refetch lands.
  it('keeps the spinner up when a superseded request aborts', async () => {
    // Honour the abort signal the way real fetch does. A mock that resolves
    // regardless never reaches the AbortError branch, so the test would pass
    // against the bug it is meant to catch.
    fetchWithAuthMock.mockImplementation((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError'))
        );
      })
    );

    const { rerender } = render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));

    // Switching org aborts request #1 and issues #2, which never settles — so
    // the window where #1's `finally` could wrongly clear the flag stays open.
    orgStoreState.currentOrgId = 'org-2';
    rerender(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));

    // Let #1's rejection run its catch/finally and React flush any state it set.
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    expect(screen.queryByText('No baselines configured.')).not.toBeInTheDocument();
    expect(await screen.findByRole('status', { name: 'Loading baselines...' })).toBeInTheDocument();
  });

  // Negative control for the test above: pins the refetch to the org CHANGING,
  // rather than leaning on the call count to catch an over-firing effect.
  it('does not refetch when re-rendered with the same org', async () => {
    const { rerender } = render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));

    rerender(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(1));
  });

  // `orgId=` (empty) fails the API's z.string().guid() and 400s the whole list,
  // so the param must be absent rather than blank when there is no org.
  it('omits orgId entirely in fleet view rather than sending a blank one', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = true;
    orgStoreState.organizations = TWO_ORGS;

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(new URL(listUrl(), 'http://x').searchParams.has('orgId')).toBe(false);
  });

  it('enables New Baseline when one org is in context', async () => {
    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /new baseline/i })).toBeEnabled();
  });

  // A partner with a real choice to make has to make it — the baseline's owner
  // must not be a surprise.
  it('disables New Baseline in fleet view for a multi-org partner', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = true;
    orgStoreState.organizations = TWO_ORGS;

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /new baseline/i })).toBeDisabled();
  });

  // But a single-org partner in fleet view has no ambiguity — the API resolves
  // their one org server-side, so gating them out would block a create the
  // server would have accepted.
  it('keeps New Baseline enabled in fleet view for a single-org partner', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = true;
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }];

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /new baseline/i })).toBeEnabled();
  });

  // The org context is not resolved on the first frame of a cold session.
  // Disabled is right, but "Select an organization" is not actionable yet.
  // Queuing a scan changes nothing on this row — the results land minutes later
  // on the Compliance tab — so without a toast the spinner stopping is the only
  // signal, and it looks exactly like a no-op.
  it('toasts a confirmation when a scan is queued', async () => {
    mockScanFlow();

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('CIS Windows L1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: expect.stringContaining('CIS Windows L1') })
      )
    );
  });

  // `POST /cis/scan` answers 202 also when no device was eligible; only
  // `jobId` tells the two apart.
  it.each([
    ['without a reason (an older API)', { message: 'CIS scan queued' }],
    ['with the reason code', { message: 'No CIS scan was queued', reason: 'no_eligible_devices' }],
  ])('says in its own words that no device was eligible, %s', async (_name, extra) => {
    mockScanFlow({ ok: true, status: 202, body: { jobId: null, baselineId: 'baseline-1', deviceCount: 0, ...extra } });
    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await screen.findByText('CIS Windows L1');
    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));

    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledTimes(1);
    const toast = showToast.mock.calls[0]![0];
    expect(toast.type).toBe('warning');
    expect(toast.message).toMatch(/no scan was started for CIS Windows L1.*eligible/i);
    expect(toast.message).not.toMatch(/queued/i);
    expect(toast.detail).toBeUndefined();
  });

  it.each([
    [1, 'Scan queued for CIS Windows L1 on 1 device'],
    [12, 'Scan queued for CIS Windows L1 on 12 devices'],
    [undefined, 'Scan queued for CIS Windows L1'],
  ])('says for how many devices the scan was queued: %s', async (deviceCount, message) => {
    mockScanFlow({ ok: true, status: 202, body: { message: 'CIS scan queued', jobId: 'job-1', baselineId: 'baseline-1', deviceCount } });
    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await screen.findByText('CIS Windows L1');
    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message }));
  });

  it('claims neither when the answer does not say whether a job was made', async () => {
    mockScanFlow({ ok: true, status: 202, body: null });
    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await screen.findByText('CIS Windows L1');
    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast.mock.calls[0]![0]).toMatchObject({ type: 'warning', message: expect.stringMatching(/does not say whether a scan was queued/i) });
  });

  // Negative control: the confirmation must be tied to the response, not fired
  // optimistically on click.
  it('does not claim success when the scan request fails', async () => {
    mockScanFlow({ ok: false, status: 400, body: { error: 'Baseline is inactive' } });

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('CIS Windows L1')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));

    await waitFor(() => expect(screen.getByText('Baseline is inactive')).toBeInTheDocument());
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  // The refresh of the page is what reads the list again after a save, and the
  // rows of before stay on screen until its answer.
  it('reads the list again after a save, and opens no form and no scan from the rows of before', async () => {
    const answers: ((rows: Baseline[]) => void)[] = [];
    fetchWithAuthMock.mockImplementation(() => new Promise((resolve) => {
      answers.push((rows) => resolve({ ok: true, status: 200, json: async () => ({ data: rows, pagination: { total: rows.length } }) } as unknown as Response));
    }));
    function Page() {
      const [refresh, setRefresh] = useState(0);
      return <CisBaselinesTab refreshKey={refresh} onMutate={() => setRefresh((n) => n + 1)} />;
    }
    render(<Page />);
    await waitFor(() => expect(answers).toHaveLength(1));
    await act(async () => answers[0]!([baseline]));
    fireEvent.click(screen.getByRole('button', { name: /^Edit: / }));
    fireEvent.click(screen.getByTestId('form-save'));
    await waitFor(() => expect(answers).toHaveLength(2));

    expect(screen.getByRole('button', { name: /^Edit: / })).toBeDisabled();
    expect(screen.getByRole('button', { name: /trigger scan/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^Edit: / }));
    expect(screen.queryByTestId('form-save')).toBeNull();

    await act(async () => answers[1]!([{ ...baseline, name: 'Renamed' }]));
    fireEvent.click(screen.getByRole('button', { name: /^Edit: / }));
    expect(screen.getByTestId('form-save')).toHaveTextContent('Renamed');
  });

  it('drops the error of a scan when the organization changes', async () => {
    mockScanFlow({ ok: false, status: 400, body: { error: 'Baseline is inactive' } });
    const { rerender } = render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await screen.findByText('CIS Windows L1');
    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));
    await screen.findByText('Baseline is inactive');
    orgStoreState.currentOrgId = 'org-2';
    rerender(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await waitFor(() => expect(screen.queryByText('Baseline is inactive')).toBeNull());
  });

  it('disables New Baseline without an org-required hint while context loads', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = false;
    orgStoreState.organizationsLoaded = false;
    orgStoreState.organizations = [];

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const button = screen.getByRole('button', { name: /new baseline/i });
    expect(button).toBeDisabled();
    expect(button).not.toHaveAttribute('title');
  });
});

// Ownership axis (#2135): cis_baselines is now org XOR partner owned.
describe('CisBaselinesTab partner-wide ownership', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.allOrgs = false;
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }];
    orgStoreState.organizationsLoaded = true;
    ownerScopeState.isPartnerScope = false;
    ownerScopeState.defaultOwnerScope = 'organization';
    showToast.mockClear();
    fetchWithAuthMock.mockReset();
    mockList([]);
  });

  // Partner-wide rows carry no org, so nothing else on the row hints that
  // editing one changes every organization under the partner.
  it('badges a partner-wide baseline as All orgs', async () => {
    mockList([partnerWideBaseline]);

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('CIS Windows L2 (fleet)')).toBeInTheDocument());
    expect(screen.getByTestId('cis-baseline-partner-wide-badge')).toBeInTheDocument();
  });

  // Negative control: the badge must key on partnerId, not merely render for
  // every row.
  it('does not badge an org-owned baseline', async () => {
    mockList([baseline]);

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('CIS Windows L1')).toBeInTheDocument());
    expect(screen.queryByTestId('cis-baseline-partner-wide-badge')).not.toBeInTheDocument();
  });

  // Only one row of a mixed list is partner-wide, so a badge rendered off the
  // list rather than off the row would show up twice.
  it('badges only the partner-wide row in a mixed list', async () => {
    mockList([baseline, partnerWideBaseline]);

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('CIS Windows L1')).toBeInTheDocument());
    expect(screen.getAllByTestId('cis-baseline-partner-wide-badge')).toHaveLength(1);
  });

  // The single-org rule only binds users who cannot create partner-wide. A
  // partner-wide create needs no org, so fleet view is a valid place to start
  // one and the "select an organization" hint would be wrong advice.
  it('enables New Baseline in fleet view for a multi-org partner with the capability', async () => {
    ownerScopeState.isPartnerScope = true;
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = true;
    orgStoreState.organizations = TWO_ORGS;

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const button = screen.getByRole('button', { name: /new baseline/i });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('title');
  });

  // The capability must not leak the create into the unresolved window — there
  // is still no answer to "who owns this" before the org context settles.
  it('keeps New Baseline disabled for a capable partner while context loads', async () => {
    ownerScopeState.isPartnerScope = true;
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = false;
    orgStoreState.organizationsLoaded = false;
    orgStoreState.organizations = [];

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /new baseline/i })).toBeDisabled();
  });
});

// Scheduled baselines carry a stored approval; one without it (every schedule
// saved before approvals existed) is skipped by the scheduler until re-saved.
describe('CisBaselinesTab schedule re-approval', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.allOrgs = false;
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }];
    orgStoreState.organizationsLoaded = true;
    fetchWithAuthMock.mockReset();
  });

  it('marks only the schedule that needs re-approval', async () => {
    mockList([
      {
        ...baseline,
        scanSchedule: { enabled: true, intervalHours: 24 },
        scheduleApproval: { status: 'reapproval_required', approvedBy: null, approvedAt: null },
      },
      {
        ...baseline,
        id: 'baseline-3',
        name: 'CIS Windows L1 approved',
        scanSchedule: { enabled: true, intervalHours: 24 },
        scheduleApproval: { status: 'approved', approvedBy: 'user-1', approvedAt: '2026-12-10T00:00:00.000Z' },
      },
      {
        ...baseline,
        id: 'baseline-4',
        name: 'CIS Windows L1 legacy',
        scanSchedule: { enabled: true, intervalHours: 24 },
        scheduleApproval: { status: 'legacy_grandfathered', approvedBy: 'user-1', approvedAt: null },
      },
    ]);

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('CIS Windows L1 approved')).toBeInTheDocument());
    expect(screen.getAllByTestId('cis-baseline-schedule-reapproval')).toHaveLength(1);
    expect(screen.getByText('Needs re-approval')).toBeInTheDocument();
  });

  it('names the approver who lost execute access', async () => {
    mockList([
      {
        ...baseline,
        scanSchedule: { enabled: true, intervalHours: 24 },
        scheduleApproval: {
          status: 'reapproval_required',
          reason: 'approver_invalid',
          approvedBy: 'user-9',
          approverName: 'Departed Tech',
          approvedAt: null,
        },
      },
    ]);

    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

    const badge = await screen.findByTestId('cis-baseline-schedule-reapproval');
    expect(badge.getAttribute('title')).toContain('Departed Tech');
  });
});

// #9606: Trigger Scan on a partner-wide baseline used to fan out to every
// organization even with one selected.
describe('CisBaselinesTab scan scope (#9606)', () => {
  const scanBodies = () =>
    fetchWithAuthMock.mock.calls
      .filter(([url]) => String(url).startsWith('/cis/scan'))
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));

  function mockPartnerWideScanFlow() {
    fetchWithAuthMock.mockImplementation((url: string) =>
      Promise.resolve(
        url.startsWith('/cis/scan')
          ? ({ ok: true, status: 202, json: async () => ({ message: 'CIS scan queued' }) } as unknown as Response)
          : ({ ok: true, status: 200, json: async () => ({ data: [partnerWideBaseline], pagination: { total: 1 } }) } as unknown as Response)
      )
    );
  }

  beforeEach(() => {
    ownerScopeState.isPartnerScope = true;
    ownerScopeState.defaultOwnerScope = 'partner';
    showToast.mockClear();
    fetchWithAuthMock.mockReset();
    mockPartnerWideScanFlow();
  });

  it('sends the selected org so the server narrows the scan to it', async () => {
    orgStoreState.currentOrgId = 'org-2';
    orgStoreState.organizations = TWO_ORGS;
    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await screen.findByText('CIS Windows L2 (fleet)');

    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));

    await waitFor(() => expect(scanBodies()).toHaveLength(1));
    expect(scanBodies()[0]).toEqual({ baselineId: 'baseline-2', orgId: 'org-2' });
    expect(screen.queryByTestId('cis-scan-all-orgs-confirm')).not.toBeInTheDocument();
  });

  it('with no org selected, asks first and says it scans all N organizations', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.organizations = TWO_ORGS;
    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await screen.findByText('CIS Windows L2 (fleet)');

    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));

    expect(await screen.findByText(/scans all 2 organizations/i)).toBeInTheDocument();
    expect(scanBodies()).toHaveLength(0); // nothing sent until confirmed

    fireEvent.click(screen.getByTestId('cis-scan-all-orgs-confirm'));
    await waitFor(() => expect(scanBodies()).toHaveLength(1));
    expect(scanBodies()[0]).toEqual({ baselineId: 'baseline-2' });
  });

  it('does not confirm for an org-owned baseline in fleet view', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.organizations = TWO_ORGS;
    mockScanFlow();
    render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);
    await screen.findByText('CIS Windows L1');

    fireEvent.click(screen.getByRole('button', { name: /trigger scan/i }));

    await waitFor(() => expect(scanBodies()).toHaveLength(1));
    expect(scanBodies()[0]).toEqual({ baselineId: 'baseline-1' });
  });
});

describe('what a row of the baselines offers', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/cis-hardening');
    fetchWithAuthMock.mockReset();
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.allOrgs = false;
    orgStoreState.organizations = TWO_ORGS;
    ownerScopeState.isPartnerScope = false;
    user.permissions = ALL;
    delete user.canManagePartnerWide;
  });
  const draw = () => render(<CisBaselinesTab refreshKey={0} onMutate={vi.fn()} />);

  it('says why an inactive baseline cannot be scanned', async () => {
    mockList([{ ...baseline, isActive: false }]);
    draw();
    const scan = await screen.findByTestId('cis-baseline-scan-baseline-1');
    expect(scan).toBeDisabled();
    expect(scan).toHaveAccessibleName(/This baseline is inactive, so it cannot be scanned/);
    expect(scan.parentElement).toHaveAttribute('title', expect.stringContaining('This baseline is inactive'));
  });

  it('gives an active baseline a scan without that reason', async () => {
    mockList([baseline]);
    draw();
    const scan = await screen.findByTestId('cis-baseline-scan-baseline-1');
    expect(scan).toBeEnabled();
    expect(scan).toHaveAccessibleName('Trigger Scan: CIS Windows L1');
  });

  it('offers no scan, edit or new baseline that the server would refuse', async () => {
    user.permissions = [{ resource: 'devices', action: 'read' }];
    mockList([baseline]);
    draw();
    await screen.findByText('CIS Windows L1');
    expect(screen.queryByTestId('cis-baseline-scan-baseline-1')).toBeNull();
    expect(screen.queryByTestId('cis-baseline-edit-baseline-1')).toBeNull();
    expect(screen.queryByRole('button', { name: /New Baseline/ })).toBeNull();
  });

  it.each([
    ['devices:write scans', 'write', 'cis-baseline-scan-baseline-1', 'cis-baseline-edit-baseline-1'],
    ['devices:execute edits', 'execute', 'cis-baseline-edit-baseline-1', 'cis-baseline-scan-baseline-1'],
  ])('asks for the permission of each route: %s', async (_name, action, offered, hidden) => {
    user.permissions = [{ resource: 'devices', action }];
    mockList([baseline]);
    draw();
    expect(await screen.findByTestId(offered)).toBeEnabled();
    expect(screen.queryByTestId(hidden)).toBeNull();
  });

  it('says who can edit a baseline of all organizations', async () => {
    mockList([partnerWideBaseline]);
    draw();
    const edit = await screen.findByTestId('cis-baseline-edit-baseline-2');
    expect(edit).toBeDisabled();
    expect(edit).toHaveAccessibleName(/Only a user who manages all organizations can edit this baseline/);
  });

  it('lets a user who manages all organizations edit it', async () => {
    ownerScopeState.isPartnerScope = true;
    mockList([partnerWideBaseline]);
    draw();
    expect(await screen.findByTestId('cis-baseline-edit-baseline-2')).toBeEnabled();
  });

  it('refuses it when the server says that the user may not, whatever the scope', async () => {
    ownerScopeState.isPartnerScope = true;
    user.canManagePartnerWide = false;
    mockList([partnerWideBaseline]);
    draw();
    expect(await screen.findByTestId('cis-baseline-edit-baseline-2')).toBeDisabled();
  });

  it('names the organization of a baseline while all are in view, and only then', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.allOrgs = true;
    mockList([{ ...baseline, orgId: 'org-2' }]);
    const { unmount } = draw();
    expect(await screen.findByRole('link', { name: 'Globex' })).toBeInTheDocument();
    unmount();
    orgStoreState.currentOrgId = 'org-2';
    orgStoreState.allOrgs = false;
    draw();
    await screen.findByText('CIS Windows L1');
    expect(screen.queryByText('Globex')).toBeNull();
  });

  it('lists only the active baselines, as the card that links here counts them', async () => {
    window.history.replaceState(null, '', '#baselines&active=true');
    mockList([baseline]);
    draw();
    await screen.findByText('CIS Windows L1');
    expect(new URL(listUrl(), 'http://x').searchParams.get('active')).toBe('true');
    expect(screen.getByTestId('cis-baselines-filter-active')).toHaveValue('true');
    fireEvent.change(screen.getByTestId('cis-baselines-filter-active'), { target: { value: 'all' } });
    await waitFor(() => expect(window.location.hash).toBe('#baselines'));
  });

  it('opens a baseline from its name and keeps the search under it', async () => {
    window.history.replaceState(null, '', '#baselines&q=l1');
    mockList([baseline]);
    draw();
    const link = await screen.findByRole('link', { name: 'CIS Windows L1' });
    expect(link).toHaveAttribute('href', '#baselines&baseline=baseline-1');
    fireEvent.click(link);
    expect(await screen.findByTestId('drawer-of')).toHaveTextContent('baseline-1 / none');
    expect(window.location.hash).toBe('#baselines&q=l1&baseline=baseline-1');
    fireEvent.click(screen.getByTestId('drawer-of'));
    await waitFor(() => expect(screen.queryByTestId('drawer-of')).toBeNull());
    expect(window.location.hash).toBe('#baselines&q=l1');
  });
});
