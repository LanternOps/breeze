import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';
import { Drawer } from './Drawer';
import { OrgChoice, SHORT_LIST, type OrgChoiceProps } from './OrgChoice';

const NORTH = 'Association of Independent Municipal Waterworks, Northern Region';
const SOUTH = 'Association of Independent Municipal Waterworks, Southern Region';
const orgs = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `org-${i}`, name: `Customer ${String(i).padStart(3, '0')}` }));
const FEW = orgs(SHORT_LIST), MANY = [...orgs(198), { id: 'north', name: NORTH }, { id: 'south', name: SOUTH }];

const base = { label: 'Organization', id: 'org', unchosen: 'Choose an organization', value: '', onChange: () => {} };
const choice = (props: Partial<OrgChoiceProps> = {}) => <OrgChoice {...base} options={MANY} {...props} />;
const field = () => screen.getByLabelText('Organization');
const names = () => screen.getAllByRole('option').map((option) => option.textContent);

afterEach(() => vi.unstubAllGlobals());

describe.each([['the browser\'s own choice', FEW, 'SELECT'], ['the choice with a search', MANY, 'BUTTON']] as const)('OrgChoice as %s', (_, options, tag) => {
  it('is the field that the label names, and says that none is chosen', () => {
    render(choice({ options }));
    expect(field().tagName).toBe(tag);
    expect(field()).toHaveAttribute('id', 'org');
    expect(field()).toHaveTextContent('Choose an organization');
    expect(screen.queryByTestId('org-popover')).toBeNull();
  });

  it('tells that it is wrong, and by what', () => {
    const { rerender } = render(choice({ options }));
    expect(field()).not.toHaveAttribute('aria-invalid');
    rerender(<>{choice({ options, invalid: true, describedBy: 'org-error' })}<p id="org-error">Choose the organization first.</p></>);
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(field()).toHaveAccessibleDescription('Choose the organization first.');
  });

  it('takes the focus when Save is refused', () => {
    const fieldRef = createRef<HTMLElement>();
    render(choice({ options, fieldRef }));
    act(() => fieldRef.current!.focus());
    expect(field()).toHaveFocus();
  });

  it('can be locked', () => {
    render(choice({ options, disabled: true }));
    expect(field()).toBeDisabled();
  });

  it('names one that is chosen and not in the list', () => {
    const { rerender } = render(choice({ options, value: 'gone', chosenName: 'Former customer' }));
    expect(screen.getByText('Former customer')).toBeInTheDocument();
    // The one that leaves the list while it is chosen keeps the name it had.
    rerender(choice({ options, value: 'org-3' }));
    rerender(choice({ options: options.filter(({ id }) => id !== 'org-3'), value: 'org-3' }));
    expect(screen.getByText('Customer 003')).toBeInTheDocument();
  });

  it.each([['has no name', undefined], ['is named by its id', 'gone']])('shows no id when one that is not in the list %s', (_case, chosenName) => {
    render(choice({ options, value: 'gone', chosenName }));
    expect(field()).toHaveTextContent('Unknown organization');
    expect(screen.queryByText(/gone/)).toBeNull();
  });
});

describe('OrgChoice', () => {
  it('has a search from the eleventh organization on', () => {
    const { rerender } = render(choice({ options: orgs(10) }));
    expect(field().tagName).toBe('SELECT');
    rerender(choice({ options: orgs(11) }));
    expect(field().tagName).toBe('BUTTON');
  });

  it('keeps the focus when the list arrives late and brings the search', () => {
    const { rerender } = render(choice({ options: [] }));
    act(() => field().focus());
    rerender(choice());
    expect(field().tagName).toBe('BUTTON');
    expect(field()).toHaveFocus();
  });

  it('does not take the focus when the list arrives and the person is elsewhere', () => {
    const { rerender } = render(choice({ options: [] }));
    rerender(choice());
    expect(document.body).toHaveFocus();
  });

  it('reads out the label together with the chosen organization', () => {
    render(choice({ value: 'south' }));
    expect(screen.getByRole('button', { name: `Organization ${SOUTH}` })).toBe(field());
  });

  it('finds one by words from anywhere in its name, in a list that is longer than it shows', () => {
    const onChange = vi.fn();
    render(choice({ onChange }));
    fireEvent.click(field());
    expect(screen.getByTestId('org-cap-note')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('org-search'), { target: { value: 'waterworks south' } });
    expect(names()).toEqual([SOUTH]);
    fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('south');
    expect(field()).toHaveFocus();
  });

  it.each([['few', FEW], ['many', MANY]])('offers "All organizations" above %s', (_, options) => {
    const onChange = vi.fn();
    render(choice({ options, first: { id: '', name: 'All organizations' }, value: 'org-3', onChange }));
    if (field().tagName === 'BUTTON') {
      fireEvent.click(field());
      fireEvent.click(screen.getByTestId('org-option-'));
    } else {
      expect(names()[0]).toBe('All organizations');
      fireEvent.change(field(), { target: { value: '' } });
    }
    expect(onChange).toHaveBeenCalledWith('');
  });

  it.each([['few', orgs(2)], ['many', orgs(12)]])('tells two of one name apart among %s', (_, options) => {
    render(choice({ options: [...options, { id: 'a', name: 'Main', detail: 'Harbour' }, { id: 'b', name: 'Main', detail: 'Airport' }] }));
    if (field().tagName === 'BUTTON') {
      fireEvent.click(field());
      fireEvent.change(screen.getByTestId('org-search'), { target: { value: 'airport main' } });
      expect(names()).toEqual(['Main Airport']);
    } else {
      expect(names()).toEqual(expect.arrayContaining(['Main (Harbour)', 'Main (Airport)']));
    }
  });

  describe('two organizations of one name', () => {
    const TWINS = [
      { id: 'a', name: 'Main', billingAddressLine1: '1 Quay', billingAddressCity: 'Harbour' },
      { id: 'b', name: 'main ', billingAddressLine1: '2 Gate', billingAddressCity: 'Airport' },
      { id: 'c', name: 'Alone', billingAddressCity: 'Harbour' },
    ];

    it.each([['few', orgs(2)], ['many', orgs(12)]])('are told apart by the city among %s, and no other gets one', (_, options) => {
      render(choice({ options: [...options, ...TWINS] }));
      if (field().tagName === 'BUTTON') {
        fireEvent.click(field());
        fireEvent.change(screen.getByTestId('org-search'), { target: { value: 'harbour' } });
        expect(names()).toEqual(['Main Harbour']);
      } else {
        expect(names()).toEqual(expect.arrayContaining(['Main (Harbour)', 'main  (Airport)', 'Alone']));
      }
    });

    it('in one city are told apart by the address', () => {
      render(choice({ options: [TWINS[0]!, { ...TWINS[1]!, billingAddressCity: 'Harbour' }], unchosen: undefined }));
      expect(names().slice(1)).toEqual(['Main (1 Quay · Harbour)', 'main  (2 Gate · Harbour)']);
    });

    it('get no line that says the same, or nothing', () => {
      const same = { name: 'Main', billingAddressCity: 'Harbour' };
      render(choice({ options: [{ id: 'a', ...same }, { id: 'b', ...same }, { id: 'c', name: 'Main', billingAddressCity: null }] }));
      expect(names().slice(1)).toEqual(['Main', 'Main', 'Main']);
    });
  });

  // 'south' stands past the end of what is shown.
  it.each(['org-7', 'south'])('opens at the one that is chosen (%s), and Enter keeps it and is no change', (value) => {
    const onChange = vi.fn();
    render(choice({ value, onChange }));
    fireEvent.keyDown(field(), { key: 'Enter' });
    const option = screen.getByTestId(`org-option-${value}`);
    expect(option.closest('li')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'Enter' });
    fireEvent.click(field());
    fireEvent.click(screen.getByTestId(`org-option-${value}`));
    expect(screen.queryByTestId('org-popover')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('shows the chosen one first when it stands past the cap, once, and only while nothing is searched', () => {
    render(choice({ value: 'south', first: { id: '', name: 'All organizations' } }));
    fireEvent.click(field());
    expect(names()).toHaveLength(50);
    expect(names().slice(0, 3)).toEqual([SOUTH, 'All organizations', 'Customer 000']);
    expect(screen.getByTestId('org-option-south')).toHaveClass('font-medium');
    fireEvent.change(screen.getByTestId('org-search'), { target: { value: 'waterworks' } });
    expect(names()).toEqual([NORTH, SOUTH]);
  });

  it('does not send the form around it', () => {
    const onSubmit = vi.fn((event) => event.preventDefault());
    render(<form onSubmit={onSubmit}>{choice()}<button type="submit">Save</button></form>);
    fireEvent.click(field());
    fireEvent.change(screen.getByTestId('org-search'), { target: { value: 'nobody' } });
    // false: the key was taken, so the browser does not send the form by it.
    expect(fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'Enter' })).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([
    ['window', (onClose: () => void) => <Dialog open onClose={onClose} title="New record">{choice()}</Dialog>],
    ['drawer', (onClose: () => void) => <Drawer open onClose={onClose} title="New record">{choice()}</Drawer>],
  ])('closes its list with Escape, and not the %s around it', (_, around) => {
    const onClose = vi.fn();
    render(around(onClose));
    fireEvent.click(field());
    // Part of the window for its focus trap and for a screen reader.
    expect(screen.getByRole('dialog')).toContainElement(screen.getByTestId('org-popover'));
    // A press on the note takes no focus out of the search box.
    expect(fireEvent.mouseDown(screen.getByTestId('org-cap-note'))).toBe(false);
    fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'Escape' });
    expect(screen.queryByTestId('org-popover')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(field()).toHaveFocus();
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('draws the list in the top layer, above whatever lies over the page', () => {
    const showPopover = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'showPopover', { configurable: true, value: showPopover });
    try {
      render(choice());
      fireEvent.click(field());
      expect(showPopover).toHaveBeenCalledTimes(1);
      const list = screen.getByTestId('org-popover');
      expect(showPopover.mock.contexts[0]).toBe(list);
      // Not 'auto': a press elsewhere closes it here, and Escape must not reach two places.
      expect((list as { popover?: string }).popover).toBe('manual');
    } finally {
      delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
    }
  });

  describe('the place of the list', () => {
    const box = (top: number) => ({ top, bottom: top + 40, left: 16, right: 344, width: 328, height: 40, x: 16, y: top, toJSON: () => ({}) });
    function open({ fieldTop, seen }: { fieldTop: number; seen: { offsetTop: number; height: number } }) {
      vi.stubGlobal('innerWidth', 360);
      vi.stubGlobal('innerHeight', 740);
      vi.stubGlobal('visualViewport', Object.assign(new EventTarget(), seen));
      const high = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(340);
      const rect = vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect').mockReturnValue(box(fieldTop));
      render(choice());
      fireEvent.click(field());
      const { top, maxHeight, width } = screen.getByTestId('org-popover').style;
      high.mockRestore();
      rect.mockRestore();
      return { top: parseFloat(top), bottom: parseFloat(top) + parseFloat(maxHeight), width: parseFloat(width) };
    }

    it('is under the field, and above it near the lower edge', () => {
      expect(open({ fieldTop: 100, seen: { offsetTop: 0, height: 740 } })).toEqual({ top: 144, bottom: 484, width: 328 });
    });

    it('is above the field near the lower edge', () => {
      expect(open({ fieldTop: 680, seen: { offsetTop: 0, height: 740 } })).toEqual({ top: 336, bottom: 676, width: 328 });
    });

    it.each([0, 100, 300, 420, 680])('stays above the keyboard of a phone, with the field at %i', (fieldTop) => {
      const list = open({ fieldTop, seen: { offsetTop: 40, height: 400 } });
      expect(list.top).toBeGreaterThanOrEqual(44);
      expect(list.bottom).toBeLessThanOrEqual(436);
      expect(list.bottom - list.top).toBeGreaterThanOrEqual(220);
    });
  });

  it('keeps the search box where it is while one types, until the window changes or the list gets longer', () => {
    vi.stubGlobal('innerWidth', 360);
    vi.stubGlobal('innerHeight', 740);
    vi.stubGlobal('visualViewport', undefined);
    let asked = 340;
    const high = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => asked);
    const rect = vi.spyOn(HTMLButtonElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ top: 680, bottom: 720, left: 16, right: 344, width: 328, height: 40, x: 16, y: 680, toJSON: () => ({}) });
    try {
      render(choice());
      fireEvent.click(field());
      const list = screen.getByTestId('org-popover'), search = screen.getByTestId('org-search');
      expect(list.style.top).toBe('336px');
      asked = 80;
      fireEvent.change(search, { target: { value: 'southern' } });
      expect(list.style.top).toBe('336px');
      asked = 340;
      fireEvent.change(search, { target: { value: '' } });
      expect(list.style.top).toBe('336px');
      asked = 400;
      fireEvent.change(search, { target: { value: 'customer' } });
      expect(list.style.top).toBe('276px');
      asked = 80;
      fireEvent.change(search, { target: { value: 'southern' } });
      expect(list.style.top).toBe('276px');
      fireEvent(window, new Event('resize'));
      expect(list.style.top).toBe('596px');
    } finally {
      high.mockRestore();
      rect.mockRestore();
    }
  });

  it('wraps a long name in the list and in the closed field of a form', () => {
    function Form() {
      const [value, setValue] = useState('');
      return choice({ value, onChange: setValue });
    }
    render(<Form />);
    fireEvent.click(field());
    fireEvent.change(screen.getByTestId('org-search'), { target: { value: 'southern' } });
    expect(screen.getByTestId('org-option-south')).toHaveClass('wrap-anywhere');
    fireEvent.click(screen.getByTestId('org-option-south'));
    expect(screen.getByText(SOUTH)).toHaveClass('wrap-anywhere');
  });
});

describe('OrgChoice under the hand', () => {
  it('chooses nobody by Enter twice, or by Enter that is held', () => {
    const onChange = vi.fn();
    render(choice({ onChange }));
    fireEvent.keyDown(field(), { key: 'Enter' });
    fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'Enter', repeat: true });
    fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    // The first arrow goes to the first one.
    fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('org-0');
  });

  it('opens with the letter that is typed on the closed field, and leaves shortcuts alone', () => {
    const onChange = vi.fn();
    render(choice({ onChange }));
    for (const key of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { repeat: true }]) {
      expect(fireEvent.keyDown(field(), { key: 's', ...key })).toBe(true);
    }
    expect(fireEvent.keyDown(field(), { key: 'Tab' })).toBe(true);
    expect(screen.queryByTestId('org-popover')).toBeNull();
    // false: taken here, so the browser does not type it a second time.
    expect(fireEvent.keyDown(field(), { key: 'S' })).toBe(false);
    expect(screen.getByTestId('org-search')).toHaveFocus();
    expect(screen.getByTestId('org-search')).toHaveValue('S');
    expect(screen.getByTestId<HTMLInputElement>('org-search').selectionStart).toBe(1);
    expect(names()[0]).toContain('Customer');
    fireEvent.change(screen.getByTestId('org-search'), { target: { value: 'South' } });
    fireEvent.keyDown(screen.getByTestId('org-search'), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('south');
    // The letter is not kept for the next time.
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(screen.getByTestId('org-search')).toHaveValue('');
  });

  it('closes by a press on the open field, which leaves the focus in the search box until then', () => {
    render(choice());
    const closed = field();
    expect(fireEvent.mouseDown(closed)).toBe(true);
    fireEvent.click(closed);
    // false: Safari would otherwise give the focus to the window around, and the list would close too early.
    expect(fireEvent.mouseDown(closed)).toBe(false);
    fireEvent.click(closed);
    expect(screen.queryByTestId('org-popover')).toBeNull();
    expect(field()).toHaveFocus();
  });

  it('opens nothing by a press on the label, which puts the focus on the field', () => {
    render(choice());
    fireEvent.click(screen.getByText('Organization', { selector: 'label' }));
    expect(field()).toHaveFocus();
    expect(screen.queryByTestId('org-popover')).toBeNull();
  });

  it('swallows the second half of a double click on an entry', () => {
    const under = vi.fn();
    render(<>{choice()}<button type="button" onClick={under}>Save</button></>);
    fireEvent.click(field());
    fireEvent.click(screen.getByTestId('org-option-org-3'), { detail: 1 });
    fireEvent.click(screen.getByText('Save'), { detail: 2 });
    expect(under).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Save'), { detail: 1 });
    expect(under).toHaveBeenCalledTimes(1);
  });

  it('keeps the closed field one row with its arrow in every place', () => {
    render(choice({ value: 'south', className: 'mt-1 w-full rounded-md border px-2 py-1.5' }));
    expect(field()).toHaveClass('inline-flex');
  });
});
