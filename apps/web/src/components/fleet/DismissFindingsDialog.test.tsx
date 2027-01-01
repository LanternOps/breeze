// One rule for one finding and for many: a reason, in the same field with the same words (#14905).
import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import DismissFindingsDialog from './DismissFindingsDialog';

const open = (props: Partial<Parameters<typeof DismissFindingsDialog>[0]> = {}) => {
  const onConfirm = vi.fn();
  render(<DismissFindingsDialog count={50} gone={0} severalOrganizations={false} running={false} onConfirm={onConfirm} onClose={() => {}} {...props} />);
  return onConfirm;
};
const field = () => screen.getByRole('textbox', { name: 'Why are you dismissing this? (required)' });
const confirm = () => screen.getByTestId('findings-dismiss-confirm');

describe('DismissFindingsDialog', () => {
  it('asks for a reason, and dismisses nothing without one', () => {
    const onConfirm = open();
    expect(field()).toBeRequired();
    expect(confirm()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirm());
    fireEvent.change(field(), { target: { value: '   ' } });
    fireEvent.click(confirm());
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('dismisses with the reason', () => {
    const onConfirm = open();
    fireEvent.change(field(), { target: { value: '  known noise ' } });
    expect(confirm()).toHaveAttribute('aria-disabled', 'false');
    fireEvent.click(confirm());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('known noise');
  });

  it('asks for it across organizations too, and says that each of them gets it', () => {
    const onConfirm = open({ severalOrganizations: true });
    expect(field()).toHaveAccessibleDescription(/belong to several organizations.*Do not name a customer/);
    fireEvent.click(confirm());
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.change(field(), { target: { value: 'tracked elsewhere' } });
    fireEvent.click(confirm());
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith('tracked elsewhere');
  });
});
