import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TicketFocusStrip } from './TicketFocusStrip';

describe('TicketFocusStrip at the end of the list', () => {
  it.each([
    ['Next', 'ticket-focus-next', { canNext: false, nextStop: 'This is the last ticket on this page' }],
    ['Previous', 'ticket-focus-prev', { canPrevious: false, previousStop: 'This is the last ticket on this page' }],
  ])('%s keeps the focus and its reason, and does nothing', (_name, testId, end) => {
    const step = vi.fn();
    const strip = (props: object) => (
      <TicketFocusStrip tabLabel="Open" position={null} onBack={vi.fn()} onPrevious={step} onNext={step} canPrevious canNext {...props} />
    );
    const { rerender } = render(strip({}));
    const button = screen.getByTestId(testId);
    button.focus();
    fireEvent.click(button);
    expect(step).toHaveBeenCalledTimes(1);

    rerender(strip(end));
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('title', 'This is the last ticket on this page');
    fireEvent.click(button);
    expect(step).toHaveBeenCalledTimes(1);
  });
});
