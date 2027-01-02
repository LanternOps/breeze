import '@/lib/i18n';
import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));
vi.mock('../../stores/auth', async () => {
  const actual = await vi.importActual<typeof import('../../stores/auth')>('../../stores/auth');
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});

import ScriptExecutionModal, { type Device } from './ScriptExecutionModal';
import type { Script } from './ScriptList';
import { ActionError } from '../../lib/runAction';
import type { ScriptExecuteResult } from '../../lib/scriptExecute';

const script = {
  id: 'sc-1', name: 'Clean up', language: 'powershell', category: 'Maintenance', osTypes: ['windows'], runAs: 'system', status: 'active',
} as unknown as Script;
const devices: Device[] = ['pc-1', 'pc-2'].map((hostname, i) => ({
  id: `d-${i + 1}`, hostname, os: 'windows', status: 'online', siteId: 's-1', siteName: 'HQ',
}));
const answer = (...admissions: string[]) => ({
  requestId: 'r-1', status: 'queued',
  targets: admissions.map((admission, i) => ({ requestedDeviceId: `d-${i + 1}`, admission })),
}) as unknown as ScriptExecuteResult;

const QUESTION = 'Run “Clean up” on 2 devices as System.';
const execute = () => screen.getByRole('button', { name: /^(Execute|Confirm Execute|Executing\.\.\.|Queued|Review result)$/ });
const saidBy = (role: 'status' | 'alert', text: string) =>
  screen.queryAllByRole(role).filter((region) => region.textContent?.includes(text));

function open(props: Partial<ComponentProps<typeof ScriptExecutionModal>> = {}) {
  const onExecute = vi.fn().mockResolvedValue(answer('admitted', 'admitted'));
  const onClose = vi.fn();
  render(
    <ScriptExecutionModal
      script={script} devices={devices} sites={[{ id: 's-1', name: 'HQ' }]} isOpen
      initialDeviceIds={['d-1', 'd-2']} onClose={onClose} onExecute={onExecute} {...props}
    />,
  );
  return { onExecute: (props.onExecute ?? onExecute) as typeof onExecute, onClose };
}

beforeEach(() => {
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
});

describe('ScriptExecutionModal with the keyboard', () => {
  it('the question is read out from a region that was there before, and tied to the button that confirms', async () => {
    const user = userEvent.setup();
    const { onExecute } = open();
    const regions = screen.getAllByRole('status');
    execute().focus();
    await user.keyboard('{Enter}');
    const said = saidBy('status', QUESTION);
    expect(said).toHaveLength(1);
    expect(regions).toContain(said[0]);
    expect(execute()).toHaveFocus();
    expect(execute()).toHaveAccessibleName('Confirm Execute');
    expect(execute()).toHaveAccessibleDescription(expect.stringContaining(QUESTION));
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('the focus stays on the button through the run, a second Enter sends nothing, and the result is read out once', async () => {
    const user = userEvent.setup();
    let settle: (result: ScriptExecuteResult) => void = () => {};
    const { onExecute, onClose } = open({ onExecute: vi.fn(() => new Promise<ScriptExecuteResult>((resolve) => { settle = resolve; })) });
    const regions = screen.getAllByRole('status');
    execute().focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(execute()).toHaveFocus();
    expect(execute()).toHaveAttribute('aria-disabled', 'true');
    expect(saidBy('status', QUESTION)).toHaveLength(0);
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();
    execute().focus();

    await act(async () => settle(answer('admitted', 'denied')));
    const said = saidBy('status', 'Some devices were admitted and queued.');
    expect(said).toHaveLength(1);
    expect(regions).toContain(said[0]);
    expect(execute()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onExecute).toHaveBeenCalledTimes(1);
  });

  it('notes of the server are read out with the result', async () => {
    const user = userEvent.setup();
    open({ onExecute: vi.fn().mockResolvedValue({ ...answer('admitted', 'admitted'), warnings: ['One group was left out'] }) });
    execute().focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(saidBy('status', 'All selected devices were admitted and queued.')).toHaveLength(1));
    expect(saidBy('status', 'One group was left out')).toEqual(saidBy('status', 'All selected devices were admitted and queued.'));
  });

  it('a refused run is read out as an alert, and the button still has the focus to try again', async () => {
    const user = userEvent.setup();
    const { onExecute } = open({
      onExecute: vi.fn().mockRejectedValue(new ActionError('Not allowed here', 403, undefined, { error: 'x' })),
    });
    const regions = screen.getAllByRole('alert');
    execute().focus();
    await user.keyboard('{Enter}');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(saidBy('alert', 'Not allowed here')).toHaveLength(1));
    expect(regions).toContain(saidBy('alert', 'Not allowed here')[0]);
    expect(execute()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(execute()).toHaveAccessibleName('Confirm Execute');
    expect(onExecute).toHaveBeenCalledTimes(1);
  });

  it('an Enter that is held down, or a double click, does not answer the question it opens', async () => {
    const user = userEvent.setup();
    const { onExecute } = open();
    execute().focus();
    await user.keyboard('{Enter>3/}');
    expect(execute()).toHaveAccessibleName('Confirm Execute');
    expect(onExecute).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^Clear/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await user.dblClick(execute());
    expect(execute()).toHaveAccessibleName('Confirm Execute');
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('with no device the button can be reached, says why it does nothing, and asks nothing', async () => {
    const user = userEvent.setup();
    const { onExecute } = open({ initialDeviceIds: [] });
    expect(execute()).toHaveAttribute('aria-disabled', 'true');
    expect(execute()).toHaveAccessibleDescription(expect.stringContaining('0 devices selected'));
    execute().focus();
    expect(execute()).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(execute()).toHaveAccessibleName('Execute');
    expect(onExecute).not.toHaveBeenCalled();
  });

  it('over the limit, or with an unfinished filter, the button says that', async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ ...devices[0]!, id: `m-${i}`, hostname: `ws-${i}` }));
    open({ devices: many, initialDeviceIds: many.map((device) => device.id) });
    expect(execute()).toHaveAccessibleDescription(expect.stringContaining('above the limit of 500'));
    fireEvent.click(screen.getByRole('button', { name: /Advanced Filters/ }));
    expect(execute()).toHaveAccessibleDescription(expect.stringContaining('Finish every condition'));
  });

  it('the same missing value is read out again on a second press', async () => {
    const user = userEvent.setup();
    open({ script: { ...script, parameters: [{ name: 'days', type: 'string', required: true }] } });
    execute().focus();
    await user.keyboard('{Enter}');
    const said = screen.getByTestId('script-execute-error');
    expect(said).toHaveTextContent('Parameter "days" is required');
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('script-execute-error')).not.toBe(said);
    expect(execute()).toHaveFocus();
  });

  it('every control has a name', () => {
    open();
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Run As' })).toHaveValue('system');
    expect(screen.getByRole('combobox', { name: 'Site' })).toHaveValue('all');
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('online');
    for (const control of [...screen.getAllByRole('button'), ...screen.getAllByRole('combobox')]) expect(control).toHaveAccessibleName();
  });
});

it('says that a script has no category', () => {
  open({ script: { ...script, category: null } as unknown as Script });
  expect(screen.getByText('Category').nextElementSibling).toHaveTextContent('No category');
});
