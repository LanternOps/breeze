import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ENTITLEMENTS, ENTITLEMENT_KEYS } from '@breeze/shared';
import { useEntitlements, type UseEntitlementsResult } from '../../hooks/useEntitlement';
import type { ClientEntitlement } from '../../lib/entitlementsCache';
import { useFeaturesStore } from '../../stores/featuresStore';
import PlanAndFeaturesPage from './PlanAndFeaturesPage';
import { formatDate } from '@/lib/dateTimeFormat';

vi.mock('../../hooks/useEntitlement', () => ({ useEntitlements: vi.fn() }));

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...args: unknown[]) => fetchMock(...args) }));

function capacityResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as Response;
}

// `loaded: true` keeps the store from reading /config; each test picks billing.
function setBilling(billing: boolean) {
  useFeaturesStore.setState({
    features: { ...useFeaturesStore.getState().features, billing },
    loaded: true,
  });
}

const FULL_PAUSED = { limit: 110, activeCount: 110, enrollmentPaused: true, paused: true, reason: 'device_limit' };

const useEntitlementsMock = vi.mocked(useEntitlements);

const DAY = 24 * 60 * 60 * 1000;

const ent = (overrides: Partial<ClientEntitlement> & { key: string }): ClientEntitlement => ({
  label: overrides.key,
  why: `why-${overrides.key}`,
  state: 'enabled',
  source: 'plan',
  limits: null,
  expiresAt: null,
  graceUntil: null,
  reason: null,
  ...overrides,
});

function mockResult(partial: Partial<UseEntitlementsResult>): UseEntitlementsResult {
  const result: UseEntitlementsResult = { snapshot: null, loading: false, failed: false, reload: vi.fn(), ...partial };
  useEntitlementsMock.mockReturnValue(result);
  return result;
}

const proSnapshot = (wisp: Partial<ClientEntitlement> = {}) => ({
  plan: 'pro',
  entitlements: [
    ent({ key: 'onboarding_supervisor', state: 'disabled' }),
    ent({ key: 'verified_library', state: 'disabled' }),
    ent({
      key: 'wisp',
      limits: { maxGrants: 25, budgetCentsPerDayCeiling: 1000, minFloorTickMinutes: 15 },
      ...wisp,
    }),
  ],
});

describe('PlanAndFeaturesPage', () => {
  beforeEach(() => {
    useEntitlementsMock.mockReset();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(capacityResponse({
      limit: 110, activeCount: 12, enrollmentPaused: false, paused: false, reason: null,
    }));
    setBilling(true);
  });

  it('renders the plan badge and one row per registry key', () => {
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    expect(screen.getByTestId('plan-badge')).toHaveTextContent('Pro');
    for (const key of ['onboarding_supervisor', 'verified_library', 'wisp']) {
      expect(screen.getByTestId(`entitlement-row-${key}`)).toBeInTheDocument();
    }
    expect(screen.getAllByTestId(/^entitlement-row-/)).toHaveLength(3);
  });

  it('enabled row shows Included + source badge Plan default', () => {
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    expect(screen.getByTestId('entitlement-state-wisp')).toHaveTextContent('Included');
    expect(screen.getByTestId('entitlement-source-wisp')).toHaveTextContent('Plan default');
    const row = screen.getByTestId('entitlement-row-wisp');
    // Limits are rendered as name: value pairs, never a raw JSON dump.
    expect(within(row).getByText('Number of Wisps: 25')).toBeInTheDocument();
    expect(within(row).getByText('Highest daily budget: $10.00')).toBeInTheDocument();
    expect(row.textContent).not.toContain('{');
  });

  it('names every limit of the registry, never by its key, and an unknown one in readable words', () => {
    mockResult({
      snapshot: {
        plan: 'pro',
        entitlements: ENTITLEMENT_KEYS.map((key) => ent({ key, limits: ENTITLEMENTS[key].defaultLimits?.pro })),
      },
    });
    const { unmount } = render(<PlanAndFeaturesPage />);
    for (const key of ENTITLEMENT_KEYS) {
      const row = screen.getByTestId(`entitlement-row-${key}`);
      for (const limit of Object.keys(ENTITLEMENTS[key].defaultLimits?.pro ?? {})) {
        expect(row.textContent).not.toContain(limit);
      }
    }
    expect(screen.getByText('Checks per run: 6')).toBeInTheDocument();
    unmount();

    mockResult({ snapshot: { plan: 'pro', entitlements: [ent({ key: 'wisp', limits: { maxNewThings: 1200 } })] } });
    render(<PlanAndFeaturesPage />);
    expect(screen.getByText('Max new things: 1,200')).toBeInTheDocument();
  });

  it('says "No limit" for no cap, and keeps the dash for a limit nothing is known about', () => {
    mockResult({
      snapshot: {
        plan: 'pro',
        entitlements: [ent({ key: 'verified_library', limits: { maxVerifiedPackages: null } }), ent({ key: 'wisp', limits: null })],
      },
    });
    render(<PlanAndFeaturesPage />);

    expect(within(screen.getByTestId('entitlement-row-verified_library')).getByText('Verified packages: No limit')).toBeInTheDocument();
    expect(within(screen.getByTestId('entitlement-row-wisp')).getByText('—')).toBeInTheDocument();
  });

  it('locked row shows Locked and the why line', () => {
    mockResult({ snapshot: proSnapshot({ state: 'disabled' }) });
    render(<PlanAndFeaturesPage />);

    expect(screen.getByTestId('entitlement-state-wisp')).toHaveTextContent('Locked');
    expect(
      within(screen.getByTestId('entitlement-row-wisp')).getByText(
        'Wisp triages your fleet continuously and nudges the right person; available on Pro and above.',
      ),
    ).toBeInTheDocument();
  });

  it('manual row shows Manual source and the reason', () => {
    mockResult({ snapshot: proSnapshot({ state: 'disabled', source: 'manual', reason: 'Paused at customer request' }) });
    render(<PlanAndFeaturesPage />);

    expect(screen.getByTestId('entitlement-source-wisp')).toHaveTextContent('Manual');
    expect(screen.getByTestId('entitlement-reason-wisp')).toHaveTextContent('Reason: Paused at customer request');
  });

  it('expired-within-grace row shows the grace warning', () => {
    const now = Date.now();
    mockResult({
      snapshot: proSnapshot({
        source: 'billing',
        expiresAt: new Date(now - DAY).toISOString(),
        graceUntil: new Date(now + 13 * DAY).toISOString(),
      }),
    });
    render(<PlanAndFeaturesPage />);

    const grace = screen.getByTestId('entitlement-grace-wisp');
    expect(grace).toHaveTextContent(/grace until/);
  });

  it('no grace warning when not expired', () => {
    const now = Date.now();
    mockResult({
      snapshot: proSnapshot({
        source: 'billing',
        expiresAt: new Date(now + 30 * DAY).toISOString(),
        graceUntil: new Date(now + 44 * DAY).toISOString(),
      }),
    });
    render(<PlanAndFeaturesPage />);

    expect(screen.queryByTestId('entitlement-grace-wisp')).toBeNull();
  });

  it('failed load shows the error and Retry calls reload', () => {
    const result = mockResult({ failed: true });
    render(<PlanAndFeaturesPage />);

    expect(screen.getByText('Could not load your plan.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('plan-features-retry'));
    expect(result.reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId(/^entitlement-state-/)).toBeNull();
  });

  it('loading shows no state badges', () => {
    mockResult({ loading: true });
    render(<PlanAndFeaturesPage />);

    expect(screen.queryByTestId(/^entitlement-state-/)).toBeNull();
    expect(screen.queryByTestId('plan-badge')).toBeNull();
    expect(screen.getByTestId('plan-features-loading')).toBeInTheDocument();
  });
  it('links to /billing/plans', () => {
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    const link = screen.getByTestId('plan-change-link');
    expect(link).toHaveTextContent('Change plan');
    expect(link).toHaveAttribute('href', '/billing/plans');
  });

  it('keeps the Change plan link when the plan fails to load', () => {
    mockResult({ failed: true });
    render(<PlanAndFeaturesPage />);

    expect(screen.getByTestId('plan-change-link')).toHaveAttribute('href', '/billing/plans');
  });

  it('hides the Change plan link without billing (self-hosted)', () => {
    setBilling(false);
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    expect(screen.queryByTestId('plan-change-link')).toBeNull();
  });

  it('shows the paused message with counts', async () => {
    fetchMock.mockResolvedValue(capacityResponse(FULL_PAUSED));
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    const paused = await screen.findByTestId('plan-enrollment-paused');
    expect(paused).toHaveTextContent(
      'New device enrollment is paused: 110 of 110 devices. Change your plan to add more.',
    );
    expect(fetchMock).toHaveBeenCalledWith('/partner/device-capacity', { skipOrgIdInjection: true });
  });

  it('drops the Change your plan wording from the paused message without billing', async () => {
    setBilling(false);
    fetchMock.mockResolvedValue(capacityResponse(FULL_PAUSED));
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    const paused = await screen.findByTestId('plan-enrollment-paused');
    expect(paused).toHaveTextContent('New device enrollment is paused: 110 of 110 devices.');
    expect(paused.textContent).not.toContain('Change your plan');
  });

  it('shows the paused reason without counts for the reduced (non-full-access) body', async () => {
    fetchMock.mockResolvedValue(capacityResponse({ paused: true, reason: 'device_limit' }));
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    const paused = await screen.findByTestId('plan-enrollment-paused');
    expect(paused).toHaveTextContent(
      'New device enrollment is paused because your account has reached its device limit. Change your plan to add more.',
    );
    expect(paused.textContent).not.toMatch(/\d/);
  });

  it('reduced body without billing: the reason alone', async () => {
    setBilling(false);
    fetchMock.mockResolvedValue(capacityResponse({ paused: true, reason: 'device_limit' }));
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    const paused = await screen.findByTestId('plan-enrollment-paused');
    expect(paused).toHaveTextContent('New device enrollment is paused because your account has reached its device limit.');
    expect(paused.textContent).not.toContain('Change your plan');
  });

  it('reduced body while enrollment is open shows no message', async () => {
    fetchMock.mockResolvedValue(capacityResponse({ paused: false, reason: null }));
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('plan-enrollment-paused')).toBeNull();
  });

  it('shows no paused message while enrollment is open', async () => {
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('plan-enrollment-paused')).toBeNull();
  });

  it('shows no paused message when the capacity read fails', async () => {
    fetchMock.mockResolvedValue(capacityResponse({ error: 'boom' }, false));
    mockResult({ snapshot: proSnapshot() });
    render(<PlanAndFeaturesPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('plan-enrollment-paused')).toBeNull();
    expect(screen.getByTestId('plan-change-link')).toBeInTheDocument();
  });
});

describe('PlanAndFeaturesPage preview features', () => {
  beforeEach(() => {
    useEntitlementsMock.mockReset();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(capacityResponse({
      limit: 110, activeCount: 12, enrollmentPaused: false, paused: false, reason: null,
    }));
    setBilling(false);
    mockResult({ snapshot: proSnapshot() });
    useFeaturesStore.setState({ partnerPreviews: [], partnerPreviewsSettled: true });
  });

  it('no Preview features section when nothing is on', () => {
    render(<PlanAndFeaturesPage />);
    expect(screen.getByTestId('plan-features-page')).toBeInTheDocument();
    expect(screen.queryByTestId('plan-preview-features')).not.toBeInTheDocument();
    expect(screen.queryByText('Preview features')).not.toBeInTheDocument();
  });

  it('lists each partner preview with its date and the unsupported notice, and never the reason', () => {
    useFeaturesStore.setState({
      partnerPreviews: [
        { key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' },
        { key: 'asset_circuits', enabledAt: '2026-12-01T10:00:00.000Z' },
        // A field the store never keeps, set here to prove the page cannot show it.
        { key: 'session_recording', enabledAt: '2026-12-03T10:00:00.000Z', reason: 'Lab tenant for ACME' } as never,
      ],
    });
    render(<PlanAndFeaturesPage />);

    const section = screen.getByTestId('plan-preview-features');
    expect(within(section).getByRole('heading', { name: 'Preview features' })).toBeInTheDocument();
    expect(section).toHaveTextContent('Unsupported preview: it may not work and may change');

    const rows = within(section).getAllByTestId(/^plan-preview-feature-/);
    expect(rows.map((row) => row.getAttribute('data-testid'))).toEqual([
      'plan-preview-feature-device_compare',
      'plan-preview-feature-asset_circuits',
      'plan-preview-feature-session_recording',
    ]);
    expect(rows[0]).toHaveTextContent('Device comparison');
    expect(rows[0]).toHaveTextContent(`Since ${formatDate('2026-12-02T10:00:00.000Z')}`);
    expect(rows[1]).toHaveTextContent('Asset circuits');
    expect(rows[1]).toHaveTextContent(`Since ${formatDate('2026-12-01T10:00:00.000Z')}`);
    expect(rows[2]).toHaveTextContent('Session recording link');
    expect(screen.queryByText(/Lab tenant/)).not.toBeInTheDocument();

    // Read-only: nothing to switch.
    expect(within(section).queryByRole('switch')).not.toBeInTheDocument();
    expect(within(section).queryByRole('button')).not.toBeInTheDocument();
    expect(within(section).queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('asks the store for the partner previews on mount', () => {
    const loadPartnerPreviews = vi.fn().mockResolvedValue(undefined);
    useFeaturesStore.setState({ loadPartnerPreviews });
    render(<PlanAndFeaturesPage />);
    expect(loadPartnerPreviews).toHaveBeenCalled();
  });
});
