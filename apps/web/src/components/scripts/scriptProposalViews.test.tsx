/** The page of a script proposal and its approval card: a person reads the same facts in the same words on both. */
import { i18n, loadLocale } from '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScriptProposalDetailDto } from '@breeze/shared';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth }));
vi.mock('@monaco-editor/react', () => ({ default: ({ value }: { value: string }) => <pre>{value}</pre> }));

import ScriptProposalApprovalCard from '../ai/ScriptProposalApprovalCard';
import ScriptProposalDetail from './ScriptProposalDetail';

type Dto = ScriptProposalDetailDto;
const proposal = (over: Partial<Dto['proposal']> = {}, rest: Partial<Dto> = {}): Dto => ({
  proposal: {
    id: 'p1', status: 'reviewed', language: 'powershell', content: 'Restart-Service spooler', contentDigest: 'd', goal: 'Restart the print spooler',
    expectedEffect: 'Printing works again', rollbackNote: 'Start it again', verification: { kind: 'process_absent', name: 'spoolsv' }, runAs: 'user',
    timeoutSeconds: 1200, targetDeviceIds: ['d1'], basicHits: [], strictHits: [], touchClasses: ['services'], riskTier: 'high', revision: 1,
    acknowledgedPatterns: [], intentId: null, createdAt: '2026-09-01T00:00:00.000Z', expiresAt: new Date(Date.now() + 89.5 * 60_000).toISOString(),
    promotedScriptId: null, ...over,
  },
  review: {
    id: 'r1', summary: 'One service on one device.', riskTier: 'high', goalMatch: 'yes', reversible: true, verificationAdequate: true, recommendedAction: 'approve',
    findings: [{ severity: 'blocking', text: 'No check that it exists', lineRef: 2 }], blastRadius: ['All print queues'], model: null, createdAt: '2026-09-01T00:00:00.000Z',
  },
  devices: [{ id: 'd1', hostname: 'PRINT-01', osType: 'windows', status: 'offline' }],
  executions: [],
  verification: { outcome: 'pending', verifiedAt: null, attempts: 0, detail: null },
  reviewFailure: null,
  viewer: { canDecide: true, canAcknowledge: true, canPromote: false, canOverrideRun: false, canOverrideSave: false },
  ...rest,
});

const VIEWS = [
  ['page', <ScriptProposalDetail key="page" proposalId="p1" />],
  ['card', <ScriptProposalApprovalCard key="card" proposalId="p1" />],
] as const;

describe.each(VIEWS)('the %s of a script proposal', (view, element) => {
  const show = async (dto: Dto) => {
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify(dto)));
    render(element);
    await screen.findByText('Restart the print spooler');
  };
  beforeEach(() => fetchWithAuth.mockReset());

  it('reads the proposal once and nothing else', async () => {
    await show(proposal());
    expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual(['/ai/script-proposals/p1']);
  });

  it('says how the script runs, how it will be checked, what it touches and how risky it is', async () => {
    await show(proposal());
    expect(screen.getByTestId('script-proposal-verification')).toHaveTextContent('The process “spoolsv” is not running');
    expect(screen.getByTestId('script-proposal-rollback')).toHaveTextContent('Start it again');
    expect(screen.getByTestId('script-proposal-run-as')).toHaveTextContent('Logged-in user');
    expect(screen.getByTestId('script-proposal-timeout')).toHaveTextContent('1,200');
    expect(screen.getByTestId('script-proposal-touch-services')).toHaveTextContent('Services');
    expect(screen.getByTestId('script-proposal-blast-radius')).toHaveTextContent('All print queues');
    expect(screen.getByTestId('script-proposal-risk-high')).toHaveTextContent('High risk');
    expect(screen.getByTestId('script-proposal-finding-0')).toHaveTextContent('Blocking No check that it exists (line 2)');
    expect(screen.getByText('PowerShell')).toBeInTheDocument();
  });

  it('names each target device with its state, as a link, and says that there may be others', async () => {
    await show(proposal());
    const devices = screen.getByTestId('script-proposal-devices');
    expect(within(devices).getByRole('link', { name: /^PRINT-01/ })).toHaveAttribute('href', '/devices/d1');
    expect(devices).toHaveTextContent('Windows · Offline');
    expect(devices).toHaveTextContent('There may be others.');
  });

  it('says that the script has not run, and until when it can be decided', async () => {
    await show(proposal());
    expect(screen.getByTestId('script-proposal-verification-state')).toHaveTextContent('Reviewed — not run yet');
    expect(screen.getByTestId('script-proposal-expiry')).toHaveTextContent(/^Expires in 1h 29m · \S/);
  });

  it('says what a person needs to hold to acknowledge a dangerous pattern', async () => {
    await show(proposal({ strictHits: ['PowerShell HKLM write'] }, { viewer: { canDecide: true, canAcknowledge: false, canPromote: false, canOverrideRun: false, canOverrideSave: false } }));
    expect(screen.getByText('PowerShell HKLM write')).toBeInTheDocument();
    expect(screen.getByTestId('script-proposal-ack-requirement')).toBeInTheDocument();
  });

  it('says why the scan rejected a script, and that no review is recorded, without a risk of its own', async () => {
    await show(proposal({ status: 'scan_rejected', basicHits: ['Formats a disk'], riskTier: null }, { review: null }));
    expect(screen.getByTestId('script-proposal-scan-hits')).toHaveTextContent('Formats a disk');
    expect(screen.getByText('No AI review of this script is recorded.')).toBeInTheDocument();
    expect(screen.queryByTestId(/^script-proposal-risk-/)).toBeNull();
    expect(screen.getByText('Rejected by the security scan')).toBeInTheDocument();
    expect(screen.queryByTestId('script-proposal-expiry')).toBeNull();
  });

  it('says that the review failed, also when the answer holds no more than the status', async () => {
    await show(proposal({ status: 'review_failed', riskTier: null }, { review: null }));
    expect(screen.getAllByText('AI review failed').length).toBeGreaterThan(0);
    expect(screen.getByText('No reason was recorded.')).toBeInTheDocument();
    expect(screen.queryByText('No AI review of this script is recorded.')).toBeNull();
  });

  it('after the run says why it could not be verified, and leads to a script that was saved', async () => {
    await show(proposal({ status: 'verification_failed', promotedScriptId: 's9' }, { verification: { outcome: 'verification_failed', verifiedAt: null, attempts: 1, detail: 'The service is still stopped' } }));
    expect(screen.getByTestId('script-proposal-verification-state')).toHaveTextContent('Verification failed');
    expect(screen.getByText('The service is still stopped')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^Open the script/ })).toHaveAttribute('href', '/scripts/s9');
  });

  it('a script saved without a run claims no check that is on its way', async () => {
    await show(proposal({ status: 'promoted', promotedScriptId: 's9', riskTier: null }, { review: null, reviewFailure: { reason: 'No answer', humanApproved: true } }));
    expect(screen.queryByTestId('script-proposal-verification-state')).toBeNull();
    expect(screen.getByText('Saved to library')).toBeInTheDocument();
  });

  it('a proposal whose review failed and that was replaced since says so', async () => {
    await show(proposal({ status: 'superseded', riskTier: null }, { review: null, reviewFailure: { reason: 'No answer', humanApproved: false } }));
    expect(screen.getByText('Superseded')).toBeInTheDocument();
    expect(screen.getAllByText('AI review failed').length).toBeGreaterThan(0);
    expect(screen.getByTestId('script-proposal-verification-state')).toHaveTextContent('Not run');
  });

  it('shows a risk, a recommendation and a severity that it does not know as they were sent, as a warning', async () => {
    const base = proposal();
    const review = {
      ...base.review!, riskTier: 'extreme', recommendedAction: 'escalate',
      findings: [{ severity: 'catastrophic', text: 'Wipes the disk', lineRef: 2 }, { severity: undefined, text: 'Came without a severity' }],
    } as unknown as Dto['review'];
    await show(proposal({ riskTier: 'extreme' as never }, { review }));
    const warns = /bg-amber|text-amber/;
    expect(screen.getByTestId('script-proposal-risk-extreme')).toHaveTextContent(/^Risk tier: extreme$/);
    expect(screen.getByTestId('script-proposal-risk-extreme').className).toMatch(warns);
    expect(screen.getByTestId('script-proposal-review-verdict')).toHaveTextContent('Reviewer recommends: escalate');
    expect(screen.getByTestId('script-proposal-review-verdict').className).toMatch(warns);
    const finding = screen.getByTestId('script-proposal-finding-0');
    expect(finding).toHaveTextContent('catastrophic Wipes the disk (line 2)');
    expect(within(finding).getByText('catastrophic').className).toMatch(warns);
    expect(screen.getByTestId('script-proposal-finding-1')).toHaveTextContent('Warning Came without a severity');
    expect(screen.queryByText('Info')).toBeNull();
  });

  if (view === 'card') {
    it('opens its links beside the card: a note typed there is not lost', async () => {
      await show(proposal({ status: 'promoted', promotedScriptId: 's9' }));
      for (const link of screen.getAllByRole('link')) expect(link).toHaveAttribute('target', '_blank');
    });
  }
});

describe.each(VIEWS)('the %s of a script proposal in another language', (_view, element) => {
  beforeEach(() => fetchWithAuth.mockReset());
  afterEach(async () => { await i18n.changeLanguage('en'); });
  const show = async (over: Partial<Dto['proposal']>) => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify(proposal(over))));
    render(element);
    await screen.findByText('Restart the print spooler');
  };

  it('names the dangerous patterns in that language, and one it does not know as the server sent it', async () => {
    await show({ strictHits: ['scheduled task creation', 'a pattern of tomorrow'] });
    expect(screen.getByText('Erstellen einer geplanten Aufgabe')).toBeInTheDocument();
    expect(screen.getByText('a pattern of tomorrow')).toBeInTheDocument();
    expect(screen.queryByText('scheduled task creation')).not.toBeInTheDocument();
  });

  it('says in that language why the security scan rejected the script', async () => {
    await show({ status: 'scan_rejected', basicHits: ['fork bomb pattern'] });
    expect(screen.getByTestId('script-proposal-scan-hits')).toHaveTextContent('Muster einer Fork-Bombe');
  });
});
