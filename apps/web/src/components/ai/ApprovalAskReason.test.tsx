import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_APPROVAL_ASK_REASON_CODES, type AiApprovalAskReason } from '@breeze/shared';

const useScriptProposal = vi.fn();
vi.mock('@/hooks/useScriptProposal', () => ({ useScriptProposal: (...a: unknown[]) => useScriptProposal(...a) }));
const scriptStore = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('@/stores/scriptAiStore', () => ({ useScriptAiStore: () => scriptStore.state }));

import AiApprovalDialog from './AiApprovalDialog';
import ScriptAiMessages from '../scripts/ScriptAiMessages';

// #11990 W01: one short line that says why a person is asked. The API sends a
// code (services/approvalAskReason.ts); the words are the card's.

const reason = (code: string, count?: number) => ({ code, ...(count ? { count } : {}) }) as AiApprovalAskReason;
const dialog = (over: Record<string, unknown> = {}) => (
  <AiApprovalDialog
    toolName="manage_configuration_policy"
    description="Update the policy Servers"
    input={{ action: 'update' }}
    onApprove={vi.fn()}
    onReject={vi.fn()}
    {...over}
  />
);

beforeEach(() => {
  vi.clearAllMocks();
  useScriptProposal.mockReturnValue({ data: null, loading: true, error: null, reload: vi.fn() });
});

describe('AiApprovalDialog: why it asks', () => {
  it('says it on a Tier-2 card, right under the description', () => {
    render(dialog({ askReason: reason('changes_policy') }));
    const line = screen.getByTestId('ai-approval-ask-reason');
    expect(line).toHaveTextContent(/^Asking because this changes a policy$/);
    expect(line.previousElementSibling).toHaveTextContent('Update the policy Servers');
  });

  it.each([
    ['the requester decides', { selfApprovalRequestId: 'ap-1', approvalScope: 'supervised' }],
    ['somebody else decides', { approvalScope: 'four_eyes' }],
  ])('says it on a Tier-3 card: %s', (_name, over) => {
    render(dialog({ intentBacked: true, askReason: reason('many_devices', 12), ...over }));
    expect(screen.getByTestId('ai-approval-ask-reason')).toHaveTextContent('Asking because it reaches 12 devices');
  });

  it('says it once on a script proposal, outside the proposal card', () => {
    render(dialog({ toolName: 'run_script', input: { proposalId: 'p1' }, intentBacked: true, askReason: reason('runs_as_admin') }));
    expect(screen.getAllByText('Asking because it runs on the device as an administrator')).toHaveLength(1);
  });

  it('shows nothing when no reason was sent, or one this build does not know', () => {
    const { rerender } = render(dialog());
    expect(screen.queryByTestId('ai-approval-ask-reason')).toBeNull();
    rerender(dialog({ askReason: reason('from_a_newer_server') }));
    expect(screen.queryByTestId('ai-approval-ask-reason')).toBeNull();
    expect(screen.queryByText(/askReason|from_a_newer_server/)).toBeNull();
  });

  it.each(AI_APPROVAL_ASK_REASON_CODES.map((c) => [c] as const))('has its own words for %s', (code) => {
    render(dialog({ askReason: reason(code, 3) }));
    const text = screen.getByTestId('ai-approval-ask-reason').textContent!;
    expect(text).toMatch(/^Asking because /);
    expect(text).not.toMatch(/[_{}]/);
  });
});

describe('Script AI approval card: why it asks', () => {
  const show = (askReason?: AiApprovalAskReason) => {
    scriptStore.state = {
      messages: [{ id: 'm1', role: 'user', content: 'run it' }], isStreaming: false, isLoading: false, approveExecution: vi.fn(),
      pendingApproval: { executionId: 'e1', toolName: 'execute_script_on_device', input: {}, description: 'Run the script on PC-01', askReason },
    };
    render(<ScriptAiMessages />);
  };

  it('says it under the description', () => {
    show(reason('runs_as_admin'));
    expect(screen.getByTestId('script-ai-approval-ask-reason')).toHaveTextContent('Asking because it runs on the device as an administrator');
  });

  it('shows nothing when no reason was sent', () => {
    show();
    expect(screen.getByText('Run the script on PC-01')).toBeInTheDocument();
    expect(screen.queryByTestId('script-ai-approval-ask-reason')).toBeNull();
  });
});
