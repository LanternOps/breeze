import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useState, type ComponentProps } from 'react';
import { i18n, loadLocale } from '@/lib/i18n';
import { RejectionDenialLog as Log, type DenialStatusFilter } from './RejectionDenialLog';
import type { SecurityEvent, ToolExecution } from './AiRiskDashboard';
import { expectReadable, QUEUE_BASES } from '../../testUtils/themeContrast';

function RejectionDenialLog(props: Omit<ComponentProps<typeof Log>, 'filter' | 'onFilterChange'>) {
  const [filter, setFilter] = useState<DenialStatusFilter>('all');
  return <Log {...props} filter={filter} onFilterChange={setFilter} />;
}

function execution(overrides: Partial<ToolExecution>): ToolExecution {
  return {
    id: 'exec-1',
    sessionId: 'sess-1',
    toolName: 'run_script',
    status: 'rejected',
    toolInput: {},
    approvedBy: null,
    approvedAt: null,
    durationMs: null,
    errorMessage: null,
    createdAt: '2026-10-25T00:00:00Z',
    completedAt: null,
    intentId: null,
    tempPasswordState: null,
    ...overrides,
  };
}

function guardrailBlock(): SecurityEvent {
  return {
    id: 'evt-1',
    timestamp: '2026-10-25T00:01:00Z',
    actorType: 'user',
    actorEmail: null,
    action: 'ai.tool.execute_command',
    resourceType: null,
    resourceId: null,
    result: 'denied',
    errorMessage: null,
    details: null,
  };
}

const EXECUTIONS = [execution({ id: 'e-denied' }), execution({ id: 'e-failed', status: 'failed' })];

describe('RejectionDenialLog search by tool', () => {
  it.each(['Run a script', 'run a script', 'run_script', 'run script'])('finds the row that shows "Run a script" by %s', (words) => {
    render(
      <RejectionDenialLog
        executions={[execution({ id: 'e1' }), execution({ id: 'e2', toolName: 'query_devices' })]}
        securityEvents={[]}
        loading={false}
      />,
    );
    fireEvent.change(screen.getByTestId('ai-risk-denials-search'), { target: { value: words } });
    expect(screen.getByText('Run a script')).toBeTruthy();
    expect(screen.queryByText('Query devices')).toBeNull();
  });
});

describe('RejectionDenialLog in German', () => {
  it('names the tools in German and finds them by that name', async () => {
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    try {
      render(
        <RejectionDenialLog
          executions={[execution({ id: 'e1', toolName: 'manage_patches' }), execution({ id: 'e2', toolName: 'query_devices' }), execution({ id: 'e3', toolName: 'some_new_tool' })]}
          securityEvents={[]}
          loading={false}
        />,
      );
      expect(screen.getByText('Some New Tool')).toBeInTheDocument();
      fireEvent.change(screen.getByTestId('ai-risk-denials-search'), { target: { value: 'patches verw' } });
      expect(screen.getByText('Patches verwalten')).toBeInTheDocument();
      expect(screen.getAllByRole('row')).toHaveLength(2);
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });
});

describe('RejectionDenialLog error codes', () => {
  it('shows a known code as a text, an unknown one in words, and leaves a sentence alone', () => {
    render(
      <RejectionDenialLog
        executions={[
          execution({ id: 'e1', status: 'failed', errorMessage: 'device_offline' }),
          execution({ id: 'e2', status: 'failed', errorMessage: 'no_sweep_schedule' }),
          execution({ id: 'e3', status: 'failed', errorMessage: 'Denied by approver' }),
        ]}
        securityEvents={[]}
        loading={false}
      />,
    );
    expect(screen.getByText('The device is offline.')).toBeTruthy();
    expect(screen.getByText('No sweep schedule')).toBeTruthy();
    expect(screen.getByText('Denied by approver')).toBeTruthy();
    expect(screen.queryByText(/device_offline|no_sweep_schedule/)).toBeNull();

    // The search finds what the row shows.
    fireEvent.change(screen.getByTestId('ai-risk-denials-search'), { target: { value: 'is offline' } });
    expect(screen.getByText('The device is offline.')).toBeTruthy();
    expect(screen.queryByText('Denied by approver')).toBeNull();
  });
});

// #10198: a person's decision on an AI action is "Denied" (#10157); a
// guardrail stopping it is "Blocked" (the Tier 4 name). The log used to show
// "Rejected" for the first and the raw enum value in every row badge.
describe('RejectionDenialLog decision vocabulary (#10198)', () => {
  it('labels a human decision "Denied" and a guardrail stop "Blocked", never "rejected"', () => {
    render(<RejectionDenialLog executions={EXECUTIONS} securityEvents={[guardrailBlock()]} loading={false} />);

    expect(screen.getByRole('button', { name: 'Denied' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Blocked' })).toBeTruthy();
    expect(screen.queryByText(/reject/i)).toBeNull();
    // chip + row badge for each status
    expect(screen.getAllByText('Denied')).toHaveLength(2);
    expect(screen.getAllByText('Blocked')).toHaveLength(2);
    expect(screen.getAllByText('Failed')).toHaveLength(2);
  });

  it('filters to human denials with the Denied chip', () => {
    render(<RejectionDenialLog executions={EXECUTIONS} securityEvents={[guardrailBlock()]} loading={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'Denied' }));
    expect(screen.getAllByText('Denied')).toHaveLength(2);
    expect(screen.getAllByText('Blocked')).toHaveLength(1);
    expect(screen.getAllByText('Failed')).toHaveLength(1);
  });
});

describe('RejectionDenialLog platform refusals (#10411)', () => {
  const executions = [
    execution({ id: 'exec-refused', toolName: 'query_devices', status: 'refused', errorMessage: 'Rate limit exceeded for query_devices' }),
    execution({ id: 'exec-rejected', toolName: 'run_script', status: 'rejected', errorMessage: 'Denied by approver' }),
  ];

  it('lists a platform refusal with its reason', () => {
    render(<RejectionDenialLog executions={executions} securityEvents={[]} loading={false} />);
    expect(screen.getByText('Rate limit exceeded for query_devices')).toBeTruthy();
    expect(screen.getByText('Denied by approver')).toBeTruthy();
  });

  it('filters refusals apart from approval rejections', () => {
    render(<RejectionDenialLog executions={executions} securityEvents={[]} loading={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'Stopped' }));
    expect(screen.getByText('Rate limit exceeded for query_devices')).toBeTruthy();
    expect(screen.queryByText('Denied by approver')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Denied' }));
    expect(screen.queryByText('Rate limit exceeded for query_devices')).toBeNull();
    expect(screen.getByText('Denied by approver')).toBeTruthy();
  });
});

describe('RejectionDenialLog search', () => {
  const log = (completeSince: number | null) => (
    <RejectionDenialLog executions={EXECUTIONS} securityEvents={[]} loading={false} completeSince={completeSince} />
  );

  it('says what it looks in', () => {
    render(log(null));
    const box = screen.getByRole('textbox', { name: 'Search tool, error or conversation' });
    fireEvent.change(box, { target: { value: 'no such tool' } });
    expect(screen.getByTestId('ai-risk-denials-no-match')).toHaveTextContent(/^No entry matches your search\.$/);
  });

  it('says that it looks only in the newest entries while the log is cut', () => {
    render(log(0));
    const box = screen.getByRole('textbox', { name: 'Search the newest entries by tool, error or conversation' });
    fireEvent.change(box, { target: { value: 'no such tool' } });
    expect(screen.getByTestId('ai-risk-denials-no-match')).toHaveTextContent('Only the newest entries were searched.');

    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box).toHaveValue('');
    expect(screen.queryByTestId('ai-risk-denials-no-match')).toBeNull();
  });
});

describe('RejectionDenialLog what was not read', () => {
  it('says there were none only when everything was read', () => {
    const { rerender } = render(<RejectionDenialLog executions={[]} securityEvents={[]} loading={false} incomplete />);
    expect(screen.queryByText(/no denied, blocked or failed actions/i)).toBeNull();
    rerender(<RejectionDenialLog executions={[]} securityEvents={[]} loading={false} />);
    expect(screen.getByText(/no denied, blocked or failed actions/i)).toBeInTheDocument();
  });

  it('says when the log is cut', () => {
    render(<RejectionDenialLog executions={EXECUTIONS} securityEvents={[]} loading={false} completeSince={0} />);
    expect(screen.getByTestId('ai-risk-denials-truncated')).toHaveTextContent('newest 2');
  });
});

describe('RejectionDenialLog on a narrow screen', () => {
  it('scrolls its table instead of cutting the last columns off', () => {
    render(<RejectionDenialLog executions={EXECUTIONS} securityEvents={[]} loading={false} />);
    const frame = screen.getByTestId('ai-risk-denials-table');
    expect(frame).toHaveClass('overflow-x-auto');
    expect(frame).not.toHaveClass('overflow-hidden');
    expect(within(frame).getAllByRole('columnheader')).toHaveLength(5);
  });
});

describe('RejectionDenialLog in both themes', () => {
  it('shows each outcome in a readable mark', () => {
    render(
      <RejectionDenialLog
        executions={[execution({ id: 'a', status: 'failed' }), execution({ id: 'b', status: 'rejected' }), execution({ id: 'c', status: 'refused' })]}
        securityEvents={[guardrailBlock()]}
        loading={false}
      />,
    );
    const marks = [...document.querySelectorAll('td .rounded-full')];
    expect(marks).toHaveLength(4);
    for (const mark of marks) expectReadable(mark.textContent!, mark.className, [], QUEUE_BASES);
  });
});
