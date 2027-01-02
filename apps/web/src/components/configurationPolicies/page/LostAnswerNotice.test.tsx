import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import LostAnswerNotice from './LostAnswerNotice';
import type { LostAnswer, LostAnswerState } from './useLostAnswer';

const lost = (state: LostAnswerState): LostAnswer => ({ state, retry: vi.fn(), readUntilKnown: vi.fn() });

describe('LostAnswerNotice', () => {
  it('its status region stands there, empty, before its text comes, and stays the same one', () => {
    const { rerender } = render(<LostAnswerNotice id="n" lost={lost(null)} />);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    expect(screen.queryByTestId('config-policy-not-known')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<LostAnswerNotice id="n" lost={lost('failed')} />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toHaveTextContent(/it is not known whether this was saved.*The check got no answer either/);
    expect(screen.getByTestId('config-policy-not-known-retry')).toBeEnabled();
    rerender(<LostAnswerNotice id="n" lost={lost(null)} />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toBeEmptyDOMElement();
  });
});
