import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Dialog } from '../../shared/Dialog';
import { scrollWithinNearest } from '../../../lib/scrollWithin';
import { OrgCombobox, orgComboboxOptions, type OrgComboboxOption } from './OrgCombobox';

vi.mock('../../../lib/scrollWithin', () => ({ scrollWithinNearest: vi.fn() }));

// The dangerous surface here is index-based selection under filtering: Enter
// picks results[active], so if the active index ever stops resetting on a
// query change, a typed filter + Enter would select a stale index into a
// DIFFERENT list — and both consumers (customer reassignment, clone target)
// turn that into a quote pointed at the wrong company.

const orgs: OrgComboboxOption[] = [
  { id: 'org-1', name: 'Acme' },
  { id: 'org-2', name: 'Beta Corp' },
  { id: 'org-3', name: 'Beta Industries' },
  { id: 'org-4', name: 'Zenith' },
];

function setup(options: OrgComboboxOption[] = orgs) {
  const onSelect = vi.fn();
  render(<OrgCombobox options={options} value="org-1" onSelect={onSelect} label="Customer" testId="orgbox" />);
  return onSelect;
}

describe('OrgCombobox', () => {
  it('opens on trigger click showing the current selection, and picks by click', () => {
    const onSelect = setup();
    expect(screen.getByTestId('orgbox-trigger')).toHaveTextContent('Acme');

    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    fireEvent.click(screen.getByTestId('orgbox-option-org-4'));

    expect(onSelect).toHaveBeenCalledWith('org-4');
    expect(screen.queryByTestId('orgbox-popover')).not.toBeInTheDocument();
  });

  it('ArrowDown on the closed trigger opens the popover', () => {
    setup();
    fireEvent.keyDown(screen.getByTestId('orgbox-trigger'), { key: 'ArrowDown' });
    expect(screen.getByTestId('orgbox-popover')).toBeInTheDocument();
  });

  it('typing a filter then Enter selects the TOP VISIBLE match, not a stale index', () => {
    const onSelect = setup();
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    const search = screen.getByTestId('orgbox-search');

    // Move the active index down in the unfiltered list first, THEN filter —
    // the index must reset to the filtered list's top.
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.change(search, { target: { value: 'zen' } });
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('org-4');
  });

  it('ArrowDown navigates the filtered list and Enter picks the highlighted option', () => {
    const onSelect = setup();
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    const search = screen.getByTestId('orgbox-search');

    fireEvent.change(search, { target: { value: 'beta' } });
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    fireEvent.keyDown(search, { key: 'Enter' });

    expect(onSelect).toHaveBeenCalledWith('org-3');
  });

  it('Escape closes without selecting and returns focus to the trigger', () => {
    const onSelect = setup();
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    fireEvent.keyDown(screen.getByTestId('orgbox-search'), { key: 'Escape' });

    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByTestId('orgbox-popover')).not.toBeInTheDocument();
    expect(screen.getByTestId('orgbox-trigger')).toHaveFocus();
  });

  it('a filter with no matches shows the no-results message and Enter selects nothing', () => {
    const onSelect = setup();
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    const search = screen.getByTestId('orgbox-search');

    fireEvent.change(search, { target: { value: 'nomatch' } });
    expect(screen.getByTestId('orgbox-noresults')).toBeInTheDocument();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('announces truncation past 50 results instead of silently dropping orgs', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `o-${i}`, name: `Org ${String(i).padStart(2, '0')}` }));
    const onSelect = vi.fn();
    render(<OrgCombobox options={[{ id: 'org-1', name: 'Acme' }, ...many]} value="org-1" onSelect={onSelect} label="Customer" testId="orgbox" />);

    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    // An org past position 50 must not read as "not a valid target".
    expect(screen.getByTestId('orgbox-cap-note')).toBeInTheDocument();
    expect(screen.getByTestId('orgbox-list').querySelectorAll('[role="option"]')).toHaveLength(50);

    // The note is DESCRIBED to the focused search input, not just drawn beside
    // it — focus is in the search field, so an undescribed <p> reaches nobody.
    const search = screen.getByTestId('orgbox-search');
    expect(search).toHaveAttribute('aria-describedby', screen.getByTestId('orgbox-cap-note').id);

    // Narrowing below the cap removes the note.
    fireEvent.change(search, { target: { value: 'Acme' } });
    expect(screen.queryByTestId('orgbox-cap-note')).not.toBeInTheDocument();
    expect(screen.getByTestId('orgbox-search')).not.toHaveAttribute('aria-describedby');
  });

  it('Enter and Space open the closed trigger, not just ArrowDown', () => {
    setup();
    fireEvent.keyDown(screen.getByTestId('orgbox-trigger'), { key: 'Enter' });
    expect(screen.getByTestId('orgbox-popover')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId('orgbox-search'), { key: 'Escape' });
    fireEvent.keyDown(screen.getByTestId('orgbox-trigger'), { key: ' ' });
    expect(screen.getByTestId('orgbox-popover')).toBeInTheDocument();
  });

  it('reopening resets the query and the active index', () => {
    // A retained filter would show a partial list that looks like the whole
    // one, and a retained index would point Enter at a row the user can't see.
    const onSelect = setup();
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    fireEvent.change(screen.getByTestId('orgbox-search'), { target: { value: 'zen' } });
    fireEvent.keyDown(screen.getByTestId('orgbox-search'), { key: 'Escape' });

    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    expect(screen.getByTestId('orgbox-search')).toHaveValue('');
    expect(screen.getByTestId('orgbox-list').querySelectorAll('[role="option"]')).toHaveLength(4);
    fireEvent.keyDown(screen.getByTestId('orgbox-search'), { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('org-1'); // top of the reset list
  });

  it('arrow navigation is audible: the combobox is the search input and activedescendant tracks the cursor', () => {
    // The failure this guards is silent, not visible — a bg-muted highlight
    // moves while AT announces nothing, and Enter then commits a customer
    // reassignment the user was never told about.
    setup();
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    const search = screen.getByTestId('orgbox-search');

    // The combobox role belongs to the element that HOLDS FOCUS.
    expect(search).toHaveAttribute('role', 'combobox');
    expect(screen.getByTestId('orgbox-trigger')).not.toHaveAttribute('role', 'combobox');

    const optionAt = (i: number) => screen.getByTestId('orgbox-list').querySelectorAll('[role="option"]')[i];
    expect(search).toHaveAttribute('aria-activedescendant', optionAt(0)!.id);
    expect(optionAt(0)).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(search, { key: 'ArrowDown' });
    expect(search).toHaveAttribute('aria-activedescendant', optionAt(1)!.id);
    // aria-selected follows the CURSOR, not the committed value (org-1).
    expect(optionAt(1)).toHaveAttribute('aria-selected', 'true');
    expect(optionAt(0)).toHaveAttribute('aria-selected', 'false');
  });

  it('does not point aria-controls at a list that is not rendered', () => {
    setup();
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    const search = screen.getByTestId('orgbox-search');
    expect(search).toHaveAttribute('aria-controls', screen.getByTestId('orgbox-list').id);

    fireEvent.change(search, { target: { value: 'nomatch' } });
    expect(screen.queryByTestId('orgbox-list')).not.toBeInTheDocument();
    expect(search).not.toHaveAttribute('aria-controls');
    expect(search).not.toHaveAttribute('aria-activedescendant');
  });

  it('renders the raw id rather than a blank when value is not in options', () => {
    // Loud beats empty: a blank trigger is indistinguishable from "no customer
    // selected" on a money document.
    render(<OrgCombobox options={orgs} value="org-missing" onSelect={vi.fn()} label="Customer" testId="orphan" />);
    expect(screen.getByTestId('orphan-trigger')).toHaveTextContent('org-missing');
  });

  it('OrgCombobox with onQueryChange reports the typed query and shows the given options unfiltered', () => {
    // Server mode: the parent fetches matches for the query and passes them in,
    // so local filtering would hide rows the server deliberately returned.
    const onQueryChange = vi.fn();
    render(
      <OrgCombobox
        options={orgs}
        value="org-1"
        onSelect={vi.fn()}
        onQueryChange={onQueryChange}
        label="Customer"
        testId="srv"
      />,
    );
    fireEvent.click(screen.getByTestId('srv-trigger'));
    fireEvent.change(screen.getByTestId('srv-search'), { target: { value: 'zen' } });

    expect(onQueryChange).toHaveBeenLastCalledWith('zen');
    // 'zen' matches only Zenith locally; every given option must still render.
    for (const o of orgs) {
      expect(screen.getByTestId(`srv-option-${o.id}`)).toBeInTheDocument();
    }
  });

  it('keeps the option the arrow keys reach in view', () => {
    render(<OrgCombobox options={orgs} value="org-1" onSelect={vi.fn()} label="Customer" testId="srv" />);
    fireEvent.click(screen.getByTestId('srv-trigger'));
    vi.mocked(scrollWithinNearest).mockClear();
    fireEvent.keyDown(screen.getByTestId('srv-search'), { key: 'ArrowDown' });
    expect(scrollWithinNearest).toHaveBeenLastCalledWith(screen.getByTestId('srv-list').children[1]);
  });

  it('does not scroll under the pointer, which would bring another entry to where the click goes', () => {
    render(<OrgCombobox options={orgs} value="org-1" onSelect={vi.fn()} label="Customer" testId="srv" />);
    fireEvent.click(screen.getByTestId('srv-trigger'));
    vi.mocked(scrollWithinNearest).mockClear();
    fireEvent.mouseEnter(screen.getByTestId('srv-option-org-3'));
    expect(screen.getByTestId('srv-search')).toHaveAttribute('aria-activedescendant', screen.getByTestId('srv-list').children[2]!.id);
    expect(scrollWithinNearest).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByTestId('srv-search'), { key: 'ArrowDown' });
    expect(scrollWithinNearest).toHaveBeenLastCalledWith(screen.getByTestId('srv-list').children[3]);
  });

  it('offers the next matches below the list while there are more, and the search keeps the focus', () => {
    const onMore = vi.fn();
    const props = { options: orgs, value: 'org-1', onSelect: vi.fn(), onQueryChange: vi.fn(), label: 'Customer', testId: 'srv' };
    const { rerender } = render(<OrgCombobox {...props} onMore={onMore} />);
    fireEvent.click(screen.getByTestId('srv-trigger'));
    fireEvent.click(screen.getByTestId('srv-more'));
    expect(onMore).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('srv-search')).toHaveFocus();
    rerender(<OrgCombobox {...props} />);
    expect(screen.queryByTestId('srv-more')).toBeNull();
  });

  it('searchPlaceholder replaces the default search text, for a list that is not organizations', () => {
    render(
      <OrgCombobox
        options={orgs}
        value="org-1"
        onSelect={vi.fn()}
        label="Partner"
        testId="partners"
        searchPlaceholder="Search partners…"
      />,
    );
    fireEvent.click(screen.getByTestId('partners-trigger'));
    const search = screen.getByTestId('partners-search');
    expect(search).toHaveAttribute('placeholder', 'Search partners…');
    expect(search).toHaveAttribute('aria-label', 'Search partners…');
  });
});

describe('OrgCombobox, leaving and opening again', () => {
  it('closes when the focus moves on, and stays open while it moves inside', () => {
    render(
      <>
        <OrgCombobox options={orgs} value="org-1" onSelect={vi.fn()} label="Customer" testId="orgbox" onQueryChange={vi.fn()} onMore={vi.fn()} />
        <button type="button">Next field</button>
      </>,
    );
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    act(() => screen.getByTestId('orgbox-more').focus());
    expect(screen.getByTestId('orgbox-popover')).toBeInTheDocument();
    act(() => screen.getByRole('button', { name: 'Next field' }).focus());
    expect(screen.queryByTestId('orgbox-popover')).not.toBeInTheDocument();
  });

  it.each(['orgbox-more', 'orgbox-retry', 'orgbox-list'])('closes only itself with Escape on %s, and not the window around it', (testId) => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="New quote">
        <OrgCombobox options={orgs} value="org-1" onSelect={vi.fn()} label="Customer" testId="orgbox" onQueryChange={vi.fn()} note="Failed" onRetry={vi.fn()} onMore={vi.fn()} />
      </Dialog>,
    );
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    act(() => screen.getByTestId(testId).focus());
    expect(screen.getByTestId(testId)).toHaveFocus();
    fireEvent.keyDown(screen.getByTestId(testId), { key: 'Escape' });
    expect(screen.queryByTestId('orgbox-popover')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('orgbox-trigger')).toHaveFocus();
  });

  it('makes no stop for Tab of the list itself', () => {
    setup();
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    expect(screen.getByTestId('orgbox-list')).toHaveAttribute('tabindex', '-1');
  });

  it('starts with the text that the parent kept', () => {
    const onQueryChange = vi.fn();
    render(<OrgCombobox options={orgs} value="org-1" onSelect={vi.fn()} label="Customer" testId="orgbox" onQueryChange={onQueryChange} initialQuery="bet" />);
    fireEvent.click(screen.getByTestId('orgbox-trigger'));
    expect(screen.getByTestId('orgbox-search')).toHaveValue('bet');
    expect(onQueryChange).toHaveBeenLastCalledWith('bet');
  });
});

describe('orgComboboxOptions', () => {
  it('sorts by name and leaves a present selection alone', () => {
    const out = orgComboboxOptions([{ id: 'b', name: 'Beta' }, { id: 'a', name: 'Acme' }], 'a', 'ignored');
    expect(out.map((o) => o.id)).toEqual(['a', 'b']);
  });

  it('prepends a missing selection so `value ∈ options` always holds', () => {
    // The All-orgs / cross-partner case: the store never loaded this org, and
    // without the prepend the trigger has nothing to render.
    const out = orgComboboxOptions([{ id: 'b', name: 'Beta' }], 'ghost', 'Ghost Co');
    expect(out[0]).toEqual({ id: 'ghost', name: 'Ghost Co' });
    expect(out.some((o) => o.id === 'ghost')).toBe(true);
  });

  it('narrows to {id, name} so callers need no cast to satisfy the option type', () => {
    // Both call sites previously hand-rolled this and ended in an `as` cast
    // fabricating a partial Organization. Mapping down is what removes it.
    const out = orgComboboxOptions([{ id: 'a', name: 'Acme', extra: 'dropped' } as never], 'a', 'x');
    expect(Object.keys(out[0]!).sort()).toEqual(['id', 'name']);
  });
});

describe('OrgCombobox: a second line', () => {
  const two: OrgComboboxOption[] = [{ id: 'u1', name: 'Sam Lee', detail: 'sam@example.com' }, { id: 'u2', name: 'No Mail' }];
  it('draws the detail on a line of its own in the list, and beside the name in the closed field', () => {
    render(<OrgCombobox options={two} value="u1" onSelect={vi.fn()} label="User" testId="box" />);
    expect(screen.getByTestId('box-trigger')).toHaveTextContent(/^Sam Lee \(sam@example\.com\)$/);
    expect(screen.getByTestId('box-trigger')).toHaveAttribute('title', 'Sam Lee (sam@example.com)');
    fireEvent.click(screen.getByTestId('box-trigger'));
    const option = screen.getByTestId('box-option-u1');
    expect([...option.children].map((line) => line.textContent)).toEqual(['Sam Lee', 'sam@example.com']);
    expect(screen.getByRole('option', { name: 'Sam Lee sam@example.com' })).toBeInTheDocument();
  });

  it('draws an entry without a detail as its name alone, which wraps and is its tooltip, too', () => {
    render(<OrgCombobox options={two} value="u2" onSelect={vi.fn()} label="User" testId="box" />);
    expect(screen.getByTestId('box-trigger')).toHaveTextContent(/^No Mail$/);
    fireEvent.click(screen.getByTestId('box-trigger'));
    const option = screen.getByTestId('box-option-u2');
    expect(option.children).toHaveLength(0);
    expect(option).toHaveClass('wrap-anywhere');
    expect(option).toHaveAttribute('title', 'No Mail');
  });
});
