import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import SsoTestResult from './SsoTestResult';

describe('SsoTestResult', () => {
  it('has one status region that stays from before the test to its result', () => {
    const { rerender } = render(<SsoTestResult test={null} />);
    const region = screen.getByRole('status');
    expect(region).toBeEmptyDOMElement();
    rerender(<SsoTestResult test={{ issuer: null, answer: null }} />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).not.toBeEmptyDOMElement();
    rerender(<SsoTestResult test={{ issuer: 'https://id.example.com', answer: { success: false, error: 'No answer' } }} />);
    expect(screen.getByRole('status')).toBe(region);
    expect(region).toContainElement(screen.getByTestId('sso-test-result'));
    expect(region).toHaveTextContent('No answer');
  });
});
