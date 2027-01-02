import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RowActions } from './RowActions';
import type { ObjectAction, RowFacts } from './types';
import { ActionError } from '../../../lib/runAction';

const { showToast } = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../Toast', () => ({ showToast }));

interface Fruit {
  id: string;
  name: string;
  ripe: boolean;
}

const row: Fruit = { id: 'f1', name: 'Fig', ripe: false };
const facts: RowFacts = { class: 'agent', status: 'online', orgId: 'org-a', siteId: null, decommissioned: false };

function action(overrides: Partial<ObjectAction<Fruit, unknown>> & { id: string }): ObjectAction<Fruit, unknown> {
  return {
    label: overrides.id,
    appliesTo: () => true,
    run: vi.fn().mockResolvedValue(undefined),
    surfaces: ['row', 'bulk'],
    ...overrides,
  };
}

function renderActions(actions: ObjectAction<Fruit, unknown>[], granted: string[] = []) {
  return render(
    <RowActions
      row={row}
      rowId={row.id}
      rowLabel={row.name}
      actions={actions}
      permits={(permission) => granted.includes(permission)}
      getRowFacts={() => facts}
      testId="fruit"
    />,
  );
}

describe('RowActions', () => {
  it('the menu holds the row-surface actions only, labelled for the row', async () => {
    const user = userEvent.setup();
    renderActions([action({ id: 'peel' }), action({ id: 'export', surfaces: ['bulk'] }), action({ id: 'open', surfaces: ['record', 'row'] })]);
    const trigger = screen.getByTestId('fruit-menu-f1');
    expect(trigger).toHaveAccessibleName('Actions for Fig');
    await user.click(trigger);
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['peel', 'open']);
  });

  it('the inline button takes a longer accessible name only when the action gives one', () => {
    const { unmount } = renderActions([action({ id: 'eat', label: 'Eat', primary: true })]);
    expect(screen.getByTestId('fruit-inline-eat-f1')).toHaveAccessibleName('Eat');
    expect(screen.getByTestId('fruit-inline-eat-f1').hasAttribute('aria-label')).toBe(false);
    unmount();
    renderActions([action({ id: 'eat', label: 'Eat', primary: true, accessibleName: (fruit) => `Eat ${fruit.name}` })]);
    expect(screen.getByTestId('fruit-inline-eat-f1')).toHaveAccessibleName('Eat Fig');
    expect(screen.getByTestId('fruit-inline-eat-f1').textContent).toBe('Eat');
  });

  it('an action without its permission is absent', async () => {
    const user = userEvent.setup();
    renderActions([action({ id: 'peel', permission: 'fruit:peel' }), action({ id: 'eat', permission: 'fruit:eat' })], ['fruit:eat']);
    await user.click(screen.getByTestId('fruit-menu-f1'));
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['eat']);
  });

  it('renders no menu when nothing is left', () => {
    renderActions([action({ id: 'peel', permission: 'fruit:peel' })]);
    expect(screen.queryByTestId('fruit-menu-f1')).toBeNull();
  });

  it('at most one primary action is inline, before the menu; the rest stay in the menu', async () => {
    const user = userEvent.setup();
    renderActions([action({ id: 'connect', label: 'Connect', primary: true }), action({ id: 'view', label: 'View', primary: true }), action({ id: 'peel' })]);
    const inline = screen.getAllByTestId(/^fruit-inline-/);
    expect(inline).toHaveLength(1);
    expect(inline[0]).toHaveTextContent('Connect');
    const trigger = screen.getByTestId('fruit-menu-f1');
    expect(inline[0]!.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(trigger);
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['View', 'peel']);
  });

  it('an action whose appliesTo gives a reason is disabled with that reason, in the menu and inline', async () => {
    const user = userEvent.setup();
    const unripe = () => ({ reason: 'Only ripe fruit' });
    const peel = action({ id: 'peel', appliesTo: unripe });
    const connect = action({ id: 'connect', primary: true, appliesTo: unripe });
    renderActions([connect, peel]);
    const inline = screen.getByTestId('fruit-inline-connect-f1');
    expect(inline).toHaveAttribute('aria-disabled', 'true');
    expect(inline).toHaveAttribute('title', 'Only ripe fruit');
    fireEvent.click(inline);
    expect(connect.run).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('fruit-menu-f1'));
    const item = screen.getByRole('menuitem', { name: /peel/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('Only ripe fruit');
    await user.click(item);
    expect(peel.run).not.toHaveBeenCalled();
  });

  it('runs an action on this row with its facts', async () => {
    const user = userEvent.setup();
    const peel = action({ id: 'peel' });
    const connect = action({ id: 'connect', primary: true });
    renderActions([connect, peel]);
    await user.click(screen.getByTestId('fruit-inline-connect-f1'));
    expect(connect.run).toHaveBeenCalledWith({ mode: 'ids', ids: ['f1'], facts: [facts] }, [row]);
    await user.click(screen.getByTestId('fruit-menu-f1'));
    await user.click(screen.getByRole('menuitem', { name: 'peel' }));
    expect(peel.run).toHaveBeenCalledWith({ mode: 'ids', ids: ['f1'], facts: [facts] }, [row]);
  });

  it('marks a destructive action', async () => {
    const user = userEvent.setup();
    renderActions([action({ id: 'compost', confirm: 'destructive' })]);
    await user.click(screen.getByTestId('fruit-menu-f1'));
    expect(screen.getByRole('menuitem', { name: 'compost' })).toHaveClass('text-destructive');
  });

  it('reports a rejected run instead of leaving it unhandled', async () => {
    const user = userEvent.setup();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = action({ id: 'peel', run: vi.fn().mockRejectedValue(new Error('boom')) });
    renderActions([failing]);
    await user.click(screen.getByTestId('fruit-menu-f1'));
    await user.click(screen.getByRole('menuitem', { name: 'peel' }));
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith({ message: 'The action could not be completed.', type: 'error' });
    error.mockRestore();
  });

  it('does not toast again for an ActionError, which runAction already reported', async () => {
    const user = userEvent.setup();
    showToast.mockClear();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = action({ id: 'peel', run: vi.fn().mockRejectedValue(new ActionError('Peel failed', 500)) });
    renderActions([failing]);
    await user.click(screen.getByTestId('fruit-menu-f1'));
    await user.click(screen.getByRole('menuitem', { name: 'peel' }));
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(showToast).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('RowActions: visibleFor', () => {
  const ripeOnly = (fruit: Fruit) => fruit.ripe;

  it('leaves an action out of the menu for a row its visibleFor excludes, instead of disabling it', async () => {
    const user = userEvent.setup();
    renderActions([action({ id: 'peel', visibleFor: ripeOnly }), action({ id: 'wash' }), action({ id: 'slice', visibleFor: () => true })]);
    await user.click(screen.getByTestId('fruit-menu-f1'));
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['wash', 'slice']);
    expect(screen.queryByTestId('fruit-action-peel-f1')).toBeNull();
    expect(screen.queryByRole('separator')).toBeNull();
  });

  it('passes the row to visibleFor', () => {
    const visibleFor = vi.fn(() => true);
    renderActions([action({ id: 'peel', visibleFor })]);
    expect(visibleFor).toHaveBeenCalledWith(row);
  });

  it('the inline slot takes the first primary action visible for the row', async () => {
    const user = userEvent.setup();
    renderActions([
      action({ id: 'connect', primary: true, visibleFor: ripeOnly }),
      action({ id: 'view', primary: true }),
      action({ id: 'edit', primary: true, visibleFor: ripeOnly }),
      action({ id: 'peel' }),
    ]);
    const inline = screen.getAllByTestId(/^fruit-inline-/);
    expect(inline.map((el) => el.textContent)).toEqual(['view']);
    await user.click(screen.getByTestId('fruit-menu-f1'));
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['peel']);
  });

  it('the inline button keeps a long label on one line and never gives up its width (#14506)', () => {
    // jsdom does no layout, so the classes are what this can check.
    renderActions([action({ id: 'connect', label: 'Fernwartungssitzung starten', primary: true })]);
    const inline = screen.getByTestId('fruit-inline-connect-f1');
    expect(inline).toHaveClass('whitespace-nowrap', 'shrink-0');
  });

  it('an omitted primary leaves no inline button', () => {
    renderActions([action({ id: 'connect', primary: true, visibleFor: ripeOnly }), action({ id: 'peel' })]);
    expect(screen.queryAllByTestId(/^fruit-inline-/)).toHaveLength(0);
    expect(screen.getByTestId('fruit-menu-f1')).toBeInTheDocument();
  });

  it('with only the inline action left, renders no menu button', () => {
    renderActions([action({ id: 'view', primary: true }), action({ id: 'peel', visibleFor: ripeOnly })]);
    expect(screen.getByTestId('fruit-inline-view-f1')).toBeInTheDocument();
    expect(screen.queryByTestId('fruit-menu-f1')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Actions for Fig' })).toBeNull();
  });

  it('a row with no visible action renders nothing: no menu button and no focus stop', () => {
    const { container } = renderActions([action({ id: 'connect', primary: true, visibleFor: ripeOnly }), action({ id: 'peel', visibleFor: ripeOnly })]);
    expect(screen.queryByRole('button')).toBeNull();
    expect(container).toBeEmptyDOMElement();
  });
});

describe('RowActions: an entry that opens a page, its hint, and the row it is for', () => {
  const opens = (over: Partial<ObjectAction<Fruit, unknown>> = {}) => action({ id: 'open', label: 'Open', href: (fruit) => `/fruits/${fruit.id}#about`, ...over });

  it('is a link in the menu, which runs its action as it is followed', async () => {
    const open = opens();
    renderActions([open]);
    await userEvent.click(screen.getByTestId('fruit-menu-f1'));
    const item = screen.getByRole('menuitem', { name: 'Open' });
    expect(item.tagName).toBe('A');
    expect(item).toHaveAttribute('href', '/fruits/f1#about');
    item.addEventListener('click', (event) => event.preventDefault());
    await userEvent.click(item);
    expect(open.run).toHaveBeenCalledTimes(1);
  });

  it('is a link in the row too', () => {
    renderActions([opens({ primary: true, accessibleName: (fruit) => `Open ${fruit.name}` })]);
    expect(screen.getByRole('link', { name: 'Open Fig' })).toHaveAttribute('href', '/fruits/f1#about');
  });

  it('in the row, a link to another part of the page that is open moves the address, so the page hears of it', () => {
    window.history.replaceState(null, '', '/fruits/f1');
    renderActions([opens({ primary: true })]);
    // `false`: the click was claimed, and the router of the page leaves it alone.
    expect(fireEvent.click(screen.getByRole('link', { name: 'Open' }))).toBe(false);
    expect(window.location.hash).toBe('#about');
    window.history.replaceState(null, '', '/');
  });

  it('is no link where it does not apply, and says why', async () => {
    renderActions([opens({ appliesTo: () => ({ reason: 'Not ripe' }) }), opens({ id: 'first', primary: true, appliesTo: () => ({ reason: 'Not ripe' }) })]);
    expect(screen.getByTestId('fruit-inline-first-f1')).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(screen.getByTestId('fruit-menu-f1'));
    expect(screen.getByRole('menuitem')).toHaveTextContent('OpenNot ripe');
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.querySelector('a[href]')).toBeNull();
  });

  it('says under its name what it does, and instead why it does not apply', async () => {
    renderActions([
      action({ id: 'peel', hint: (fruit) => `Takes the skin off ${fruit.name}` }),
      action({ id: 'cook', hint: () => 'Takes an hour', appliesTo: () => ({ reason: 'No pan' }) }),
      action({ id: 'eat', hint: () => undefined }),
    ]);
    await userEvent.click(screen.getByTestId('fruit-menu-f1'));
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['peelTakes the skin off Fig', 'cookNo pan', 'eat']);
    // Read as what it does, not as a part of its name.
    expect(screen.getByRole('menuitem', { name: 'peel' })).toHaveAccessibleDescription('Takes the skin off Fig');
  });

  it('gives the action the row it was chosen for', async () => {
    const peel = action({ id: 'peel' });
    renderActions([peel]);
    await userEvent.click(screen.getByTestId('fruit-menu-f1'));
    await userEvent.click(screen.getByRole('menuitem'));
    expect(peel.run).toHaveBeenCalledWith({ mode: 'ids', ids: ['f1'], facts: [facts] }, [row]);
  });
});
