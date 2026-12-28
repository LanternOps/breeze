import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SiteScope } from '@/hooks/useSiteFromHash';
import SiteScopeChip from './SiteScopeChip';

const site = { id: 's1', name: 'Berlin HQ', orgId: 'o1' };

function setup(scope: SiteScope) {
  const onRemove = vi.fn();
  const onRetry = vi.fn();
  render(<SiteScopeChip scope={scope} onRemove={onRemove} onRetry={onRetry} />);
  return { onRemove, onRetry };
}

describe('SiteScopeChip', () => {
  it('shows Site: <name> with a remove button', () => {
    const { onRemove } = setup({ status: 'resolved', siteId: 's1', site });
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Site: Berlin HQ');
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('forbidden shows You do not have access to this site', () => {
    setup({ status: 'forbidden', siteId: 's1' });
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('You do not have access to this site');
    expect(screen.getByTestId('site-scope-chip-no-rows')).toBeInTheDocument();
  });

  it('notFound shows This site was not found', () => {
    setup({ status: 'notFound', siteId: 's1' });
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('This site was not found');
  });

  it('mismatch shows Not in <organization>', () => {
    const { unmount } = render(
      <SiteScopeChip scope={{ status: 'mismatch', siteId: 's1', site, orgName: 'Acme' }} onRemove={vi.fn()} onRetry={vi.fn()} />,
    );
    const text = screen.getByTestId('site-scope-chip').textContent ?? '';
    expect(text).toContain('Berlin HQ');
    expect(text).toContain('Acme');
    unmount();
    setup({ status: 'mismatch', siteId: 's1', site, orgName: null });
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Berlin HQ is not in the selected organization');
  });

  it('error shows Retry', () => {
    const { onRetry } = setup({ status: 'error', siteId: 's1' });
    expect(screen.getByTestId('site-scope-chip')).toHaveTextContent('Could not load this site');
    fireEvent.click(screen.getByTestId('site-scope-chip-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('site-scope-chip-retry')).toHaveTextContent('Retry');
  });

  it('renders nothing for reading and none', () => {
    const { container, rerender } = render(
      <SiteScopeChip scope={{ status: 'reading' }} onRemove={vi.fn()} onRetry={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(<SiteScopeChip scope={{ status: 'none' }} onRemove={vi.fn()} onRetry={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('pending shows a status with a remove button', () => {
    const { onRemove } = setup({ status: 'pending', siteId: 's1' });
    const chip = screen.getByTestId('site-scope-chip');
    expect(chip).toHaveAttribute('role', 'status');
    expect(chip).toHaveTextContent('Loading site…');
    fireEvent.click(screen.getByTestId('site-scope-chip-remove'));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });
});
