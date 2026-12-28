import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { pickEntity } from '../configurationPolicies/featureTabs/entityPickerTestUtils';
import AutomationForm from './AutomationForm';
import type { Script } from './useJobLists';

vi.mock('../../stores/auth', async (original) => ({
  ...(await original<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })),
}));

const scripts: Script[] = [
  {
    id: 's1', name: 'Clean up', parameters: [
      { name: 'days', type: 'number', required: true },
      { name: 'folder', type: 'string', required: true, defaultValue: '/tmp' },
      { name: 'force', type: 'boolean', required: true },
    ],
  },
  { id: 's2', name: 'Restart' },
];

function open(action: Record<string, unknown>) {
  const onSubmit = vi.fn();
  render(
    <AutomationForm
      onSubmit={onSubmit}
      submitLabel="Save"
      scripts={scripts}
      defaultValues={{ name: 'Nightly', triggerType: 'manual', actions: [action] as never }}
    />,
  );
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  return { onSubmit, save, sent: () => onSubmit.mock.calls.at(-1)?.[0].actions[0] };
}

describe('the parameters of a script in a job', () => {
  it('asks for them, holds the save without a needed value, and sends what was filled in', async () => {
    const { onSubmit, save, sent } = open({ type: 'run_script', scriptId: '' });
    await pickEntity(screen.getByTestId('action-0-script'), 'Clean up');
    expect(screen.queryByTestId('action-0-parameters-problem')).toBeNull();
    save();
    expect(await screen.findByTestId('action-0-parameters-problem')).toHaveTextContent('days');
    await waitFor(() => expect(screen.getByTestId('action-0-script')).toHaveFocus());
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/^days/), { target: { value: '7' } });
    // The text goes with the reason for it.
    expect(screen.queryByTestId('action-0-parameters-problem')).toBeNull();
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    // "folder" has a default of its own; the box that nobody ticked is a "no".
    expect(sent().parameters).toEqual({ days: 7, force: false });
  });

  it('sends no value for a field that was emptied, so that the run takes the default of the script', async () => {
    const { onSubmit, save, sent } = open({ type: 'run_script', scriptId: 's1', parameters: { days: 3, folder: '/data', force: true } });
    fireEvent.change(screen.getByLabelText(/^folder/), { target: { value: '' } });
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    // An empty text would be a value for the server, and the script would get it in place of "/tmp".
    expect(sent().parameters).toEqual({ days: 3, force: true });
  });

  it('shows the stored values, and drops them with the script they belong to', async () => {
    const { onSubmit, save, sent } = open({ type: 'run_script', scriptId: 's1', parameters: { days: 3, force: true } });
    expect(screen.getByLabelText(/^days/)).toHaveValue(3);
    await pickEntity(screen.getByTestId('action-0-script'), 'Restart');
    expect(screen.queryByTestId('action-0-parameters')).toBeNull();
    save();
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(sent()).toMatchObject({ scriptId: 's2' });
    expect(sent().parameters).toEqual({});
  });
});
