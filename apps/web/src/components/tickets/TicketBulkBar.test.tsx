/** The bar on a phone. What it does to tickets is in TicketsPage.*.test.tsx; its measures were taken in a browser. */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TicketBulkBar from './TicketBulkBar';
import { NO_BULK_CHOICE } from './ticketBulkChange';

type Props = Parameters<typeof TicketBulkBar>[0];

function draw(over: Partial<Props> = {}) {
  const on = { onChoice: vi.fn(), onSelectAll: vi.fn(), onApply: vi.fn(), onDelete: vi.fn(), onClear: vi.fn() };
  render(
    <main>
      <div data-testid="tickets-page">
      <TicketBulkBar
        count={3} offPage={0} shown={12} running={false} loading={false}
        lists={{ assignees: [], categories: [], config: null }} choice={NO_BULK_CHOICE} {...on} {...over}
      />
      </div>
    </main>,
  );
  return on;
}
const openMenu = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'More bulk actions' }));
  return screen.getByRole('menu');
};

describe('the bulk bar of the tickets on a phone', () => {
  it('keeps the number, the field and Apply in the bar and the rest in one menu', async () => {
    draw();
    const bar = screen.getByTestId('tickets-bulk-bar');
    expect(bar).toHaveTextContent('3 selected');
    for (const id of ['tickets-bulk-select-all', 'tickets-bulk-delete', 'tickets-bulk-clear']) {
      expect(within(bar).getByTestId(id)).toHaveClass('max-sm:hidden');
    }
    const menu = await openMenu();
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Select all 12 shown', 'Clear selection', 'Delete']);
  });

  it.each([['Select all 12 shown', 'onSelectAll'], ['Clear selection', 'onClear'], ['Delete', 'onDelete']] as const)('%s in the menu does what its button does', async (name, handler) => {
    const on = draw();
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name }));
    expect(on[handler]).toHaveBeenCalledTimes(1);
  });

  it('the menu is worked with the keyboard, and the focus goes back to its button', async () => {
    const on = draw();
    const trigger = screen.getByRole('button', { name: 'More bulk actions' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{End}{Enter}');
    expect(on.onDelete).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveFocus();
  });

  it('a person who may not delete is not offered it', async () => {
    draw({ onDelete: undefined });
    expect(within(await openMenu()).queryByRole('menuitem', { name: /Delete/ })).toBeNull();
  });

  it('says in the menu why Delete waits, and does not start it', async () => {
    const on = draw({ running: true });
    await openMenu();
    const item = screen.getByRole('menuitem', { name: /Delete/ });
    expect(item).toHaveTextContent('The last change is still running.');
    await userEvent.click(item);
    expect(on.onDelete).not.toHaveBeenCalled();
  });
});

describe('the room under the page while the bar covers the lower edge of the window', () => {
  let resized: () => void = () => {};
  let observed: Array<string | undefined> = [];
  const layout = (position: string, height: number) => {
    observed = [];
    vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { resized = cb; } observe(el: HTMLElement) { observed.push(el.dataset.testid); } unobserve() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height);
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      return el instanceof HTMLElement && el.dataset.testid === 'tickets-bulk-bar' ? new Proxy(style, { get: (of, key) => (key === 'position' ? position : Reflect.get(of, key, of)) }) : style;
    });
  };
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const room = () => screen.queryByTestId('tickets-bulk-room');

  it('is as high as the bar, so that the pager can be scrolled out from under it', async () => {
    layout('fixed', 92);
    draw();
    await waitFor(() => expect(room()).toHaveStyle({ height: '92px' }));
    expect(room()!.parentElement!.tagName).toBe('MAIN');
  });

  it('grows by what the list stands out below its page, also when that changes later', async () => {
    layout('fixed', 92);
    let list = 420;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => 420);
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => list);
    draw();
    await waitFor(() => expect(room()).toHaveStyle({ height: '92px' }));
    list = 490;
    expect(observed).toContain('tickets-page');
    act(() => resized());
    expect(room()).toHaveStyle({ height: '162px' });
  });

  it('goes while an open ticket hides the bar', async () => {
    layout('fixed', 92);
    draw();
    await waitFor(() => expect(room()).not.toBeNull());
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => 0);
    act(() => resized());
    expect(room()).toBeNull();
  });

  it('is not there on a wide screen, where the bar stands in the list', () => {
    layout('absolute', 50);
    draw();
    expect(room()).toBeNull();
  });
});
