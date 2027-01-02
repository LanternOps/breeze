// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@/lib/i18n';
const scope = vi.hoisted(() => ({ value: 'organization' }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'resolved', claims: { scope: scope.value } }) }));
const api = vi.hoisted(() => ({ setPartnerHome: vi.fn() }));
vi.mock('@/lib/api/trustPage', () => ({ trustPublicUrl: (p: string) => `https://breeze.test${p}`, setPartnerHome: api.setPartnerHome }));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/Toast', () => toast);
import TrustStatusCard, { gateReasonKey } from './TrustStatusCard';
import type { TrustPageState } from '@/lib/api/trustPage';

function stateWith(reason: string | null): TrustPageState {
  return {
    page: { publishedAt: null, lastEvaluatedAt: null, isPartnerHome: false },
    slugs: { valid: true, problems: [] },
    canPublish: { allowed: false, reason },
    publicPath: '/portal/trust/a/b',
    effective: { values: { searchIndexable: false }, sources: { searchIndexable: 'default' } },
  } as unknown as TrustPageState;
}

function renderCard(reason: string | null) {
  return render(
    <TrustStatusCard orgId="o1" orgFetch={vi.fn() as never} state={stateWith(reason)} canWrite onPageChange={vi.fn()} onReload={vi.fn()} />,
  );
}

describe('TrustStatusCard gate reason', () => {
  it('maps known API reason codes to keys and unknown ones to generic', () => {
    expect(gateReasonKey('probation_default_deny')).toBe('probation_default_deny');
    expect(gateReasonKey('restricted')).toBe('restricted');
    expect(gateReasonKey('partner_unresolved')).toBe('partner_unresolved');
    expect(gateReasonKey('something_new')).toBe('generic');
    expect(gateReasonKey(null)).toBe('generic');
  });

  it('shows a translated sentence, not the raw reason code', () => {
    renderCard('probation_default_deny');
    const text = screen.getByTestId('trust-gate-notice').textContent ?? '';
    expect(text).not.toContain('probation_default_deny');
    expect(text.length).toBeGreaterThan(30);
  });

  it('falls back to the generic message for an unknown reason', () => {
    renderCard('brand_new_code');
    expect(screen.getByTestId('trust-gate-notice').textContent).not.toContain('brand_new_code');
  });
});

describe('TrustStatusCard export menu', () => {
  it('renders the export menu enabled for a published page and disabled when unpublished', () => {
    const published = stateWith(null);
    (published.page as { publishedAt: string | null }).publishedAt = '2026-10-11T12:00:00.000Z';
    const { unmount } = render(
      <TrustStatusCard orgId="o1" orgFetch={vi.fn() as never} state={published} canWrite onPageChange={vi.fn()} onReload={vi.fn()} />,
    );
    expect((screen.getByTestId('trust-export-csv') as HTMLButtonElement).disabled).toBe(false);
    unmount();
    renderCard(null);
    expect((screen.getByTestId('trust-export-csv') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('TrustStatusCard public address', () => {
  it('before publishing: the address as text, that it works later, and nothing to copy', () => {
    renderCard(null);
    expect(screen.getByTestId('trust-public-url')).toHaveTextContent('https://breeze.test/portal/trust/a/b');
    expect(screen.getByTestId('trust-public-url').closest('a')).toBeNull();
    expect(screen.getByTestId('trust-url-after-publish')).toHaveTextContent('Works after you publish');
    expect(screen.queryByTestId('trust-copy-url')).toBeNull();
  });

  it('once published: the address with Copy, and no note', () => {
    const published = stateWith(null);
    (published.page as { publishedAt: string | null }).publishedAt = '2026-10-11T12:00:00.000Z';
    render(
      <TrustStatusCard orgId="o1" orgFetch={vi.fn() as never} state={published} canWrite onPageChange={vi.fn()} onReload={vi.fn()} />,
    );
    expect(screen.getByTestId('trust-public-url')).toHaveTextContent('https://breeze.test/portal/trust/a/b');
    expect(screen.getByTestId('trust-copy-url')).toBeInTheDocument();
    expect(screen.queryByTestId('trust-url-after-publish')).toBeNull();
  });
});

describe('TrustStatusCard partner-home errors (Ruling 25)', () => {
  it.each([
    ['PARTNER_HOME_INTERNAL_ONLY', /internal|own organization/i],
    ['PARTNER_HOME_UNPUBLISH_FIRST', /unpublish/i],
  ])('maps %s to translated copy, not the raw code', async (code, re) => {
    scope.value = 'partner';
    api.setPartnerHome.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'raw server text', code }), { status: 422, headers: { 'content-type': 'application/json' } }));
    renderCard(null);
    fireEvent.click(screen.getByTestId('trust-partner-home-switch'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalled());
    const msg = toast.showToast.mock.calls.map((c) => (c[0] as { message: string }).message).join(' | ');
    expect(msg).toMatch(re);
    expect(msg).not.toContain(code);
    expect(msg).not.toContain('raw server text');
    scope.value = 'organization';
    toast.showToast.mockClear();
  });
});
