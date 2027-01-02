import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import AutomationForm from './AutomationForm';

const CATALOG = [
  { id: 'cat-1', name: 'Google Chrome', vendor: 'Google' },
  { id: 'cat-2', name: 'Firefox', vendor: 'Mozilla' },
];

describe('AutomationForm — deploy_software action', () => {
  it('renders a catalog picker + helper text and submits the chosen catalogId', async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm
        onSubmit={onSubmit}
        defaultValues={{ name: 'Deploy Chrome' }}
        softwareCatalog={CATALOG}
      />,
    );

    // Switch the default action to Deploy Software.
    const actionTypeSelect = screen.getByDisplayValue('Run Script');
    fireEvent.change(actionTypeSelect, { target: { value: 'deploy_software' } });

    // Helper text + catalog picker appear.
    expect(
      screen.getByText(/Installs the latest version of the selected software/i),
    ).toBeTruthy();
    const catalogSelect = screen.getByDisplayValue('Select software...');
    expect(catalogSelect).toBeTruthy();
    // Populated from the software catalog list.
    expect(screen.getByRole('option', { name: 'Google Chrome (Google)' })).toBeTruthy();

    fireEvent.change(catalogSelect, { target: { value: 'cat-1' } });

    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const values = onSubmit.mock.calls[0][0];
    expect(values.actions[0].type).toBe('deploy_software');
    expect(values.actions[0].catalogId).toBe('cat-1');
  });
});

describe('AutomationForm — run_script runAs override (#4888)', () => {
  const SCRIPTS = [{ id: 'script-1', name: 'Cleanup temp files' }];

  it('defaults to "Script default" and omits runAs from the submitted action', async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm onSubmit={onSubmit} defaultValues={{ name: 'Cleanup automation' }} scripts={SCRIPTS} />,
    );

    // Default action is run_script; the run-as select should default to the
    // "Script default" option (empty value).
    const runAsSelect = screen.getByTestId('action-0-run-as-select') as HTMLSelectElement;
    expect(runAsSelect.value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const values = onSubmit.mock.calls[0][0];
    expect(values.actions[0].type).toBe('run_script');
    expect('runAs' in values.actions[0]).toBe(false);
  });

  it('submits runAs: "user" when the operator picks "Logged-in user"', async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm onSubmit={onSubmit} defaultValues={{ name: 'Cleanup automation' }} scripts={SCRIPTS} />,
    );

    const runAsSelect = screen.getByTestId('action-0-run-as-select');
    fireEvent.change(runAsSelect, { target: { value: 'user' } });

    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    const values = onSubmit.mock.calls[0][0];
    expect(values.actions[0].runAs).toBe('user');
  });
});

describe('AutomationForm — whenOffline (#5128 W4)', () => {
  const SCRIPTS = [{ id: 'script-1', name: 'Cleanup temp files' }];

  it('renders the offline control on a run_script action, defaulting to Queue', () => {
    render(
      <AutomationForm onSubmit={vi.fn()} defaultValues={{ name: 'A' }} scripts={SCRIPTS} />,
    );

    const select = screen.getByTestId('action-0-when-offline-select') as HTMLSelectElement;
    expect(select.value).toBe('queue');
    expect(screen.getByRole('option', { name: 'Queue (default)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Skip' })).toBeTruthy();
  });

  it('renders the offline control on an execute_command action too', () => {
    render(<AutomationForm onSubmit={vi.fn()} defaultValues={{ name: 'A' }} />);

    fireEvent.change(screen.getByDisplayValue('Run Script'), {
      target: { value: 'execute_command' },
    });

    const select = screen.getByTestId('action-0-when-offline-select') as HTMLSelectElement;
    expect(select.value).toBe('queue');
  });

  it('does not render the offline control on a deploy_software action', () => {
    render(<AutomationForm onSubmit={vi.fn()} defaultValues={{ name: 'A' }} />);

    fireEvent.change(screen.getByDisplayValue('Run Script'), {
      target: { value: 'deploy_software' },
    });

    expect(screen.queryByTestId('action-0-when-offline-select')).toBeNull();
  });

  it('omits whenOffline from the payload when the operator never touches it', async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm onSubmit={onSubmit} defaultValues={{ name: 'A' }} scripts={SCRIPTS} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect('whenOffline' in onSubmit.mock.calls[0][0].actions[0]).toBe(false);
  });

  it('submits whenOffline: "skip" once the operator picks Skip', async () => {
    const onSubmit = vi.fn();
    render(
      <AutomationForm onSubmit={onSubmit} defaultValues={{ name: 'A' }} scripts={SCRIPTS} />,
    );

    fireEvent.change(screen.getByTestId('action-0-when-offline-select'), {
      target: { value: 'skip' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0].actions[0].whenOffline).toBe('skip');
  });
});

describe('AutomationForm — typed alert workflow filters (#6367 W05c2)', () => {
  it('submits typed alert filters without erasing a ruleId restriction', async () => {
    const onSubmit = vi.fn();
    render(<AutomationForm onSubmit={onSubmit} defaultValues={{
      name: 'Critical CPU', triggerType: 'event', eventType: 'alert.triggered',
      eventFilter: { ruleId: 'r1', severity: ['critical'] },
      actions: [{ type: 'execute_command', command: 'echo triage' }],
    }} />);

    fireEvent.click(screen.getByTestId('workflow-kind-cpu'));
    fireEvent.click(screen.getByRole('button', { name: /Save job/i }));

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0].eventFilter).toEqual({
      ruleId: 'r1', severity: ['critical'], kind: ['cpu'],
    });
  });
});

describe('AutomationForm — an empty Simple condition (#15548)', () => {
  const setup = () => {
    const onSubmit = vi.fn();
    render(<AutomationForm onSubmit={onSubmit} defaultValues={{ name: 'A' }} />);
    fireEvent.click(screen.getByRole('button', { name: /Add condition/i }));
    return onSubmit;
  };
  const save = () => fireEvent.click(screen.getByRole('button', { name: /Save job/i }));
  const value = () => screen.getByTestId('automation-condition-0-value');

  it('is named at the row in Simple mode, until it has a value', async () => {
    const onSubmit = setup();
    expect(value()).not.toHaveAttribute('aria-invalid');
    save();
    const problem = await screen.findByTestId('automation-condition-0-value-error');
    expect(problem).toHaveTextContent('Value is required');
    expect(value()).toHaveAttribute('aria-invalid', 'true');
    expect(value()).toHaveAttribute('aria-describedby', problem.id);
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(value(), { target: { value: 'Head office' } });
    await waitFor(() => expect(screen.queryByTestId('automation-condition-0-value-error')).toBeNull());
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].conditions).toEqual([{ type: 'site', operator: 'is', value: 'Head office' }]);
  });

  it('opens a closed targeting section, so that the message can be seen', async () => {
    const onSubmit = setup();
    fireEvent.click(screen.getByRole('button', { name: /Device Targeting/i }));
    expect(screen.queryByTestId('automation-condition-0-value')).toBeNull();
    save();
    expect(await screen.findByTestId('automation-condition-0-value-error')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('does not hold the save back in Advanced mode, and is still there in Simple mode', async () => {
    const onSubmit = setup();
    fireEvent.click(screen.getByRole('button', { name: /^Advanced$/i }));
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ targetConfig: { type: 'all' }, conditions: [] });

    fireEvent.click(screen.getByRole('button', { name: /^Simple$/i }));
    save();
    expect(await screen.findByTestId('automation-condition-0-value-error')).toBeInTheDocument();
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});
