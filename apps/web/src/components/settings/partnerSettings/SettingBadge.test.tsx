import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { i18n } from '@/lib/i18n';
import { CATALOG_BY_ID } from '@breeze/shared';
import { formatInheritanceValue } from './formatInheritanceValue';
import SettingBadge from './SettingBadge';
import BadgeLegend from './BadgeLegend';
import { PartnerInheritanceContext, type PartnerInheritanceUi } from './inheritanceContext';

vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: () => undefined }));

function ui(savedSettings: Record<string, unknown>): PartnerInheritanceUi {
  return {
    tabState: null,
    savedSetting: path => path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), savedSettings),
    isFieldDirty: () => false,
    openDrill: () => {},
    selectedFieldId: null,
  };
}

const badgeText = (id: string) => screen.getByTestId(`partner-settings-badge-${id}`).textContent;

describe('SettingBadge: text per kind and qualifier (spec §5.3)', () => {
  it.each([
    ['locks', 'security.requireMfa', 'Locks orgs'],
    ['locks + conditional', 'eventLogs', 'Locks orgs when enabled'],
    ['overridable', 'defaults.defaultEnrollmentDeviceCount', 'Org can override'],
    ['partnerOnly', 'networkProxy.dedicatedTunnelOrigin', 'Partner-wide'],
  ])('%s', (_kind, id, text) => {
    render(<SettingBadge fieldId={id} />);
    expect(badgeText(id)).toBe(text);
  });

  it('overridable + cap names the ceiling from the cap field’s saved value', () => {
    render(
      <PartnerInheritanceContext.Provider value={ui({ defaults: { maxEnrollmentLinkTtlMinutes: 43200 } })}>
        <SettingBadge fieldId="defaults.defaultEnrollmentTtlMinutes" />
      </PartnerInheritanceContext.Provider>,
    );
    expect(badgeText('defaults.defaultEnrollmentTtlMinutes')).toBe('Org can override, up to 30 days');
  });

  it('overridable + cap falls back to the platform ceiling when the cap is not saved', () => {
    render(<SettingBadge fieldId="defaults.defaultEnrollmentTtlMinutes" />);
    expect(badgeText('defaults.defaultEnrollmentTtlMinutes')).toBe('Org can override, up to 365 days');
  });

  describe('locks is value-aware once the inheritance context is present (#11411)', () => {
    const id = 'aiBudgets.monthlyBudgetCents';
    const field = (saved: Record<string, unknown>) => (
      <PartnerInheritanceContext.Provider value={ui(saved)}>
        <SettingBadge fieldId={id} />
      </PartnerInheritanceContext.Provider>
    );

    it('unset says "Locks orgs when set", not "Locks orgs"', () => {
      render(field({}));
      expect(badgeText(id)).toBe('Locks orgs when set');
    });

    it('a saved value says "Locks orgs"', () => {
      render(field({ aiBudgets: { monthlyBudgetCents: 5000 } }));
      expect(badgeText(id)).toBe('Locks orgs');
    });

    it('a saved zero counts as set', () => {
      render(field({ aiBudgets: { monthlyBudgetCents: 0 } }));
      expect(badgeText(id)).toBe('Locks orgs');
    });

    it('an explicit null counts as unset', () => {
      render(field({ aiBudgets: { monthlyBudgetCents: null } }));
      expect(badgeText(id)).toBe('Locks orgs when set');
    });

    it('a locksConditional field is unaffected by being unset', () => {
      render(
        <PartnerInheritanceContext.Provider value={ui({})}>
          <SettingBadge fieldId="eventLogs" />
        </PartnerInheritanceContext.Provider>,
      );
      expect(badgeText('eventLogs')).toBe('Locks orgs when enabled');
    });

    it('AI Enabled platform default uses the org card vocabulary', () => {
      const t = i18n.getFixedT('en', 'settings');
      const entry = CATALOG_BY_ID['aiBudgets.enabled']!;
      expect(formatInheritanceValue(entry, true, t)).toBe('Enabled');
      expect(formatInheritanceValue(entry, false, t)).toBe('Disabled');
      expect(formatInheritanceValue(CATALOG_BY_ID['security.requireMfa']!, true, t)).toBe('On');
    });
  });

  it('unclassified renders no badge', () => {
    const { container } = render(<SettingBadge fieldId="security.minLength" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('an unknown id renders nothing', () => {
    const { container } = render(<SettingBadge fieldId="nope.never" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('the badge explains itself through a named help trigger', () => {
    render(<SettingBadge fieldId="security.requireMfa" />);
    // Ten "Org can override" triggers on one tab must still be told apart: the name carries the field.
    expect(screen.getByRole('button', { name: 'About “Locks orgs” (Require MFA for all users)' })).toBeInTheDocument();
  });
});

describe('BadgeLegend', () => {
  it('lists each badge kind the tab uses, once', () => {
    render(<BadgeLegend tab="defaults" />);
    const legend = screen.getByTestId('partner-settings-badge-legend');
    expect(legend.textContent).toContain('Locks orgs');
    expect(legend.textContent).toContain('Org can override');
    expect(legend.textContent).toContain('Partner-wide');
    expect(legend.textContent?.match(/Locks orgs/g)).toHaveLength(1);
  });

  it.each(['company', 'branding'] as const)('shows the partner-wide badge kind in the %s legend', (tab) => {
    render(<BadgeLegend tab={tab} />);
    expect(screen.getAllByText('Partner-wide')).toHaveLength(1);
    expect(screen.queryByText('Locks orgs')).toBeNull();
    expect(screen.queryByText('Org can override')).toBeNull();
  });

  it('renders nothing on a tab without badged fields', () => {
    for (const tab of ['knownGuests', 'modules'] as const) {
      const { container, unmount } = render(<BadgeLegend tab={tab} />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });
});
