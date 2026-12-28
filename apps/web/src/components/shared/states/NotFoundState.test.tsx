import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '../../../lib/i18n';
import { NotFoundState } from './NotFoundState';

describe('NotFoundState', () => {
  it('names the object and links to its home list', () => {
    render(<NotFoundState object="site" homeHref="/sites" />);
    expect(screen.getByRole('heading')).toHaveTextContent('This site was not found');
    expect(screen.getByRole('link')).toHaveAttribute('href', '/sites');
    expect(screen.getByTestId('not-found-state')).toHaveAttribute('role', 'alert');
  });

  it('shows the detail when the page has one, in place of the general sentence', () => {
    const { rerender } = render(<NotFoundState object="organization" homeHref="/organizations" />);
    expect(screen.getByText(/may have been deleted/)).toBeInTheDocument();
    rerender(<NotFoundState object="organization" homeHref="/organizations" detail={<p>It was archived.</p>} testId="nf" />);
    expect(screen.getByTestId('nf')).toHaveTextContent('It was archived.');
    expect(screen.queryByText(/may have been deleted/)).toBeNull();
  });

  it('offers no retry', () => {
    render(<NotFoundState object="site" homeHref="/sites" />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
