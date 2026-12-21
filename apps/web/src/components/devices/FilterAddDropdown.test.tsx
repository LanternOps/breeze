import '@/lib/i18n';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FilterAddDropdown } from './FilterAddDropdown';

describe('FilterAddDropdown Escape', () => {
  it('closes on Escape from the search box, refocuses the trigger, and does not leak the key to ancestors', async () => {
    const parentKeyDown = vi.fn();
    const user = userEvent.setup();
    render(
      <div onKeyDown={parentKeyDown}>
        <FilterAddDropdown onSelect={() => {}} />
      </div>,
    );

    await user.click(screen.getByTestId('filter-add-button'));
    const search = screen.getByTestId('filter-add-search');
    await user.type(search, 'os');
    expect(search).toHaveFocus();
    parentKeyDown.mockClear();

    await user.keyboard('{Escape}');

    expect(screen.queryByTestId('filter-add-search')).toBeNull();
    expect(screen.getByTestId('filter-add-button')).toHaveFocus();
    expect(parentKeyDown.mock.calls.filter(([e]) => e.key === 'Escape')).toHaveLength(0);
  });
});
