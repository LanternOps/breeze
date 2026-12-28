import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(() => new Promise(() => {})),
}));

import { useFeaturesStore } from '../../stores/featuresStore';
import MaturityBadge from './MaturityBadge';

const DEFAULT_DISCLAIMER =
  'This feature is in beta. It works, but it may change, and it has not been tested on every configuration.';

describe('MaturityBadge', () => {
  beforeEach(() => {
    useFeaturesStore.setState({ loaded: false, configOk: false, previewFeatures: [] });
  });

  it.each(['badge', 'banner', 'tag'] as const)('%s variant carries the testid and data-variant', (variant) => {
    render(<MaturityBadge feature="dr_plans" variant={variant} />);
    const root = screen.getByTestId('maturity-badge-dr_plans');
    expect(root.getAttribute('data-variant')).toBe(variant);
    expect(root.textContent).toContain('Beta');
    expect(root.textContent).not.toMatch(/alpha|preview/i);
  });

  it('defaults to the badge variant with the generic disclaimer as its title', () => {
    render(<MaturityBadge feature="pam" />);
    const root = screen.getByTestId('maturity-badge-pam');
    expect(root.getAttribute('data-variant')).toBe('badge');
    expect(root.getAttribute('title')).toBe(DEFAULT_DISCLAIMER);
  });

  it('keeps a caller disclaimer verbatim on the badge and in the banner body', () => {
    const text = 'Restores need the agent on the same LAN as the vault.';
    const { unmount } = render(<MaturityBadge feature="backup_local_vault" disclaimer={text} />);
    expect(screen.getByTestId('maturity-badge-backup_local_vault').getAttribute('title')).toBe(text);
    unmount();
    render(<MaturityBadge feature="backup_local_vault" variant="banner" disclaimer={text} />);
    expect(screen.getByTestId('maturity-badge-backup_local_vault').textContent).toContain(text);
  });

  it('banner shows the generic disclaimer by default', () => {
    render(<MaturityBadge feature="pam" variant="banner" />);
    expect(screen.getByTestId('maturity-badge-pam').textContent).toContain(DEFAULT_DISCLAIMER);
  });

  it('tag: the visible part is aria-hidden and screen readers hear " (Beta)"', () => {
    render(<MaturityBadge feature="pam" variant="tag" />);
    const root = screen.getByTestId('maturity-badge-pam');
    const visible = root.querySelector('[aria-hidden="true"]');
    expect(visible?.textContent).toBe('Beta');
    const srOnly = root.querySelector('.sr-only');
    expect(srOnly?.textContent).toBe(' (Beta)');
  });

  it('tag with iconRail renders only the screen-reader text', () => {
    render(<MaturityBadge feature="pam" variant="tag" iconRail />);
    const root = screen.getByTestId('maturity-badge-pam');
    expect(root.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(root.querySelector('.sr-only')?.textContent).toBe(' (Beta)');
  });

  it('renders nothing for a hidden feature that is not previewed', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    const { container } = render(<MaturityBadge feature="asset_circuits" />);
    expect(container.innerHTML).toBe('');
  });

  it('labels a previewed hidden feature Beta', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['asset_circuits'] });
    render(<MaturityBadge feature="asset_circuits" />);
    expect(screen.getByTestId('maturity-badge-asset_circuits').textContent).toContain('Beta');
  });
});
