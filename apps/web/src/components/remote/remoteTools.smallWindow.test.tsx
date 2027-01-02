import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import EventViewer from './EventViewer';
import RegistryEditor from './RegistryEditor';
import ScheduledTasks, { type ScheduledTask } from './ScheduledTasks';
import { expectReadable, worstContrast } from '../../testUtils/themeContrast';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
}));

const NAME = `WORKSTATION-${'x'.repeat(50)}`;
const RESULTS = {
  success: 0, incorrectFunction: 1, running: 0x41301, disabled: 0x41302, notRunYet: 0x41303, endedByUser: 0x41306, error: 0x80070002,
};
const task = (name: string, lastResult = 0): ScheduledTask =>
  ({ name, path: `\\${name}`, folder: '\\', status: 'ready', lastRun: '2026-12-01T10:00:00Z', lastResult, triggers: [] });

const tools: [string, () => void][] = [
  ['the registry', () => render(<RegistryEditor deviceId="d" deviceName={NAME} onGetKeys={vi.fn()} onGetValues={vi.fn().mockResolvedValue({ items: [], truncated: false })} />)],
  ['the scheduled tasks', () => render(<ScheduledTasks deviceId="d" deviceName={NAME} tasks={[task('Backup')]} />)],
];

/*
 * jsdom has no layout. What these classes do was measured in a browser: without
 * the least height the rows got 0 to 57 px in a window of 800 x 450 (a screen of
 * 1600 x 900 at 200 %), and the page around the tool had nothing to scroll.
 */
describe('a low window', () => {
  it.each(tools)('%s keeps a height to show rows in', async (_what, show) => {
    show();
    const tool = (await screen.findByTestId('two-panes')).parentElement!;
    expect(tool.className).toMatch(/(^|\s)md:min-h-(?!0)/);
  });

  it('the events keep a height below the open filters, and the tool grows with it', () => {
    render(<EventViewer deviceId="d" logs={[{ name: 'System', displayName: 'System' }]} />);
    expect(screen.getByRole('table').parentElement?.className).toMatch(/(^|\s)sm:max-lg:min-h-(?!0)/);
    expect(screen.getByTestId('two-panes')).toHaveClass('sm:max-lg:min-h-fit');
    // A device can have hundreds of logs: only without a height of their own do they not stretch the tool.
    expect(screen.getByRole('navigation')).toHaveClass('overflow-y-auto', 'sm:max-lg:basis-0');
  });
});

describe('a phone', () => {
  it('the event log has its logs above the events, and a list that scrolls by itself', () => {
    render(<EventViewer deviceId="d" logs={[{ name: 'System', displayName: 'System' }]} />);
    const panes = screen.getByTestId('two-panes');
    expect(panes).toHaveClass('flex-col', 'sm:flex-row');
    // Below `sm` nothing may hold the height of the window: the page scrolls.
    expect(panes).toHaveClass('h-auto', 'shrink-0');
    expect(screen.getByRole('table').parentElement).toHaveClass('overflow-auto', 'max-h-96', 'sm:max-h-none');
  });

  // The list leaves the column out there; the details and the history show the same words.
  it('the result of a task is read in words, not only as an icon', () => {
    render(<ScheduledTasks deviceId="d" tasks={[task('Backup', RESULTS.incorrectFunction)]} />);
    expect(screen.getByText('Incorrect function (0x1)')).not.toHaveClass('hidden');
  });

  it.each(tools)('%s: one long word of a device name breaks and pushes no button out', async (_what, show) => {
    show();
    await screen.findByTestId('two-panes');
    const name = screen.getByText(NAME);
    expect(name).toHaveClass('wrap-break-word');
    expect(name.parentElement).toHaveClass('min-w-0');
  });
});

// Measured in a browser: beside the folders and the details the list has 624 px of 1280, and its dates stood in five lines.
describe('the list beside an open task', () => {
  const columns = () => screen.getAllByRole('columnheader').map((head) => head.className);

  it('goes by its own width, and leaves out first what the details show as well', () => {
    render(<ScheduledTasks deviceId="d" tasks={[task('Backup')]} />);
    expect(screen.getByRole('table').closest('.\\@container')).not.toBeNull();
    const closed = columns();
    fireEvent.click(screen.getByRole('button', { name: 'Backup' }));
    const open = columns();
    const [, status, triggers, next, last, result] = open;
    for (const column of [triggers, next, last]) expect(column).toMatch(/(^|\s)hidden @4xl:table-cell/);
    expect(result).toMatch(/(^|\s)hidden @lg:table-cell/);
    expect(status).toContain('md:@max-[22rem]:hidden');
    // A cell goes with its head, or the row no longer stands under it.
    const cells = within(screen.getByRole('button', { name: 'Backup' }).closest('tr')!).getAllByRole('cell');
    const shownAt = (classes: string) => classes.split(/\s+/).filter((c) => /hidden$|table-cell$/.test(c));
    expect(cells.map((cell) => shownAt(cell.className))).toEqual(open.map(shownAt));
    fireEvent.click(within(screen.getByTestId('task-detail')).getAllByRole('button', { name: 'Close' })[0]!);
    expect(columns()).toEqual(closed);
  });
});

describe('the scheduled tasks can be read in light and dark mode', () => {
  it.each(Object.entries(RESULTS))('last result: %s', (what, code) => {
    render(<ScheduledTasks deviceId="d" tasks={[task('Backup', code)]} />);
    const row = screen.getByRole('button', { name: 'Backup' }).closest('tr')!;
    const result = within(row).getAllByRole('cell')[5]!.querySelector('span')!;
    const card = screen.getByRole('table').querySelector('tbody')!.className;
    expectReadable(what, result.className, [card], ['page']);
    // Selected, the row has a tint of its own. Its plain grey words are not a mark of this column.
    if (result.className.includes('text-muted-foreground')) return;
    fireEvent.click(within(row).getByRole('button', { name: 'Backup' }));
    expect(row).toHaveClass('bg-primary/10');
    expectReadable(`${what}, selected`, result.className, [card, row.className], ['page']);
  });

  it('the edge of the search field stands out from the field', () => {
    render(<ScheduledTasks deviceId="d" tasks={[]} />);
    const field = screen.getByPlaceholderText('Search tasks...').className;
    // Without a colour of its own a field has the edge of @tailwindcss/forms.
    const edge = field.match(/(?:^|\s)border-([a-z]+(?:-[a-z]+)*)(?=\s|$)/)?.[1] ?? 'gray-500';
    for (const theme of ['light', 'dark'] as const) {
      expect(worstContrast(theme, `text-${edge} bg-background`, [], ['card']).ratio, `${edge}, ${theme}`).toBeGreaterThanOrEqual(3);
    }
  });
});
