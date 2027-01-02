import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

// The real hook: what matters is what stands on the card between two reads.
const fetchScriptProposal = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/scriptProposals', () => ({
  fetchScriptProposal,
  ScriptProposalLoadError: class extends Error {},
  requestScriptProposalChanges: vi.fn(),
  overrideRunScriptProposal: vi.fn(),
  overrideSaveScriptProposal: vi.fn(),
  promoteScriptProposal: vi.fn(),
}));
vi.mock('@monaco-editor/react', () => ({ default: () => null }));

import ScriptProposalApprovalCard from './ScriptProposalApprovalCard';

const dto = (id: string) => ({
  proposal: {
    id, status: 'reviewed', language: 'powershell', content: 'Get-Date', goal: `Goal of ${id}`, expectedEffect: 'None',
    rollbackNote: null, verification: { kind: 'none' }, basicHits: [], strictHits: ['pattern'], runAs: 'system', timeoutSeconds: 60, touchClasses: [], riskTier: 'low',
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  },
  review: null, devices: [], executions: [], verification: { outcome: 'pending' },
  viewer: { canDecide: true, canAcknowledge: true, canPromote: false },
});

it('another proposal in the same card: nothing of the first one stands beside it or is carried over', async () => {
  const answers: Record<string, (value: unknown) => void> = {};
  const shownAtRead: Record<string, { goal: boolean; link: boolean; alert: boolean }> = {};
  fetchScriptProposal.mockImplementation((id: string) => {
    // Runs after the card was drawn for `id`, before its read answered.
    shownAtRead[id] = {
      goal: screen.queryByTestId('script-proposal-goal') !== null,
      link: screen.queryByTestId('script-proposal-open-page') !== null,
      alert: screen.queryByRole('alert') !== null,
    };
    return new Promise((resolve) => { answers[id] = resolve; });
  });
  const props = { onApprove: vi.fn(), onReject: vi.fn() };
  const { rerender } = render(<ScriptProposalApprovalCard proposalId="p1" {...props} />);
  await act(async () => answers.p1!(dto('p1')));
  expect(screen.getByTestId('script-proposal-open-page')).toHaveAttribute('href', '/ai-script-proposals/p1');
  fireEvent.click(screen.getByTestId('script-proposal-ack-0'));
  expect(screen.getByTestId('script-proposal-ack-0')).toBeChecked();

  rerender(<ScriptProposalApprovalCard proposalId="p2" {...props} />);
  expect(shownAtRead.p2).toEqual({ goal: false, link: false, alert: false });

  await act(async () => answers.p2!(dto('p2')));
  expect(screen.getByTestId('script-proposal-goal')).toHaveTextContent('Goal of p2');
  expect(screen.getByTestId('script-proposal-open-page')).toHaveAttribute('href', '/ai-script-proposals/p2');
  expect(screen.getByTestId('script-proposal-ack-0')).not.toBeChecked();
});
