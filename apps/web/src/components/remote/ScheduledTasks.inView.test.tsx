import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ScheduledTasks, { type ScheduledTask, type TaskDetails } from './ScheduledTasks';

const scrollWithinNearest = vi.hoisted(() => vi.fn<typeof import('@/lib/scrollWithin').scrollWithinNearest>(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
}));

const task = (name: string): ScheduledTask => ({ name, path: `\\${name}`, folder: '\\', status: 'ready', triggers: [] });
const details = (path: string): TaskDetails => ({ ...task(path.slice(1)), triggers: [], actions: [], author: 'the author' });

/** The details stand below the list on a phone and beside it in a wider window. */
const layout = (detailTop: number) =>
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return (this.dataset.testid === 'task-detail' ? new DOMRect(0, detailTop, 300, 200) : new DOMRect(0, 100, 300, 400));
  });
const open = (name: string) => userEvent.click(screen.getByRole('button', { name }));

beforeEach(() => { scrollWithinNearest.mockClear(); });

describe('the details of a task', () => {
  it('below the list, they come into view for each press on a task', async () => {
    layout(500);
    render(<ScheduledTasks deviceId="d" tasks={[task('Backup'), task('Cleanup')]} onSelectTask={async (path) => details(path)} />);
    await open('Backup');
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByTestId('task-detail'), { block: 'start' });
    await open('Cleanup');
    expect(scrollWithinNearest).toHaveBeenCalledTimes(2);
    // Back at the list, the same task leads there again.
    await open('Cleanup');
    expect(scrollWithinNearest).toHaveBeenCalledTimes(3);
  });

  it('beside the list, nothing moves', async () => {
    layout(100);
    render(<ScheduledTasks deviceId="d" tasks={[task('Backup')]} onSelectTask={async (path) => details(path)} />);
    await open('Backup');
    expect(screen.getByTestId('task-detail')).toBeInTheDocument();
    expect(scrollWithinNearest).not.toHaveBeenCalled();
  });

  it('a late answer, or reading the task again after an action, moves nothing', async () => {
    layout(500);
    let answer!: (task: TaskDetails) => void;
    const onSelectTask = vi.fn(() => new Promise<TaskDetails>((resolve) => { answer = resolve; }));
    render(<ScheduledTasks deviceId="d" tasks={[{ ...task('Backup'), status: 'disabled' }]} onSelectTask={onSelectTask} onEnableTask={async () => {}} />);
    await open('Backup');
    await act(async () => answer({ ...details('\\Backup'), status: 'disabled' }));
    await userEvent.click(within(screen.getByTestId('task-detail')).getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(onSelectTask).toHaveBeenCalledTimes(2));
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
  });
});
