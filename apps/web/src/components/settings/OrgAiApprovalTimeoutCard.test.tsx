import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import OrgAiApprovalTimeoutCard from './OrgAiApprovalTimeoutCard';

describe('OrgAiApprovalTimeoutCard', () => {
  it('shows the inherit label with the resolved partner value and source', () => {
    render(
      <OrgAiApprovalTimeoutCard
        effective={{ minutes: 30, source: 'partner', inheritedMinutes: 30, inheritedSource: 'partner' }}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByTestId('org-ai-approval-timeout-select')).toHaveTextContent(/30 minutes/i);
    expect(screen.getByTestId('org-ai-approval-timeout-select')).toHaveTextContent(/partner/i);
  });

  it('shows the product-default source when nothing is set anywhere', () => {
    render(
      <OrgAiApprovalTimeoutCard
        effective={{ minutes: 5, source: 'default', inheritedMinutes: 5, inheritedSource: 'default' }}
        onSave={vi.fn()}
      />,
    );

    expect(screen.getByTestId('org-ai-approval-timeout-select')).toHaveTextContent(/5 minutes/i);
    expect(screen.getByTestId('org-ai-approval-timeout-select')).toHaveTextContent(/default/i);
  });

  it('choosing 30 and saving calls onSave with interactiveTimeoutMinutes: 30', () => {
    const onSave = vi.fn();
    render(
      <OrgAiApprovalTimeoutCard
        effective={{ minutes: 5, source: 'default', inheritedMinutes: 5, inheritedSource: 'default' }}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByTestId('org-ai-approval-timeout-select'), { target: { value: '30' } });
    fireEvent.click(screen.getByTestId('org-ai-approval-timeout-save'));

    expect(onSave).toHaveBeenCalledWith({ interactiveTimeoutMinutes: 30 });
  });

  it('choosing Inherit after an org override was set sends null (clears the key)', () => {
    const onSave = vi.fn();
    render(
      <OrgAiApprovalTimeoutCard
        initialData={{ interactiveTimeoutMinutes: 15 }}
        effective={{ minutes: 15, source: 'org', inheritedMinutes: 5, inheritedSource: 'default' }}
        onSave={onSave}
      />,
    );

    // Starts on the org's own 15-minute value, not inherit.
    expect((screen.getByTestId('org-ai-approval-timeout-select') as HTMLSelectElement).value).toBe('15');

    fireEvent.change(screen.getByTestId('org-ai-approval-timeout-select'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('org-ai-approval-timeout-save'));

    expect(onSave).toHaveBeenCalledWith({ interactiveTimeoutMinutes: null });
  });

  it('keeps a choice made while an earlier one was saved', () => {
    const effective = { minutes: 5, source: 'default', inheritedMinutes: 5, inheritedSource: 'default' } as const;
    const { rerender } = render(<OrgAiApprovalTimeoutCard effective={effective} onSave={vi.fn()} />);
    const select = screen.getByTestId('org-ai-approval-timeout-select') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '30' } });
    fireEvent.click(screen.getByTestId('org-ai-approval-timeout-save'));
    fireEvent.change(select, { target: { value: '45' } });
    rerender(<OrgAiApprovalTimeoutCard initialData={{ interactiveTimeoutMinutes: 30 }} effective={effective} onSave={vi.fn()} />);
    expect(select.value).toBe('45');
    expect(screen.getByTestId('org-ai-approval-timeout-save')).toBeEnabled();
  });

  it('Save does nothing when nothing changed from the org value', () => {
    const onSave = vi.fn();
    render(
      <OrgAiApprovalTimeoutCard
        initialData={{ interactiveTimeoutMinutes: 20 }}
        effective={{ minutes: 20, source: 'org', inheritedMinutes: 5, inheritedSource: 'default' }}
        onSave={onSave}
      />,
    );

    const save = screen.getByTestId('org-ai-approval-timeout-save');
    expect(save).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('Save keeps the focus when the saved value arrives', () => {
    const effective = { minutes: 20, source: 'org', inheritedMinutes: 5, inheritedSource: 'default' } as const;
    const { rerender } = render(<OrgAiApprovalTimeoutCard initialData={{ interactiveTimeoutMinutes: 20 }} effective={effective} onSave={vi.fn()} />);
    fireEvent.change(screen.getByTestId('org-ai-approval-timeout-select'), { target: { value: '30' } });
    const save = screen.getByTestId('org-ai-approval-timeout-save');
    save.focus();
    fireEvent.click(save);
    rerender(<OrgAiApprovalTimeoutCard initialData={{ interactiveTimeoutMinutes: 30 }} effective={effective} onSave={vi.fn()} />);
    // A disabled button gives the focus away in a browser.
    expect(save).toBeEnabled();
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(save).toHaveFocus();
  });

  it('hides the inherited value/source when effective has not resolved yet', () => {
    render(<OrgAiApprovalTimeoutCard effective={null} onSave={vi.fn()} />);

    expect(screen.getByTestId('org-ai-approval-timeout-select')).not.toHaveTextContent(/partner/i);
  });

  it('tells the page when a choice is unsaved, and when it was put back', () => {
    const onDirty = vi.fn();
    render(<OrgAiApprovalTimeoutCard effective={null} onSave={vi.fn()} onDirty={onDirty} />);
    const select = screen.getByTestId('org-ai-approval-timeout-select');
    fireEvent.change(select, { target: { value: '30' } });
    expect(onDirty.mock.calls).toEqual([[true]]);
    fireEvent.change(select, { target: { value: '' } });
    expect(onDirty.mock.calls).toEqual([[true], [false]]);
  });
});
