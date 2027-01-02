import { readAs } from '@/__tests__/readerSettings';
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { encodeListFilter } from '../shared/list/useListHashState';
import AutomationList, { type Automation } from './AutomationList';
import { useOrgStore } from '../../stores/orgStore';
import { isOff, jobAction, jobRow, jobSwitch, listsJob } from './jobsListTestKit';

function makeAutomation(overrides: Partial<Automation>): Automation {
  return {
    id: 'automation-x',
    name: 'Automation',
    orgId: 'org-1',
    triggerType: 'event',
    enabled: true,
    createdAt: '2026-08-24T12:00:00.000Z',
    updatedAt: '2026-08-24T12:00:00.000Z',
    ...overrides,
  };
}

const baseAutomation: Automation = {
  id: 'automation-1',
  name: 'Triage critical alerts',
  orgId: 'org-1',
  description: 'Handles incoming critical alerts',
  triggerType: 'event',
  triggerConfig: { eventType: 'alert.triggered' },
  enabled: true,
  createdAt: '2026-08-24T12:00:00.000Z',
  updatedAt: '2026-08-24T12:00:00.000Z',
};

const everyAction = () => ({ onEdit: vi.fn(), onRun: vi.fn(), onDelete: vi.fn(), onToggle: vi.fn(), onViewHistory: vi.fn() });

describe('AutomationList managed automations', () => {
  const managed = { ...baseAutomation, managedByAgentId: 'agent-1' };

  it('shows the Managed by AI agent badge on a managed row', async () => {
    render(<AutomationList automations={[managed]} />);
    expect(within(await jobRow(managed.name)).getByText('Managed by AI agent')).toBeInTheDocument();
  });

  it('leaves an unmanaged row unchanged when the field is absent', async () => {
    const page = everyAction();
    render(<AutomationList automations={[baseAutomation]} {...page} />);
    const row = await jobRow(baseAutomation.name);
    expect(within(row).queryByTestId('automation-managed-by-agent-badge')).toBeNull();
    for (const action of ['run', 'edit', 'delete'] as const) expect(isOff(jobAction(row, action))).toBe(false);
    expect(isOff(jobSwitch(row))).toBe(false);

    fireEvent.click(jobAction(row, 'edit')!);
    await waitFor(() => expect(page.onEdit).toHaveBeenCalledWith(baseAutomation));
  });

  it('locks every mutating control on a managed row, and says why', async () => {
    const page = everyAction();
    render(<AutomationList automations={[managed]} {...page} />);
    const row = await jobRow(managed.name);
    expect(isOff(jobSwitch(row))).toBe(true);
    for (const action of ['run', 'edit', 'delete'] as const) expect(isOff(jobAction(row, action))).toBe(true);
    const why = 'This job is maintained by its AI agent. Configure the agent instead.';
    expect(jobAction(row, 'run')).toHaveAttribute('title', why);
    expect(jobAction(row, 'edit')).toHaveTextContent(why);

    fireEvent.click(jobAction(row, 'edit')!);
    fireEvent.click(jobAction(row, 'run')!);
    await Promise.resolve();
    expect(page.onEdit).not.toHaveBeenCalled();
    expect(page.onRun).not.toHaveBeenCalled();
  });
});

describe('AutomationList filter selects accessible name (#7156)', () => {
  it('gives the trigger filter a name, and filters by status', async () => {
    window.location.hash = '#jobs.filters=' + encodeURIComponent(encodeListFilter({
      operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'disabled' }],
    }));
    render(<AutomationList automations={[baseAutomation, { ...baseAutomation, id: 'off', name: 'Switched off', enabled: false }]} />);
    expect(screen.getByRole('combobox', { name: 'Trigger' })).toBeInTheDocument();
    await jobRow('Switched off');
    expect(listsJob(baseAutomation.name)).toBe(false);
    window.location.hash = '';
  });
});

describe('AutomationList controlled trigger filter (#5288)', () => {
  it('honours a controlled triggerFilter prop and reports select changes', () => {
    const onChange = vi.fn();
    render(
      <AutomationList
        automations={[
          makeAutomation({ id: '1', name: 'Nightly', triggerType: 'schedule' }),
          makeAutomation({ id: '2', name: 'On alert', triggerType: 'event' }),
        ]}
        triggerFilter="event"
        onTriggerFilterChange={onChange}
      />
    );
    expect(listsJob('Nightly')).toBe(false);
    expect(listsJob('On alert')).toBe(true);
    fireEvent.change(screen.getByDisplayValue(/event/i), { target: { value: 'schedule' } });
    expect(onChange).toHaveBeenCalledWith('schedule');
  });

  it('goes to page 1 when the tab strip narrows the list (PR #5648 review)', async () => {
    const automations = [
      ...Array.from({ length: 60 }, (_, i) => makeAutomation({ id: `e${i}`, name: `Event ${i}`, triggerType: 'event' })),
      makeAutomation({ id: 's1', name: 'Scheduled One', triggerType: 'schedule' }),
    ];
    const { rerender } = render(<AutomationList automations={automations} triggerFilter="event" />);
    fireEvent.click(await screen.findByTestId('automations-pager-next'));
    expect(listsJob('Event 55')).toBe(true);

    rerender(<AutomationList automations={automations} triggerFilter="schedule" />);
    await jobRow('Scheduled One');
  });
});

describe('AutomationList elevated actions', () => {
  it('badges a stored elevated script action once per automation', async () => {
    const automation = { ...baseAutomation, actions: [
      { type: 'run_script', runAs: 'elevated' },
      { type: 'run_script', runAs: 'elevated' },
    ] };
    render(<AutomationList automations={[automation]} />);

    const row = await jobRow(automation.name);
    expect(within(row).getAllByTestId('automation-elevated-badge')).toHaveLength(1);
    expect(within(row).getByTestId('automation-elevated-badge')).toHaveTextContent('Elevated');
  });

  it.each([
    undefined,
    [],
    [{ type: 'run_script' }],
    [{ type: 'run_script', runAs: 'system' }],
    [{ type: 'run_script', runAs: 'user' }],
    [{ type: 'notify', runAs: 'elevated' }],
  ])('does not badge actions without elevated scripts: %j', (actions) => {
    const automation = { ...baseAutomation, actions };
    render(<AutomationList automations={[automation]} />);

    expect(screen.queryByTestId('automation-elevated-badge')).toBeNull();
  });
});

describe('AutomationList empty state (#7155)', () => {
  it('renders the empty state outside the table so it is not centered across a table wider than the screen', () => {
    render(
      <AutomationList
        automations={[]}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onRun={vi.fn()}
        onToggle={vi.fn()}
        onViewHistory={vi.fn()}
      />
    );

    const emptyMessage = screen.getByText('There are no jobs here yet.');
    expect(emptyMessage.closest('table')).toBeNull();
  });
});

describe('AutomationList — the state of the last run', () => {
  // The list read answers no state for the last run, so the list claims none.
  it('has no Status column and no "Idle"', () => {
    useOrgStore.setState({ currentOrgId: 'org-1' });
    render(<AutomationList automations={[{ ...baseAutomation, lastRunAt: '2026-08-24T12:00:00.000Z' }]} onRun={vi.fn()} />);
    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    expect(headers).toEqual(['Name', 'Trigger', 'Last Run', 'Enabled', 'Row actions']);
    expect(screen.queryByText('Idle')).toBeNull();
    expect(screen.getAllByRole('cell')).toHaveLength(headers.length);
  });
});

describe('AutomationList — the day of the last run', () => {
  readAs();

  it('is written in the language of the console, in the zone of the list', () => {
    render(<AutomationList timezone="America/Los_Angeles" automations={[{ ...baseAutomation, lastRunAt: '2026-08-24T02:00:00.000Z' }]} />);
    expect(screen.getAllByText('23.8.2026')).not.toHaveLength(0);
  });

  it('says Unknown when it cannot be read', () => {
    render(<AutomationList automations={[{ ...baseAutomation, lastRunAt: 'soon' }]} />);
    expect(screen.getAllByText('Unknown')).not.toHaveLength(0);
    expect(screen.queryByText('soon')).toBeNull();
  });
});
