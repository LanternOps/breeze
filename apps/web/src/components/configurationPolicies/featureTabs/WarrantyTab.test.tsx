import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import WarrantyTab from './WarrantyTab';
import { HP_CMSL_EULA_ID } from '@breeze/shared';
import { useFeaturesStore } from '../../../stores/featuresStore';

const authState = vi.hoisted(() => ({ user: { id: 'me-1', name: 'Morgan Me', email: 'me@example.com' } as { id: string; name: string; email: string } | null }));
const fetchWithAuthMock = vi.hoisted(() => vi.fn());
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: fetchWithAuthMock,
  useAuthStore: (selector: (s: typeof authState) => unknown) => selector(authState),
}));

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ACCEPTOR_UUID = '3f2b1c9e-7a44-4d0e-9a51-0c8e6d2b7f10';

// useFeatureLink wraps the save/remove API calls; stub it so we can assert the
// payload the tab submits without hitting the network.
const saveMock = vi.fn(async () => ({ id: 'link-1' }));
const removeMock = vi.fn(async () => true);

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: removeMock,
    saving: false,
    error: null,
    clearError: vi.fn(),
  }),
}));

import type { FeatureLink, FeatureTabProps } from './types';

const baseProps: FeatureTabProps = {
  policyId: 'policy-1',
  existingLink: undefined,
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
};

const CONSENT = {
  acceptedByUserId: 'user-7',
  acceptedAt: '2026-09-10T12:00:00.000Z',
  eulaId: HP_CMSL_EULA_ID,
};

function link(id: string, inlineSettings: Record<string, unknown>): FeatureLink {
  return { id, featureType: 'warranty', featurePolicyId: null, inlineSettings };
}

function clickSave() {
  const button = screen
    .getAllByRole('button')
    .find((b) => /^save/i.test(b.textContent?.trim() ?? '')) as HTMLButtonElement;
  fireEvent.click(button);
}

function savedSettings(): Record<string, any> {
  const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, any> }];
  return call[1].inlineSettings;
}

describe('WarrantyTab', () => {
  it('each switch says what it switches and is not squeezed beside a long text', () => {
    render(<WarrantyTab {...baseProps} />);
    expect(screen.getByRole('switch', { name: 'Enable warranty expiry alerts' })).toBe(screen.getByTestId('warranty-tab-alerts-toggle'));
    expect(screen.getByRole('switch', { name: 'Collect HP warranty from the device' })).toBe(screen.getByTestId('warranty-tab-hp-cmsl-toggle'));
    for (const control of screen.getAllByRole('switch')) expect(control).toHaveClass('shrink-0');
  });

  beforeEach(() => {
    saveMock.mockClear();
    fetchWithAuthMock.mockReset();
    removeMock.mockClear();
    // The device-side collection switch is a hidden feature; these cases cover it once previewed.
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['hp_warranty_collection'] });
  });

  // #5080: `featurePolicyId` means a standalone entity id (update ring, backup
  // profile, ...) — Warranty is inline settings, so it must never carry the
  // parent CONFIG policy's own id.
  it('sends featurePolicyId: null even when a parent config policy is linked', () => {
    render(<WarrantyTab {...baseProps} linkedPolicyId="parent-1" />);
    clickSave();

    expect(saveMock).toHaveBeenCalled();
    const call = saveMock.mock.calls[0] as unknown as [unknown, { featurePolicyId: string | null }];
    expect(call[1].featurePolicyId).toBeNull();
  });

  it('defaults HP collection to off and says so in the payload', () => {
    render(<WarrantyTab {...baseProps} />);
    clickSave();

    expect(savedSettings().hpCmsl).toEqual({ enabled: false });
  });

  it('sends hpCmsl.enabled true once the box is ticked', () => {
    render(<WarrantyTab {...baseProps} />);
    fireEvent.click(screen.getByTestId('warranty-tab-hp-cmsl-toggle'));
    clickSave();

    expect(savedSettings().hpCmsl).toEqual({ enabled: true });
  });

  it('NEVER echoes a recorded consent back to the server (#5511 D3)', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-1', { enabled: true, warnDays: 90, criticalDays: 30, hpCmsl: { enabled: true, consent: CONSENT } })}
      />,
    );
    clickSave();

    expect(savedSettings().hpCmsl).toEqual({ enabled: true });
    expect(JSON.stringify(savedSettings())).not.toContain('consent');
  });

  // #10371 — warranty expiry alerts are lifecycle notices graded info/low/medium.
  // The threshold copy must describe that ladder, not promise a `critical` alert.
  it('describes the info/low/medium severity ladder, never a critical alert', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-1', { enabled: true, warnDays: 90, criticalDays: 30 })}
      />,
    );

    expect(screen.getByText(/info severity when warranty expires within this many days/i)).toBeTruthy();
    expect(screen.getByText(/low severity when warranty expires within this many days/i)).toBeTruthy();
    expect(screen.getByText(/expired warranty alerts at medium/i)).toBeTruthy();
    expect(screen.getByText(/^urgent threshold \(days\)$/i)).toBeTruthy();
    expect(screen.queryByText(/critical/i)).toBeNull();
  });

  it('renders the consent explainer and, once recorded, who accepted (the signed-in user, by name)', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-1', { hpCmsl: { enabled: true, consent: { ...CONSENT, acceptedByUserId: 'me-1' } } })}
      />,
    );

    expect(screen.getByTestId('warranty-tab-hp-cmsl-consent')).toBeTruthy();
    expect(screen.getByTestId('warranty-tab-hp-cmsl-acceptance').textContent).toContain('Morgan Me');
    expect(screen.queryByTestId('warranty-tab-hp-cmsl-superseded')).toBeNull();
  });

  it('shows another accepter by name from the user lookup, never their UUID', async () => {
    fetchWithAuthMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ id: ACCEPTOR_UUID, name: 'Riley Admin', email: 'riley@example.com' }),
    });
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-1', { hpCmsl: { enabled: true, consent: { ...CONSENT, acceptedByUserId: ACCEPTOR_UUID } } })}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('warranty-tab-hp-cmsl-acceptance').textContent).toContain('Riley Admin'),
    );
    expect(screen.getByTestId('warranty-tab-hp-cmsl-acceptance').textContent).not.toMatch(UUID_RE);
    expect(fetchWithAuthMock).toHaveBeenCalledWith(`/users/${ACCEPTOR_UUID}`);
  });

  it('falls back to a neutral line, never the UUID, when the accepter cannot be looked up', async () => {
    fetchWithAuthMock.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({}) });
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-1', { hpCmsl: { enabled: true, consent: { ...CONSENT, acceptedByUserId: ACCEPTOR_UUID } } })}
      />,
    );

    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalled());
    const text = screen.getByTestId('warranty-tab-hp-cmsl-acceptance').textContent ?? '';
    expect(text).toMatch(/^Accepted on /);
    expect(text).not.toMatch(UUID_RE);
    expect(text).not.toContain('user-7');
  });

  it('makes no user lookup while HP collection is hidden, and still never prints the UUID', async () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-1', { hpCmsl: { enabled: true, consent: { ...CONSENT, acceptedByUserId: ACCEPTOR_UUID } } })}
      />,
    );

    // A stored policy that already collects keeps showing its acceptance line.
    const text = (await screen.findByTestId('warranty-tab-hp-cmsl-acceptance')).textContent ?? '';
    expect(text).toMatch(/^Accepted on /);
    expect(text).not.toMatch(UUID_RE);
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('flags an acceptance recorded against superseded terms (#5511 D2)', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-1', {
          hpCmsl: { enabled: true, consent: { ...CONSENT, eulaId: 'hp-cmsl-eula-2020-01-01' } },
        })}
      />,
    );

    expect(screen.getByTestId('warranty-tab-hp-cmsl-superseded')).toBeTruthy();
  });

  it('warns that overriding a collecting parent DROPS collection, and proves the drop (#5511 D5)', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-child', { enabled: true, warnDays: 14, criticalDays: 7 })}
        parentLink={link('link-parent', { hpCmsl: { enabled: true, consent: CONSENT } })}
      />,
    );

    // The child link carries no hpCmsl block, so the tab shows collection OFF
    // and warns. Saving writes `false` — the inherited block is NOT merged in.
    expect(screen.getByTestId('warranty-tab-inheritance-warning')).toBeTruthy();
    clickSave();
    expect(savedSettings().hpCmsl).toEqual({ enabled: false });
  });

  it('Change for this policy on an inherited collecting link sends a fresh request with NO consent (#5511 D3)', () => {
    // Saving after Change for this policy POSTs a brand-new link built from the INHERITED state, which
    // carries the parent's recorded consent — the exact object the server
    // refuses with a coded 400. The new link must request collection only.
    render(
      <WarrantyTab
        {...baseProps}
        linkedPolicyId="parent-1"
        parentLink={link('link-parent', { enabled: true, warnDays: 90, criticalDays: 30, hpCmsl: { enabled: true, consent: CONSENT } })}
      />,
    );
    fireEvent.click(screen.getByTestId('feature-tab-change-for-policy'));
    expect(saveMock).not.toHaveBeenCalled();
    clickSave();

    expect(saveMock).toHaveBeenCalled();
    const call = saveMock.mock.calls[0] as unknown as [string | null, { inlineSettings: Record<string, any> }];
    expect(call[0]).toBeNull();
    expect(call[1].inlineSettings.hpCmsl).toEqual({ enabled: true });
    expect(JSON.stringify(call[1].inlineSettings)).not.toContain('consent');
  });

  it('does not warn when the child keeps collection on', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-child', { hpCmsl: { enabled: true, consent: CONSENT } })}
        parentLink={link('link-parent', { hpCmsl: { enabled: true, consent: CONSENT } })}
      />,
    );

    expect(screen.queryByTestId('warranty-tab-inheritance-warning')).toBeNull();
  });

  it('does not warn when the parent does not collect', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('link-child', { warnDays: 14 })}
        parentLink={link('link-parent', { enabled: true, warnDays: 90 })}
      />,
    );

    expect(screen.queryByTestId('warranty-tab-inheritance-warning')).toBeNull();
  });
});

describe('WarrantyTab while hp_warranty_collection is hidden', () => {
  beforeEach(() => {
    saveMock.mockClear();
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
  });

  it('shows neither the switch nor the consent text when collection is stored off', () => {
    render(<WarrantyTab {...baseProps} existingLink={link('l1', { enabled: true, hpCmsl: { enabled: false } })} />);
    expect(screen.queryByTestId('warranty-tab-hp-cmsl-toggle')).toBeNull();
    expect(screen.queryByTestId('warranty-tab-hp-cmsl-consent')).toBeNull();
    expect(screen.queryByTestId('warranty-tab-hp-cmsl-no-acceptance')).toBeNull();
  });

  it('shows neither for a policy with no warranty link yet', () => {
    render(<WarrantyTab {...baseProps} />);
    expect(screen.queryByTestId('warranty-tab-hp-cmsl-toggle')).toBeNull();
    clickSave();
    expect(savedSettings().hpCmsl).toEqual({ enabled: false });
  });

  it('keeps the switch and consent text when collection is stored on, so it can be turned off', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('l1', { enabled: true, hpCmsl: { enabled: true, consent: CONSENT } })}
      />,
    );
    const toggle = screen.getByTestId('warranty-tab-hp-cmsl-toggle');
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('warranty-tab-hp-cmsl-consent')).toBeInTheDocument();
    fireEvent.click(toggle);
    clickSave();
    expect(savedSettings().hpCmsl).toEqual({ enabled: false });
  });

  it('keeps the switch visible after it is turned off but not yet saved', () => {
    render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('l1', { enabled: true, hpCmsl: { enabled: true, consent: CONSENT } })}
      />,
    );
    fireEvent.click(screen.getByTestId('warranty-tab-hp-cmsl-toggle'));
    expect(screen.getByTestId('warranty-tab-hp-cmsl-toggle')).toHaveAttribute('aria-checked', 'false');
  });

  it('still warns that overriding a collecting parent drops collection', () => {
    render(
      <WarrantyTab
        {...baseProps}
        parentLink={link('p1', { enabled: true, hpCmsl: { enabled: true, consent: CONSENT } })}
      />,
    );
    fireEvent.click(screen.getByTestId('warranty-tab-hp-cmsl-toggle'));
    expect(screen.getByTestId('warranty-tab-inheritance-warning')).toBeInTheDocument();
  });

  it('does not keep sending collection on after the collecting link is removed', async () => {
    const { rerender } = render(
      <WarrantyTab
        {...baseProps}
        existingLink={link('l1', { enabled: true, hpCmsl: { enabled: true, consent: CONSENT } })}
      />,
    );
    rerender(<WarrantyTab {...baseProps} existingLink={undefined} />);
    expect(screen.queryByTestId('warranty-tab-hp-cmsl-toggle')).toBeNull();
    clickSave();
    expect(savedSettings().hpCmsl).toEqual({ enabled: false });
  });

  it('does not show a warning about a parent that does not collect', () => {
    render(<WarrantyTab {...baseProps} parentLink={link('p1', { enabled: true, hpCmsl: { enabled: false } })} />);
    expect(screen.queryByTestId('warranty-tab-inheritance-warning')).toBeNull();
  });
});
