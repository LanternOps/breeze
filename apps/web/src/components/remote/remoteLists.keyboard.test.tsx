import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

  const details = () => screen.queryByText(/^run /)?.textContent;

  it.each(['alpha', 'beta'])('after an answer in another order %s has the focus, and its details stay open', async (name) => {
    const { rerender } = render(<ProcessManager deviceId="d" processes={list} />);
    await press(screen.getByRole('button', { name }), '{Enter}');
    rerender(<ProcessManager deviceId="d" processes={[process(1, 'alpha', 50), process(2, 'beta', 9), process(3, 'gamma', 60)]} />);
    expect(order(['alpha', 'beta', 'gamma'])).toEqual(['gamma', 'alpha', 'beta']);
    expect(screen.getByRole('button', { name })).toHaveFocus();
    expect(details()).toBe(`run ${name}`);
  });

  it('another process with the same number is not the one that was open', async () => {
    const onGetProcess = vi.fn(async () => ({ ...process(1, 'alpha', 5), commandLine: 'run alpha --secret' }));
    const { rerender } = render(<ProcessManager deviceId="d" processes={list} onGetProcess={onGetProcess} />);
    await press(screen.getByRole('button', { name: 'alpha' }), '{Enter}');
    expect(await screen.findByText('run alpha --secret')).toBeInTheDocument();
    rerender(<ProcessManager deviceId="d" processes={[process(1, 'gamma', 5), process(2, 'beta', 9)]} onGetProcess={onGetProcess} />);
    expect(screen.getByRole('button', { name: 'gamma' })).toHaveAttribute('aria-expanded', 'false');
    expect(details()).toBeUndefined();
  });

  it('a process that ended gives the focus to the one in its place', async () => {
    const { rerender } = render(<ProcessManager deviceId="d" processes={[...list, process(3, 'gamma', 1)]} />);
    screen.getByRole('button', { name: 'alpha' }).focus();
    rerender(<ProcessManager deviceId="d" processes={[process(2, 'beta', 9), process(3, 'gamma', 1)]} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'gamma' })).toHaveFocus());
  });

  it('the buttons of a row say what they do and to what', () => {
    render(<ProcessManager deviceId="d" processes={list} />);
    expect(screen.getByRole('button', { name: 'Kill Process: alpha (PID 1)' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Monitor this: beta (PID 2)' })).toBeInTheDocument();
  });

  it('details of another process that has the number by now do not show under this name', async () => {
    const onGetProcess = vi.fn(async () => ({ ...process(1, 'other', 5), commandLine: 'run other --secret' }));
    render(<ProcessManager deviceId="d" processes={list} onGetProcess={onGetProcess} />);
    await press(screen.getByRole('button', { name: 'alpha' }), '{Enter}');
    await waitFor(() => expect(screen.queryByText('Loading Details')).toBeNull());
    expect(onGetProcess).toHaveBeenCalledTimes(1);
    expect(details()).toBe('run alpha');
  });

  it('the answer for one process does not end the waiting for the next', async () => {
    const answers: Array<(detail: Process) => void> = [];
    render(<ProcessManager deviceId="d" processes={list} onGetProcess={() => new Promise((resolve) => { answers.push(resolve); })} />);
    await press(screen.getByRole('button', { name: 'alpha' }), '{Enter}');
    await press(screen.getByRole('button', { name: 'beta' }), '{Enter}');
    await act(async () => { answers[0]!(list[0]!); });
    expect(screen.getByText('Loading Details')).toBeInTheDocument();
  });
});

describe.each([
  ['processes', (props: object) => <ProcessManager deviceId="d" processes={[]} {...props} />, 'Process Manager', { processes: [process(1, 'alpha', 1)] }],
  ['services', (props: object) => <ServicesManager deviceId="d" services={[]} {...props} />, 'Services', { services: [service('alpha', 'Running')] }],
] as const)('%s that are read again', (_what, list, title, rows) => {
  it('Refresh keeps the focus and takes no second press', async () => {
    const onRefresh = vi.fn();
    const { rerender } = render(list({ onRefresh, ...rows }));
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    await press(refresh, '{Enter}');
    rerender(list({ onRefresh, loading: true, ...rows }));
    await userEvent.keyboard('{Enter}');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(refresh).toBeEnabled();
    expect(refresh).toHaveAttribute('aria-disabled', 'true');
    expect(refresh).toHaveFocus();
  });

  it('a failure is said once for each answer, and Retry keeps the focus until the rows are there', async () => {
    const onRefresh = vi.fn();
    const { rerender } = render(list({ loading: true }));
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    rerender(list({ onRefresh, loadError: 'The device is offline.' }));
    expect(region).toHaveTextContent('The device is offline.');
    const retry = screen.getByRole('button', { name: 'Retry' });
    await press(retry, '{Enter}');
    rerender(list({ onRefresh, loadError: 'The device is offline.', loading: true }));
    await userEvent.keyboard('{Enter}');
    expect(onRefresh).toHaveBeenCalledTimes(1);
    // Gone while it reads, so that the same error again is read out again.
    expect(region).toHaveTextContent('Loading…');
    expect(region).not.toHaveTextContent('offline');
    expect(retry).toHaveFocus();
    rerender(list({ onRefresh, loadError: 'The device is offline.' }));
    expect(region).toHaveTextContent('The device is offline.');
    // A list that reads itself says nothing in between.
    rerender(list({ onRefresh, loadError: 'The device is offline.', loading: true }));
    expect(region).toHaveTextContent('The device is offline.');
    rerender(list({ onRefresh, ...rows }));
    await waitFor(() => expect(screen.getByRole('heading', { name: title })).toHaveFocus());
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

  it('the button that was pressed keeps the focus while the service starts, then its name has it', async () => {
    const start = Promise.withResolvers<void>();
    const onStartService = vi.fn(() => start.promise);
    const { rerender } = render(<ServicesManager deviceId="d" services={list} onStartService={onStartService} />);
    const button = screen.getByRole('button', { name: 'Start Service: beta unit' });
    await press(button, '{Enter}');
    await userEvent.keyboard('{Enter}');
    expect(onStartService).toHaveBeenCalledTimes(1);
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    // The list is read before the action ends.
    rerender(<ServicesManager deviceId="d" services={[service('alpha', 'Running'), service('beta', 'Running')]} onStartService={onStartService} />);
    expect(button).toBeEnabled();
    await act(async () => { start.resolve(); });
    expect(screen.getByRole('button', { name: 'beta unit' })).toHaveFocus();
  });

  it('a start that failed leaves the focus on its button', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<ServicesManager deviceId="d" services={list} onStartService={vi.fn().mockRejectedValue(new Error('no'))} />);
    const button = screen.getByRole('button', { name: 'Start Service: beta unit' });
    await press(button, '{Enter}');
    await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'));
    expect(button).toHaveFocus();
  });

  it('a list that got shorter shows its last page, not "No services found"', async () => {
    const many = Array.from({ length: 12 }, (_, i) => service(`svc${String(i).padStart(2, '0')}`, 'Running'));
    const { rerender } = render(<ServicesManager deviceId="d" services={many} />);
    const next = screen.getByRole('button', { name: 'Next page' });
    await press(next, '{Enter}');
    expect(screen.getByText('svc11')).toBeInTheDocument();
    expect(next).toHaveFocus();
    expect(next).toHaveAttribute('aria-disabled', 'true');
    rerender(<ServicesManager deviceId="d" services={many.slice(0, 3)} />);
    expect(screen.getByText('svc00')).toBeInTheDocument();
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

  // On a phone the held cell would lie on the names, so there it scrolls with its row.
  it('the actions of a row stay in view when its table is wider than the page, but not on a phone', () => {
    render(<ProcessManager deviceId="d" processes={[process(1, 'alpha', 1)]} />);
    const cell = screen.getByTitle('Kill Process').closest('td');
    expect(cell).toHaveClass('sm:max-xl:sticky', 'sm:max-xl:right-0');
    expect(cell).not.toHaveClass('max-xl:sticky');
  });
});

it('a click on the name opens the row once', () => {
  render(<ProcessManager deviceId="d" processes={[process(1, 'alpha', 1)]} />);
  fireEvent.click(screen.getByRole('button', { name: 'alpha' }));
  expect(screen.getByText('run alpha')).toBeInTheDocument();
});
