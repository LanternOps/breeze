import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IssuedRecoveryCodes } from '../settings/MFASettings';
import { useAuthStore } from '@/stores/auth';

describe('a printed sheet of recovery codes', () => {
  afterEach(() => { vi.useRealTimers(); useAuthStore.setState({ user: null }); });

  it('says on paper which product and account the codes open, and the day', () => {
    vi.useFakeTimers({ now: new Date('2026-10-14T12:00:00Z'), toFake: ['Date'] });
    useAuthStore.setState({ user: { id: 'u-1', email: 'technician@example.com', name: 'A' } as never });
    render(<IssuedRecoveryCodes codes={['ABCD-1000']} onDone={() => {}} />);
    const paper = screen.getByTestId('recovery-codes-on-paper');
    expect(paper).toHaveTextContent('Breeze account: technician@example.com');
    expect(paper).toHaveTextContent('Created on 10/14/2026');
    expect(paper).toHaveClass('hidden', 'print:block');
  });
});
