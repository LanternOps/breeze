import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
const mayConnect = vi.hoisted(() => ({ current: true }));
vi.mock('@/lib/connectIntegration', () => ({ useMayConnectIntegration: () => mayConnect.current }));
import BuiltinPackageDetail from './BuiltinPackageDetail';
import type { EdrReadiness } from './useEdrReadiness';

const ready: EdrReadiness = {
  status: 'ready',
  mappedOrgCount: 2,
  checks: [
    { key: 'connected', label: 'Integration connected', ok: true },
    { key: 'accountKey', label: 'Account key configured', ok: true },
    { key: 'orgsMapped', label: 'Organizations mapped', ok: true, detail: '2 orgs mapped' },
  ],
};

const missingKey: EdrReadiness = {
  status: 'incomplete',
  checks: [
    { key: 'connected', label: 'Integration connected', ok: true },
    {
      key: 'accountKey',
      label: 'Account key configured',
      ok: false,
      detail: 'Add your Huntress account key in Integrations',
      fixHref: '/integrations#huntress',
    },
    { key: 'orgsMapped', label: 'Organizations mapped', ok: true, detail: '2 orgs mapped' },
  ],
};

describe('BuiltinPackageDetail', () => {
  afterEach(() => { mayConnect.current = true; });

  it('names the missing step without a link to Integrations for somebody who may not connect', () => {
    mayConnect.current = false;
    render(<BuiltinPackageDetail provider="huntress" readiness={missingKey} onDeploy={vi.fn()} />);
    expect(screen.getByText(/Add your Huntress account key in Integrations/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Integrations' })).toBeNull();
  });

  it('keeps a link to another page for that person', () => {
    mayConnect.current = false;
    const readiness = { ...missingKey, checks: missingKey.checks.map((c) => (c.fixHref ? { ...c, fixHref: '/software' } : c)) };
    render(<BuiltinPackageDetail provider="sentinelone" readiness={readiness} onDeploy={vi.fn()} />);
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toContain('/software');
  });

  it('shows a confident ready state and fires onDeploy', () => {
    const onDeploy = vi.fn();
    render(<BuiltinPackageDetail provider="huntress" readiness={ready} onDeploy={onDeploy} />);
    expect(screen.getByText(/Ready to deploy to 2 mapped orgs/i)).toBeInTheDocument();
    // No prereq warnings when ready.
    expect(screen.queryByText(/account key in Integrations/i)).not.toBeInTheDocument();
    const deploy = screen.getByRole('button', { name: /^Deploy$/ });
    expect(deploy).not.toBeDisabled();
    fireEvent.click(deploy);
    expect(onDeploy).toHaveBeenCalledTimes(1);
  });

  it('surfaces exactly the one missing step and disables Deploy', () => {
    render(<BuiltinPackageDetail provider="huntress" readiness={missingKey} onDeploy={vi.fn()} />);
    expect(screen.getByText(/Add your Huntress account key in Integrations/i)).toBeInTheDocument();
    const deploy = screen.getByRole('button', { name: /^Deploy$/ });
    expect(deploy).toBeDisabled();
    expect(deploy).toHaveAttribute('title', expect.stringMatching(/account key/i));
    expect(screen.getByRole('link', { name: 'Open Integrations' })).toHaveAttribute('href', '/integrations#huntress');
  });

  it('leaves the package identity to the dialog header (no second name, icon tile or label)', () => {
    render(<BuiltinPackageDetail provider="huntress" readiness={ready} onDeploy={vi.fn()} />);
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByText(/Managed built-in/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Built-in$/)).not.toBeInTheDocument();
  });

  it('defers to the server when readiness is unknown (Deploy stays enabled)', () => {
    render(
      <BuiltinPackageDetail
       
        provider="huntress"
        readiness={{ status: 'unknown', checks: [] }}
        onDeploy={vi.fn()}
      />,
    );
    expect(screen.getByText(/Couldn.t verify setup/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Deploy$/ })).not.toBeDisabled();
  });
});

describe('BuiltinPackageDetail in another language', () => {
  beforeEach(async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
  });
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('describes the package and says what to resolve first', () => {
    render(<BuiltinPackageDetail provider="huntress" readiness={missingKey} onDeploy={vi.fn()} />);
    expect(screen.getByText(/^Verwaltete Endpunkterkennung und -reaktion/)).toBeInTheDocument();
    expect(screen.getByTitle('Zuerst beheben: Account key configured')).toBeDisabled();
  });

  it('describes the other package', () => {
    render(<BuiltinPackageDetail provider="sentinelone" readiness={ready} onDeploy={vi.fn()} />);
    expect(screen.getByText(/^Autonomer EDR-Agent/)).toBeInTheDocument();
  });
});
