import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: fetchWithAuthMock }));

import RingAppRulesSection, { type RingAppRule } from './RingAppRulesSection';

const onSubmit = vi.fn();

function InForm({ initial = [] }: { initial?: RingAppRule[] }) {
  const [rules, setRules] = useState(initial);
  return (
    <form onSubmit={(event) => { event.preventDefault(); onSubmit(rules); }}>
      <RingAppRulesSection rules={rules} onChange={setRules} />
      <button type="submit">Save ring</button>
    </form>
  );
}

const addButton = () => screen.getByTestId('app-rules-add');
const manual = () => screen.getByTestId('app-rules-manual-id');

beforeEach(() => {
  onSubmit.mockReset();
  fetchWithAuthMock.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({
      data: [{ source: 'third_party', packageId: 'Mozilla.Firefox', vendor: 'Mozilla', displayName: 'Firefox', inCatalog: true }],
    }),
  });
});

describe('adding an application with Enter', () => {
  it('adds the typed package, does not save the ring, and goes on at the add button', async () => {
    const user = userEvent.setup();
    render(<InForm />);
    await user.click(addButton());
    await user.click(manual());
    await user.keyboard('  Vendor.App {Enter}');

    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('app-rule-action-third_party|vendor.app')).toHaveValue('block');
    expect(addButton()).toHaveFocus();
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Rule added for Vendor.App. Save the ring to apply it.');
    await user.click(screen.getByRole('button', { name: 'Remove rule for Vendor.App' }));
    expect(status).toBeEmptyDOMElement();
  });

  it('adds nothing and saves nothing from an empty field', async () => {
    const user = userEvent.setup();
    render(<InForm />);
    await user.click(addButton());
    await user.click(manual());
    await user.keyboard('   {Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByTestId(/^app-rule-action-/)).toBeNull();
    expect(manual()).toHaveFocus();
  });

  it('says that the application has a rule already, and keeps the text', async () => {
    const user = userEvent.setup();
    render(<InForm initial={[{ source: 'third_party', packageId: 'Vendor.App', action: 'block' }]} />);
    const status = screen.getByRole('status');
    await user.click(addButton());
    await user.click(manual());
    await user.keyboard('vendor.app{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getAllByTestId(/^app-rule-action-/)).toHaveLength(1);
    expect(status).toHaveTextContent('vendor.app already has a rule.');
    expect(manual()).toHaveFocus();
    expect(manual()).toHaveValue('vendor.app');
    await user.keyboard('2');
    expect(status).toBeEmptyDOMElement();
  });

  it('searches from the search field and does not save', async () => {
    const user = userEvent.setup();
    render(<InForm />);
    await user.click(addButton());
    await user.keyboard('fire{Enter}');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByTestId('app-rules-search')).toHaveFocus();
    await user.click(await screen.findByTestId('app-option-third_party-Mozilla.Firefox'));
    expect(screen.getByRole('status')).toHaveTextContent('Rule added for Firefox. Save the ring to apply it.');
    expect(addButton()).toHaveFocus();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])('leaves a text being composed alone (%j)', async (how) => {
    const user = userEvent.setup();
    render(<InForm />);
    await user.click(addButton());
    await user.click(manual());
    await user.keyboard('Vendor');
    fireEvent.keyDown(manual(), { key: 'Enter', ...how });
    expect(screen.queryByTestId(/^app-rule-action-/)).toBeNull();
  });

  it('an Enter that is held does not open the picker again', async () => {
    render(<InForm />);
    expect(fireEvent.keyDown(addButton(), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(addButton(), { key: 'Enter' })).toBe(true);
  });

  it('goes back to the add button after Cancel', async () => {
    const user = userEvent.setup();
    render(<InForm />);
    expect(addButton()).not.toHaveFocus();
    await user.click(addButton());
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(addButton()).toHaveFocus();
  });
});
