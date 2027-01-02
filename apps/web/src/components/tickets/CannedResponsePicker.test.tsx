import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import CannedResponsePicker from './CannedResponsePicker';
import type { CannedResponse } from '../../lib/ticketResponseTemplatesApi';

function tpl(over: Partial<CannedResponse> = {}): CannedResponse {
  return { id: '1', name: 'Greeting', body: 'Hi {{requester_name}}', category: null, sortOrder: 0, isActive: true, ...over };
}

describe('CannedResponsePicker', () => {
  it('renders nothing when there are no templates', () => {
    const { container } = render(<CannedResponsePicker templates={[]} vars={{}} onInsert={() => {}} />);
    expect(container.firstChild).toBeNull();
  });

  it('inserts the selected template with variables substituted', () => {
    const onInsert = vi.fn();
    render(<CannedResponsePicker templates={[tpl()]} vars={{ requester_name: 'Ada' }} onInsert={onInsert} />);
    fireEvent.click(screen.getByTestId('canned-picker-button'));
    fireEvent.click(screen.getByTestId('canned-picker-option-1'));
    expect(onInsert).toHaveBeenCalledWith('Hi Ada');
  });

  it('renders unknown variables as empty (no raw token leak)', () => {
    const onInsert = vi.fn();
    render(<CannedResponsePicker templates={[tpl({ body: 'Hi {{requester_name}} {{missing}}' })]} vars={{}} onInsert={onInsert} />);
    fireEvent.click(screen.getByTestId('canned-picker-button'));
    fireEvent.click(screen.getByTestId('canned-picker-option-1'));
    expect(onInsert).toHaveBeenCalledWith('Hi  ');
  });

  it('closes the menu after selecting', () => {
    render(<CannedResponsePicker templates={[tpl()]} vars={{}} onInsert={() => {}} />);
    fireEvent.click(screen.getByTestId('canned-picker-button'));
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.click(screen.getByTestId('canned-picker-option-1'));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('CannedResponsePicker — by keyboard', () => {
  const two = [tpl({ id: '1', name: 'Greeting' }), tpl({ id: '2', name: 'Closing', category: 'End' })];

  it('is a menu: named, one item for each response, arrows move, Escape closes and goes back to the button', () => {
    render(<CannedResponsePicker templates={two} vars={{}} onInsert={() => {}} />);
    const button = screen.getByRole('button', { name: 'Canned response' });
    fireEvent.click(button);
    const menu = screen.getByRole('menu', { name: 'Canned response' });
    const items = screen.getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['Greeting', 'End · Closing']);
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(button).toHaveFocus();
  });

  it('opens nothing while the composer cannot take text', () => {
    render(<CannedResponsePicker templates={two} vars={{}} onInsert={() => {}} disabled />);
    const button = screen.getByRole('button', { name: 'Canned response' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
