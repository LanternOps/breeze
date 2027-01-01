import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import PasswordStrength from './PasswordStrength';

const ticked = () => screen.getAllByRole('listitem').filter((item) => item.textContent!.includes('✓')).map((item) => item.textContent!.replace('✓', ''));
const ALL = ['8 to 128 characters', 'Contains a lowercase letter', 'Contains an uppercase letter', 'Contains a number'];

describe('PasswordStrength', () => {
  it('leaves the capital letter open for a password that the server refuses for it, and calls it weak', () => {
    render(<PasswordStrength password="password1!" />);
    expect(ticked()).toEqual(ALL.filter((rule) => !rule.includes('uppercase')));
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuetext', 'Weak');
  });

  it('ticks everything for a password that the server takes, without asking for a symbol', () => {
    render(<PasswordStrength password="Password1" />);
    expect(ticked()).toEqual(ALL);
    expect(screen.queryByText(/symbol/)).toBeNull();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuetext', 'Good');
  });

  it('rates a longer password with a symbol higher', () => {
    render(<PasswordStrength password="Password1!longer" />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuetext', 'Strong');
  });

  it('calls a password weak that is too long for the server', () => {
    render(<PasswordStrength password={`Aa1!${'x'.repeat(125)}`} />);
    expect(ticked()).toEqual(ALL.slice(1));
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuetext', 'Weak');
  });
});
