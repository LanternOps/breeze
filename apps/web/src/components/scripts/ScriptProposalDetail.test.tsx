import { render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign((select: (state: unknown) => unknown) => select({ user: { id: 'u1' }, tokens: null }), { getState: () => ({ user: { id: 'u1' } }) }),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => false }) }));
import type { ScriptProposalDetailDto } from '@breeze/shared';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import ScriptProposalDetail from './ScriptProposalDetail';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const jsonResponse = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

type Dto = ScriptProposalDetailDto;
/** The whole answer of `GET /ai/script-proposals/:id`, as the page gets it. */
const detail = ({ proposal, review, ...over }: { proposal?: Partial<Dto['proposal']>; review?: Partial<NonNullable<Dto['review']>> | null }
  & Partial<Omit<Dto, 'proposal' | 'review'>> = {}): Dto => ({
  proposal: {
    id: 'proposal-1', status: 'reviewed', language: 'bash', content: 'systemctl restart cups', contentDigest: 'd', goal: 'Restart the print spooler',
    expectedEffect: 'Printing works again', rollbackNote: null, verification: null, runAs: 'system', timeoutSeconds: 120,
    targetDeviceIds: ['d1'], basicHits: [], strictHits: [], touchClasses: [], riskTier: 'low', revision: 1, acknowledgedPatterns: [],
    intentId: null, createdAt: '2026-09-01T00:00:00.000Z', expiresAt: '2026-09-02T00:00:00.000Z', promotedScriptId: null, ...proposal,
  },
  review: review === null ? null : {
    id: 'r1', summary: 'Safe.', riskTier: 'low', goalMatch: 'yes', reversible: true, verificationAdequate: true, recommendedAction: 'approve',
    findings: [], blastRadius: [], model: null, createdAt: '2026-09-01T00:00:00.000Z', ...review,
  },
  devices: [{ id: 'd1', hostname: 'PRINT-01', osType: 'linux', status: 'online' }],
  executions: [],
  verification: { outcome: 'pending', verifiedAt: null, attempts: 0, detail: null },
  reviewFailure: null,
  viewer: { canDecide: true, canAcknowledge: true, canPromote: false, canOverrideRun: false, canOverrideSave: false },
  ...over,
});

beforeEach(() => { vi.clearAllMocks(); window.sessionStorage.clear(); });

describe('ScriptProposalDetail', () => {
  it('renders the goal, risk tier, and review summary for a reviewed proposal', async () => {
    // Real ScriptProposalDetailDto shape (packages/shared/src/types/scriptProposals.ts):
    // { proposal: {...}, review: {...} | null, devices, executions, verification, viewer }.
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse(detail({ proposal: { status: 'executed' }, review: { summary: 'Restarts spooler.service via systemctl.' } })),
    );

    render(<ScriptProposalDetail proposalId="proposal-1" />);

    await waitFor(() => expect(screen.getByText('Restart the print spooler')).toBeTruthy());
    expect(screen.getByText('Restarts spooler.service via systemctl.')).toBeTruthy();
    expect(fetchWithAuthMock.mock.calls).toEqual([['/ai/script-proposals/proposal-1']]);
  });

  it('links the script that was saved from the proposal, and shows no link before that', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse(detail({ proposal: { status: 'promoted', promotedScriptId: 's-9' } })));
    const { unmount } = render(<ScriptProposalDetail proposalId="proposal-1" />);
    expect(await screen.findByRole('link', { name: 'Open the script' })).toHaveAttribute('href', '/scripts/s-9');
    expect(screen.getByText('Saved to the library')).toBeInTheDocument();
    unmount();

    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse(detail({ proposal: { status: 'verified' } })));
    render(<ScriptProposalDetail proposalId="proposal-1" />);
    await screen.findByText('Restart the print spooler');
    expect(screen.queryByText('Saved to the library')).toBeNull();
  });

  it('renders "evidence erased" when the proposal 404s with error: not_found (source org merged/erased)', async () => {
    // The real route (routes/ai/scriptProposals.ts) returns exactly this
    // body for a genuinely gone row.
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: 'not_found' }, 404));

    render(<ScriptProposalDetail proposalId="proposal-2" />);

    await waitFor(() => expect(screen.getByTestId('script-proposal-evidence-erased')).toBeTruthy());
    expect(screen.getByTestId('script-proposal-not-found')).toHaveTextContent('review evidence has been erased');
    expect(screen.getByRole('link', { name: 'Back to Scripts' })).toHaveAttribute('href', '/scripts');
  });

  it('proposals switched off are a load error, without the code of the server', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: 'feature_disabled' }, 404));
    render(<ScriptProposalDetail proposalId="proposal-4" />);
    expect(await screen.findByTestId('script-proposal-error')).not.toHaveTextContent('feature_disabled');
    expect(screen.queryByTestId('script-proposal-not-found')).toBeNull();
    // The same request would fail again, so the way on is the list.
    expect(screen.queryByTestId('script-proposal-error-action')).toBeNull();
    expect(screen.getByTestId('script-proposal-error-home')).toHaveAttribute('href', '/scripts');
  });

  it('a refusal says that access is missing, with a way back and Retry, and is no load error', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: 'forbidden' }, 403)).mockResolvedValueOnce(jsonResponse(detail()));

    render(<ScriptProposalDetail proposalId="proposal-3" />);

    expect(await screen.findByTestId('script-proposal-forbidden')).toHaveTextContent(/access/i);
    expect(screen.queryByText(/couldn't load/i)).toBeNull();
    expect(screen.queryByTestId('script-proposal-evidence-erased')).toBeNull();
    expect(screen.getByTestId('script-proposal-forbidden-action')).toHaveAttribute('href', '/scripts');
    screen.getByTestId('script-proposal-forbidden-retry').click();
    expect(await screen.findByText('Restart the print spooler')).toBeTruthy();
  });

  it.each([
    ['a server fault', async () => jsonResponse({}, 500)],
    ['a network error', async () => { throw new TypeError('Failed to fetch'); }],
    ['an answer without a proposal', async () => jsonResponse({})],
  ])('%s is a load error whose Retry reads the proposal again', async (_name, failure) => {
    fetchWithAuthMock.mockImplementationOnce(failure).mockResolvedValueOnce(jsonResponse(detail()));
    render(<ScriptProposalDetail proposalId="proposal-1" />);
    expect(await screen.findByTestId('script-proposal-error')).toHaveTextContent("Couldn't load this proposal.");
    screen.getByTestId('script-proposal-error-action').click();
    expect(await screen.findByText('Restart the print spooler')).toBeTruthy();
    expect(screen.queryByTestId('script-proposal-error')).toBeNull();
  });

  it('draws the shape of the proposal while it loads', async () => {
    fetchWithAuthMock.mockReturnValueOnce(new Promise(() => {}));
    render(<ScriptProposalDetail proposalId="proposal-1" />);
    expect(await screen.findByTestId('script-proposal-loading')).toHaveAttribute('aria-busy', 'true');
  });

  it('renders a load error, not "evidence erased", when the 404 is feature_disabled', async () => {
    // The same route 404s the whole surface when the wave flag is off — that
    // must never read as "this proposal's evidence was destroyed".
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: 'feature_disabled' }, 404));

    render(<ScriptProposalDetail proposalId="proposal-4" />);

    await waitFor(() => expect(screen.getByText(/couldn't load/i)).toBeTruthy());
    expect(screen.queryByTestId('script-proposal-evidence-erased')).toBeNull();
  });

  // #11287: raw status strings are not for humans, and the override actions
  // live on the approvals page.
  it('shows a human status label and links a review_failed proposal to Approvals', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse(detail({ proposal: { status: 'review_failed', goal: 'Clear temp files' }, review: { summary: 'The reviewer could not finish.' } })),
    );
    render(<ScriptProposalDetail proposalId="proposal-9" />);
    await waitFor(() => expect(screen.getByText('Clear temp files')).toBeTruthy());
    expect(screen.queryByText('review_failed')).toBeNull();
    expect(screen.getByText('AI review failed')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Review in Action approvals' });
    expect(link.getAttribute('href')).toBe('/approvals#proposal-proposal-9');
  });

  it('says the status beside the goal, in the header of the record', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse(detail({ proposal: { status: 'approved' } })));
    render(<ScriptProposalDetail proposalId="proposal-1" />);
    const header = await screen.findByTestId('script-proposal-header');
    expect(within(header).getByRole('heading', { level: 1 })).toHaveTextContent('Restart the print spooler');
    expect(within(header).getByTestId('script-proposal-status')).toHaveTextContent('Approved');
    expect(within(header).getByRole('link', { name: 'Review in Action approvals' })).toHaveAttribute('href', '/approvals#proposal-proposal-1');
  });

  it('a long goal stays readable as a whole', async () => {
    const goal = `Restart ${'x'.repeat(300)} now`;
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse(detail({ proposal: { goal } })));
    render(<ScriptProposalDetail proposalId="proposal-1" />);
    const title = await screen.findByTestId('script-proposal-title');
    expect(title).toHaveTextContent(goal);
    expect(title.className).toContain('break-words');
    expect(title.className).not.toContain('line-clamp');
  });

  it('offers no Approvals link once a proposal is past review (executed)', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(
      jsonResponse(detail({ proposal: { status: 'executed', goal: 'g' }, review: null })),
    );
    render(<ScriptProposalDetail proposalId="proposal-10" />);
    await waitFor(() => expect(screen.getByText('g')).toBeTruthy());
    expect(screen.getByText('Executed')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Review in Action approvals' })).toBeNull();
  });
});

describe('ScriptProposalDetail: what a person needs in order to decide', () => {
  const show = async (dto: Dto) => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse(dto));
    const view = render(<ScriptProposalDetail proposalId="proposal-1" />);
    await screen.findByRole('heading', { level: 1 });
    return view;
  };

  it('shows the whole script as text that cannot be edited', async () => {
    const content = 'set -e\nsystemctl restart cups\n  echo done';
    await show(detail({ proposal: { content } }));
    const script = screen.getByTestId('script-proposal-content');
    expect(script.tagName).toBe('PRE');
    expect(script.textContent).toBe(content);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows the expected effect, the rollback, how it runs and what the scan and the reviewer found', async () => {
    await show(detail({
      proposal: { rollbackNote: 'Start cups again', strictHits: ['Deletes files recursively'], touchClasses: ['services'] },
      review: { findings: [{ severity: 'blocking', text: 'No check that cups exists', lineRef: 2 }], blastRadius: ['All print queues'] },
    }));
    for (const text of ['Printing works again', 'Start cups again', 'System', '120', 'Deletes files recursively', 'Services', 'All print queues']) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.getByText(/No check that cups exists/).closest('li')).toHaveTextContent('Blocking');
  });

  it.each([
    [{ kind: 'exit_code', equals: 3 }, 'The script ends with exit code 3'],
    [{ kind: 'service_running', name: 'cups' }, 'The service “cups” is running'],
    [{ kind: 'process_absent', name: 'cups' }, 'The process “cups” is not running'],
    [{ kind: 'file_exists', path: '/tmp/done' }, 'The file “/tmp/done” exists'],
    [{ kind: 'output_matches', regex: '^ok$' }, 'The output matches “^ok$”'],
    [{ kind: 'something_new' }, 'something_new'],
    [null, 'None'],
  ])('says how the result will be checked: %j', async (verification, words) => {
    await show(detail({ proposal: { verification } }));
    expect(screen.getByTestId('script-proposal-verification')).toHaveTextContent(words);
  });

  it('writes the language and the line of a finding in words', async () => {
    await show(detail({ proposal: { language: 'powershell' }, review: { findings: [{ severity: 'info', text: 'Look here', lineRef: 12 }] } }));
    expect(screen.getByText('PowerShell')).toBeInTheDocument();
    expect(screen.getByText(/Look here/).closest('li')).toHaveTextContent('Look here (line 12)');
  });

  it('is headed by the goal, with a way back to the scripts', async () => {
    await show(detail());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Restart the print spooler');
    expect(screen.getByRole('link', { name: 'Scripts' })).toHaveAttribute('href', '/scripts');
  });

  it.each([['approve', 'Reviewer recommends approving'], ['changes', 'Reviewer recommends changes'], ['reject', 'Reviewer recommends rejecting']] as const)(
    'says what the reviewer recommends (%s)', async (recommendedAction, words) => {
      await show(detail({ review: { recommendedAction } }));
      expect(screen.getByText(words)).toBeInTheDocument();
      expect(screen.queryByTestId('script-proposal-review-state')).toBeNull();
    });

  it('a review that failed: says so and why, and shows neither its risk nor its summary', async () => {
    await show(detail({ proposal: { status: 'review_failed' }, reviewFailure: { reason: 'The model did not answer', humanApproved: false } }));
    const state = screen.getByTestId('script-proposal-review-state');
    expect(state).toHaveTextContent('AI review failed');
    expect(state).toHaveTextContent('The model did not answer');
    expect(screen.queryByText('Safe.')).toBeNull();
    expect(screen.queryByText('Low')).toBeNull();
  });

  it('a review that failed without a reason, and one that a person approved over', async () => {
    const { unmount } = await show(detail({ proposal: { status: 'review_failed' }, review: null }));
    expect(screen.getByTestId('script-proposal-review-state')).toHaveTextContent('No reason was recorded.');
    unmount();
    await show(detail({ proposal: { status: 'executed' }, review: null, reviewFailure: { reason: null, humanApproved: true } }));
    expect(screen.getByTestId('script-proposal-review-state')).toHaveTextContent('Approved without a passing AI review');
  });

  it.each(['proposed', 'scan_rejected', 'executed'] as const)('without a review it says so (%s)', async (status) => {
    await show(detail({ proposal: { status, riskTier: null }, review: null }));
    expect(screen.getByTestId('script-proposal-review-state')).toHaveTextContent('No AI review of this script is recorded.');
  });

  it('says why the security scan rejected the script', async () => {
    await show(detail({ proposal: { status: 'scan_rejected', basicHits: ['Formats a disk'] }, review: null }));
    expect(screen.getByTestId('script-proposal-scan-hits')).toHaveTextContent('Why the security scan rejected the script');
    expect(screen.getByTestId('script-proposal-scan-hits')).toHaveTextContent('Formats a disk');
  });

  it.each([['reviewed', 90, 'Expires in 1h 29m'], ['reviewed', -5, 'Expired'], ['executed', 90, null]] as const)(
    'says when it expires while it can be decided (%s, %i minutes)', async (status, minutes, words) => {
      await show(detail({ proposal: { status, expiresAt: new Date(Date.now() + minutes * 60_000 - 1000).toISOString() } }));
      if (words) expect(screen.getByTestId('script-proposal-expiry')).toHaveTextContent(words);
      else expect(screen.queryByTestId('script-proposal-expiry')).toBeNull();
    });

  it('names the target devices with a link, and says that there may be others', async () => {
    await show(detail());
    expect(screen.getByRole('link', { name: 'PRINT-01' })).toHaveAttribute('href', '/devices/d1');
    expect(screen.getByTestId('script-proposal-devices')).toHaveTextContent('Only target devices that you can see are listed, here and under Runs. There may be others.');
  });

  it('says so when there is no device and no run to show', async () => {
    await show(detail({ proposal: { targetDeviceIds: [] }, devices: [] }));
    expect(screen.getByTestId('script-proposal-devices')).toHaveTextContent('No target device that you can see.');
    expect(screen.getByTestId('script-proposal-runs')).toHaveTextContent('This script has not run on a device you can see.');
  });

  it('shows each run with its device, status and exit code, and links to it', async () => {
    await show(detail({
      proposal: { status: 'executed' },
      executions: [
        { id: 'e1', deviceId: 'd1', deviceHostname: 'PRINT-01', status: 'failed', exitCode: 3, startedAt: '2026-09-01T10:00:00.000Z', completedAt: '2026-09-01T10:01:00.000Z' },
        { id: 'e2', deviceId: 'd9', deviceHostname: null, status: 'something_new', exitCode: null, startedAt: null, completedAt: null },
      ],
      verification: { outcome: 'verification_failed', verifiedAt: null, attempts: 1, detail: 'The service is still stopped' },
    }));
    const [, first, second] = within(screen.getByTestId('script-proposal-runs')).getAllByRole('row');
    expect(within(first!).getByRole('link', { name: 'PRINT-01' })).toHaveAttribute('href', '/devices/d1#scripts/e1');
    expect(first).toHaveTextContent('Failed');
    expect(first).toHaveTextContent('3');
    // A device or a status the page has no name for is still a row.
    expect(within(second!).getByRole('link', { name: 'Device without a name' })).toBeInTheDocument();
    expect(second).toHaveTextContent('something_new');
    expect(screen.getByText('Verification failed')).toBeInTheDocument();
    expect(screen.getByText('The service is still stopped')).toBeInTheDocument();
  });

  it('shows markup in the text of a model or a device as text', async () => {
    const evil = (name: string) => `<img src=x onerror="alert('${name}')"><b>${name}</b>`;
    const { container } = await show(detail({
      proposal: { goal: evil('goal'), content: evil('content'), expectedEffect: evil('effect'), rollbackNote: evil('rollback'), strictHits: [evil('hit')], touchClasses: [evil('touch')] },
      review: { summary: evil('summary'), findings: [{ severity: 'info', text: evil('finding') }], blastRadius: [evil('radius')] },
      devices: [{ id: 'd1', hostname: evil('host'), osType: evil('os'), status: 'online' }],
      executions: [{ id: 'e1', deviceId: 'd1', deviceHostname: evil('run'), status: evil('status'), exitCode: 0, startedAt: null, completedAt: null }],
      verification: { outcome: 'verified', verifiedAt: null, attempts: 1, detail: evil('detail') },
    }));
    expect(container.querySelector('img, b')).toBeNull();
    for (const name of ['goal', 'content', 'effect', 'rollback', 'hit', 'touch', 'summary', 'finding', 'radius', 'host', 'os', 'run', 'status', 'detail']) {
      expect(container).toHaveTextContent(`<b>${name}</b>`);
    }
  });
});

describe('the way back to the list of scripts', () => {
  beforeEach(() => window.sessionStorage.setItem('breeze.list.scripts', JSON.stringify({
    userId: 'u1', orgId: useOrgStore.getState().currentOrgId, hash: 'q=clean&sort=name.desc&page=3',
  })));

  it('"Scripts" leads to it with its filter, order and page', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse(detail()));
    render(<ScriptProposalDetail proposalId="proposal-1" />);
    await screen.findByText('Restart the print spooler');
    expect(screen.getByRole('link', { name: 'Scripts' })).toHaveAttribute('href', '/scripts#q=clean&sort=name.desc&page=3');
  });

  it('so does the link of a proposal that is gone', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(jsonResponse({ error: 'not_found' }, 404));
    render(<ScriptProposalDetail proposalId="proposal-1" />);
    expect(await screen.findByRole('link', { name: 'Back to Scripts' })).toHaveAttribute('href', '/scripts#q=clean&sort=name.desc&page=3');
  });
});
