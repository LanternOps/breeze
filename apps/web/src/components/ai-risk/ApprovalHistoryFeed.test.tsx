import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuthMock, runActionMock } = vi.hoisted(() => ({
  fetchWithAuthMock: vi.fn(),
  runActionMock: vi.fn(),
}));

vi.mock('@/stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock, registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/runAction', () => ({
  runAction: runActionMock,
  handleActionError: vi.fn(),
  ActionError: class ActionError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
}));

import ApprovalHistoryFeed, { ApprovalHistoryHeader } from './ApprovalHistoryFeed';
import type { ToolExecution } from './AiRiskDashboard';

const INTENT_ID = '22222222-2222-4222-8222-222222222222';

function resetExecution(overrides: Partial<ToolExecution> = {}): ToolExecution {
  return {
    id: 'exec-1',
    sessionId: 'sess-1',
    toolName: 'm365_reset_password',
    status: 'completed',
    toolInput: { userPrincipalName: 'jane@customer.com' },
    approvedBy: 'admin-1',
    approvedAt: '2026-07-19T00:00:00Z',
    durationMs: 1200,
    errorMessage: null,
    createdAt: '2026-07-19T00:00:00Z',
    completedAt: '2026-07-19T00:01:00Z',
    intentId: INTENT_ID,
    tempPasswordState: 'available',
    ...overrides,
  };
}

async function expandRow() {
  fireEvent.click(screen.getByText(/reset password/i));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ApprovalHistoryFeed temp-password reveal', () => {
  it('shows a reveal button for an available secret and displays the password once revealed', async () => {
    runActionMock.mockResolvedValue('Tmp-Pass-1234!');
    render(<ApprovalHistoryFeed executions={[resetExecution()]} />);
    await expandRow();
    fireEvent.click(screen.getByRole('button', { name: /reveal/i }));
    await waitFor(() => expect(screen.getByText('Tmp-Pass-1234!')).toBeTruthy());
    expect(runActionMock).toHaveBeenCalledTimes(1);
    // shown-once warning is visible alongside the password
    expect(screen.getByText(/will not be shown again/i)).toBeTruthy();
  });

  it('renders a static "already revealed" state with no button', async () => {
    render(
      <ApprovalHistoryFeed
        executions={[resetExecution({ tempPasswordState: 'revealed' })]}
       
      />,
    );
    await expandRow();
    expect(screen.queryByRole('button', { name: /reveal/i })).toBeNull();
    expect(screen.getByText(/already been revealed/i)).toBeTruthy();
  });

  it('renders an expired state with no button', async () => {
    render(
      <ApprovalHistoryFeed
        executions={[resetExecution({ tempPasswordState: 'expired' })]}
       
      />,
    );
    await expandRow();
    expect(screen.queryByRole('button', { name: /reveal/i })).toBeNull();
    expect(screen.getByText(/expired/i)).toBeTruthy();
  });

  it('shows nothing extra for executions without a temp password state', async () => {
    render(
      <ApprovalHistoryFeed
        executions={[
          resetExecution({ toolName: 'run_script', tempPasswordState: null, intentId: null }),
        ]}
       
      />,
    );
    fireEvent.click(screen.getByText(/run script/i));
    expect(screen.queryByRole('button', { name: /reveal/i })).toBeNull();
  });
});

// #10198: AI approval decisions read Approve / Deny everywhere (#10157). The
// filter chip and the row badge used to say "Rejected" / raw "rejected".
describe('ApprovalHistoryFeed decision vocabulary (#10198)', () => {
  it('labels a rejected execution "Denied" in the filter chip and the row badge', () => {
    render(<ApprovalHistoryHeader filter="all" onFilterChange={() => {}} />);
    render(
      <ApprovalHistoryFeed
        executions={[
          resetExecution({ id: 'exec-denied', toolName: 'run_script', status: 'rejected', tempPasswordState: null }),
          resetExecution({ id: 'exec-done', toolName: 'execute_command', status: 'completed', tempPasswordState: null }),
        ]}
       
      />,
    );
    expect(screen.getByRole('button', { name: 'Denied' })).toBeTruthy();
    expect(screen.queryByText(/reject/i)).toBeNull();
    // Row badges are labels, not raw enum values.
    expect(screen.getAllByText('Denied')).toHaveLength(2);
    expect(screen.getByText('Completed')).toBeTruthy();
    expect(screen.queryByText('completed')).toBeNull();
  });

  it('falls back to the raw status for a value it has no label for', () => {
    render(
      <ApprovalHistoryFeed
        executions={[resetExecution({ toolName: 'run_script', status: 'mystery', tempPasswordState: null })]}
       
      />,
    );
    expect(screen.getByText('mystery')).toBeTruthy();
  });
});

describe('ApprovalHistoryFeed platform refusals (#10411)', () => {
  it('never badges a refused call as pending', () => {
    render(
      <ApprovalHistoryFeed
        executions={[
          resetExecution({ id: 'exec-refused', toolName: 'run_script', status: 'refused', approvedBy: null, approvedAt: null, tempPasswordState: null, intentId: null }),
          resetExecution({ id: 'exec-rejected', toolName: 'execute_command', status: 'rejected', approvedBy: null, approvedAt: null, tempPasswordState: null, intentId: null }),
        ]}
       
      />,
    );
    const refusedBadge = screen.getByText('Stopped');
    expect(refusedBadge.className).not.toContain('amber');
  });
});

// The tab used to know 18 tools by name and dropped every other one.
describe('ApprovalHistoryFeed lists what the server sent', () => {
  it('shows an action of a tool the page does not know by name', () => {
    render(<ApprovalHistoryFeed executions={[resetExecution({ toolName: 'manage_software_deployments', tempPasswordState: null })]} />);
    expect(screen.getByText(/manage software deployments/i)).toBeInTheDocument();
  });

  it('shows an error code as a text', async () => {
    render(<ApprovalHistoryFeed executions={[resetExecution({ status: 'failed', errorMessage: 'device_offline', tempPasswordState: null })]} />);
    await expandRow();
    expect(screen.getByText('The device is offline.')).toBeInTheDocument();
    expect(screen.queryByText('device_offline')).toBeNull();
  });

  it('says when the list is cut', () => {
    const { rerender } = render(<ApprovalHistoryFeed executions={[resetExecution()]} completeSince={0} />);
    expect(screen.getByTestId('ai-risk-approvals-truncated')).toHaveTextContent('newest 1');
    rerender(<ApprovalHistoryFeed executions={[resetExecution()]} />);
    expect(screen.queryByTestId('ai-risk-approvals-truncated')).toBeNull();
  });
});

describe('ApprovalHistoryFeed arguments the API left out', () => {
  it('says why instead of showing an empty value', async () => {
    render(<ApprovalHistoryFeed executions={[resetExecution({ toolInput: null, contentWithheld: true })]} />);
    await expandRow();
    expect(screen.getByTestId('approval-history-withheld-exec-1')).toBeTruthy();
    expect(screen.queryByText('null')).toBeNull();
  });

  it('shows the arguments otherwise', async () => {
    render(<ApprovalHistoryFeed executions={[resetExecution({ contentWithheld: false })]} />);
    await expandRow();
    expect(screen.queryByTestId('approval-history-withheld-exec-1')).toBeNull();
    expect(screen.getByText(/jane@customer.com/)).toBeTruthy();
  });
});
