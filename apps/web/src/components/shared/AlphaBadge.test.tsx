import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import AlphaBadge from './AlphaBadge';

// AlphaBadge is a deprecated shim kept for its existing callers: it now says
// "Beta", the one maturity label.
describe('AlphaBadge (Beta shim)', () => {
  it('says Beta by default, never Alpha', () => {
    render(<AlphaBadge />);
    const root = screen.getByTestId('alpha-badge-shim');
    expect(root.textContent).toBe('Beta');
    expect(root.textContent).not.toMatch(/alpha/i);
    expect(root.getAttribute('title')).toBe(
      'This feature is in beta. It works, but it may change, and it has not been tested on every configuration.',
    );
  });

  it('still honours the label and disclaimer props', () => {
    render(<AlphaBadge label="Early" disclaimer="Read the limits first." />);
    const root = screen.getByTestId('alpha-badge-shim');
    expect(root.textContent).toBe('Early');
    expect(root.getAttribute('title')).toBe('Read the limits first.');
  });

  it('banner variant keeps its layout and shows the caller disclaimer', () => {
    render(<AlphaBadge variant="banner" disclaimer="Only SQL Server 2016 and later." />);
    const root = screen.getByTestId('alpha-badge-shim');
    expect(root.getAttribute('data-variant')).toBe('banner');
    expect(root.textContent).toContain('Beta');
    expect(root.textContent).toContain('Only SQL Server 2016 and later.');
  });
});
