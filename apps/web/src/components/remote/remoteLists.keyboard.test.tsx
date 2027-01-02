import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import ProcessManager, { type Process } from './ProcessManager';
import ServicesManager, { type WindowsService } from './ServicesManager';
import ScheduledTasks, { type ScheduledTask, type TaskDetails } from './ScheduledTasks';
import RegistryEditor from './RegistryEditor';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
}));

const process = (pid: number, name: string, cpuPercent: number): Process =>
  ({ pid, name, user: 'sam', cpuPercent, memoryMb: pid, commandLine: `run ${name}` });
const service = (name: string, status: WindowsService['status']): WindowsService =>
  ({ name, displayName: `${name} unit`, status, startupType: 'Manual', account: 'x', description: `about ${name}` });
const task = (name: string): ScheduledTask => ({ name, path: `\\${name}`, folder: '\\', status: 'ready', triggers: [] });

/** The first cell of each row that names it. */
const order = (names: string[]) => screen.getAllByRole('row').flatMap((row) => names.filter((name) => within(row).queryByText(name)));
const header = (name: string) => screen.getByRole('columnheader', { name: new RegExp(name) });
const press = async (element: HTMLElement, key: string) => { element.focus(); await userEvent.keyboard(key); };

describe('processes without a mouse', () => {
  const list = [process(1, 'alpha', 5), process(2, 'beta', 9)];

  it('sorts by a button in the header, and says the order', async () => {
    render(<ProcessManager deviceId="d" processes={list} />);
    expect(header('CPU')).toHaveAttribute('aria-sort', 'descending');
    expect(order(['alpha', 'beta'])).toEqual(['beta', 'alpha']);
    await press(within(header('CPU')).getByRole('button'), '{Enter}');
    expect(header('CPU')).toHaveAttribute('aria-sort', 'ascending');
    expect(order(['alpha', 'beta'])).toEqual(['alpha', 'beta']);
    for (const name of ['PID', 'Process Name', 'User', 'Memory']) expect(within(header(name)).getByRole('button')).toBeInTheDocument();
  });

  it('opens and closes a process by the button with its name', async () => {
    render(<ProcessManager deviceId="d" processes={list} />);
    const name = screen.getByRole('button', { name: 'alpha' });
    expect(name).toHaveAttribute('aria-expanded', 'false');
    await press(name, '{Enter}');
    expect(screen.getByText('run alpha')).toBeInTheDocument();
    expect(name).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard(' ');
    expect(screen.queryByText('run alpha')).toBeNull();
  });

  it('the focus stays on the same process when a new list changes the order', () => {
    const { rerender } = render(<ProcessManager deviceId="d" processes={list} />);
    const row = () => screen.getByText('alpha').closest('tr')!;
    const kill = within(row()).getByTitle('Kill Process');
    kill.focus();
    rerender(<ProcessManager deviceId="d" processes={[process(1, 'alpha', 50), process(2, 'beta', 9)]} />);
    expect(order(['alpha', 'beta'])).toEqual(['alpha', 'beta']);
    expect(row()).toContainElement(document.activeElement as HTMLElement);
  });
});

describe('services without a mouse', () => {
  const list = [service('alpha', 'Running'), service('beta', 'Stopped')];

  it('sorts by a button in the header that keeps the focus, and says the order', async () => {
    render(<ServicesManager deviceId="d" services={list} />);
    expect(header('Display Name')).toHaveAttribute('aria-sort', 'ascending');
    const button = within(header('Display Name')).getByRole('button');
    await press(button, '{Enter}');
    expect(header('Display Name')).toHaveAttribute('aria-sort', 'descending');
    expect(order(['alpha', 'beta'])).toEqual(['beta', 'alpha']);
    expect(button).toHaveFocus();
  });

  it('opens and closes a service by the button with its name', async () => {
    render(<ServicesManager deviceId="d" services={list} />);
    const name = screen.getByRole('button', { name: 'alpha unit' });
    await press(name, '{Enter}');
    expect(screen.getByText('about alpha')).toBeInTheDocument();
    expect(name).toHaveAttribute('aria-expanded', 'true');
    await userEvent.keyboard('{Enter}');
    expect(screen.queryByText('about alpha')).toBeNull();
  });

  it('the rows stay while the list is read again, and with them the focus', () => {
    const { rerender } = render(<ServicesManager deviceId="d" services={list} />);
    screen.getByRole('button', { name: 'beta unit' }).focus();
    rerender(<ServicesManager deviceId="d" services={list} loading />);
    expect(screen.getByRole('button', { name: 'beta unit' })).toHaveFocus();
  });
});

describe('scheduled tasks without a mouse', () => {
  it('opens a task by the button with its name, and closing gives the focus back to it', async () => {
    const onSelectTask = vi.fn(async (path: string): Promise<TaskDetails> =>
      ({ ...task(path.slice(1)), triggers: [], actions: [], author: 'the author' }));
    render(<ScheduledTasks deviceId="d" tasks={[task('Backup'), task('Cleanup')]} onSelectTask={onSelectTask} />);
    const name = screen.getByRole('button', { name: 'Backup' });
    await press(name, '{Enter}');
    expect(await screen.findByText('the author')).toBeInTheDocument();
    expect(onSelectTask).toHaveBeenCalledTimes(1);
    expect(name).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: 'Cleanup' })).not.toHaveAttribute('aria-current');
    await press(within(screen.getByTestId('task-detail')).getByRole('button', { name: 'Close' }), '{Enter}');
    expect(screen.queryByTestId('task-detail')).toBeNull();
    expect(name).toHaveFocus();
  });
});

describe('the registry without a mouse', () => {
  const show = () => {
    const onGetValues = vi.fn().mockResolvedValue({ items: [{ name: 'b', type: 'REG_SZ', data: '1', exact: true }, { name: 'a', type: 'REG_SZ', data: '2', exact: true }], truncated: false });
    render(<RegistryEditor deviceId="d" onGetValues={onGetValues}
      onGetKeys={async (_hive, path) => ({ items: path ? [] : [{ name: 'SOFTWARE', path: 'SOFTWARE', hasChildren: true }], truncated: false })} />);
    return onGetValues;
  };
  const tree = () => within(screen.getByRole('list', { name: 'Registry keys' }));

  it('opens a hive, and selects a key by the button with its name', async () => {
    const onGetValues = show();
    const toggle = tree().getByRole('button', { name: 'Keys in HKEY_LOCAL_MACHINE' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await press(toggle, '{Enter}');
    const key = await tree().findByRole('button', { name: 'SOFTWARE' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(tree().getByRole('button', { name: /^HKEY_LOCAL_MACHINE/ })).toHaveAttribute('aria-current', 'true');
    await press(key, '{Enter}');
    await waitFor(() => expect(onGetValues).toHaveBeenLastCalledWith('HKEY_LOCAL_MACHINE', 'SOFTWARE'));
    expect(key).toHaveAttribute('aria-current', 'true');
    expect(tree().getByRole('button', { name: /^HKEY_LOCAL_MACHINE/ })).not.toHaveAttribute('aria-current');
  });

  it('sorts the values by a button in the header', async () => {
    show();
    await screen.findByText('b');
    expect(order(['a', 'b'])).toEqual(['a', 'b']);
    await press(within(header('Name')).getByRole('button'), '{Enter}');
    expect(header('Name')).toHaveAttribute('aria-sort', 'descending');
    expect(order(['a', 'b'])).toEqual(['b', 'a']);
  });
});

describe('on a phone', () => {
  it.each([
    ['the registry', () => render(<RegistryEditor deviceId="d" onGetKeys={vi.fn()} onGetValues={vi.fn().mockResolvedValue({ items: [], truncated: false })} />)],
    ['the scheduled tasks', () => render(<ScheduledTasks deviceId="d" tasks={[task('Backup')]} />)],
  ])('%s: the panes stand one below the other', async (_what, show) => {
    show();
    const panes = await screen.findByTestId('two-panes');
    expect(panes).toHaveClass('flex-col', 'md:flex-row');
  });

  it('the actions of a row stay in view when its table is wider than the page', () => {
    render(<ProcessManager deviceId="d" processes={[process(1, 'alpha', 1)]} />);
    expect(screen.getByTitle('Kill Process').closest('td')).toHaveClass('max-xl:sticky', 'max-xl:right-0');
  });
});

it('a click on the name opens the row once', () => {
  render(<ProcessManager deviceId="d" processes={[process(1, 'alpha', 1)]} />);
  fireEvent.click(screen.getByRole('button', { name: 'alpha' }));
  expect(screen.getByText('run alpha')).toBeInTheDocument();
});
