import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key) }) }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ fetchWithAuth }));

import OrgMlFeaturesCard from './OrgMlFeaturesCard';

function flagsResponse(overrides: Record<string, Partial<{ enabled: boolean; inheritedEnabled: boolean; inheritedSource: string; source: string }>> = {}) {
  const base = (flag: string) => ({ flag, enabled: false, defaultEnabled: false, inheritedEnabled: false, inheritedSource: 'default', source: 'default', ...(overrides[flag] ?? {}) });
  return {
    ok: true,
    json: async () => ({
      mlFeatureFlags: {
        'ml.anomalies.enabled': base('ml.anomalies.enabled'),
        'ml.anomalies.create_alerts': base('ml.anomalies.create_alerts'),
        'ml.remediation_suggestions.enabled': base('ml.remediation_suggestions.enabled'),
      },
    }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('OrgMlFeaturesCard', () => {
  it('loads the resolved flags for THIS org and shows the inherited value next to "Inherit"', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse({ 'ml.anomalies.enabled': { enabled: true, inheritedEnabled: true, inheritedSource: 'partner_settings', source: 'partner_settings' } }));
    const { getByTestId, findByText } = render(<OrgMlFeaturesCard orgId="o1" settings={{}} onSave={vi.fn(async () => true)} />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/config/ml-feature-flags?orgId=o1'));
    const select = getByTestId('org-ml-anomalies-enabled') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('inherit'));
    await findByText((text) => text.startsWith('orgSettingsPage.ai.mlFeatures.inheritOn') && text.includes('fromPartner'));
  });

  it('shows the org override when settings.ml.anomalies.enabled is set', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse());
    const { getByTestId } = render(
      <OrgMlFeaturesCard orgId="o1" settings={{ ml: { anomalies: { enabled: false } } }} onSave={vi.fn(async () => true)} />,
    );
    expect((getByTestId('org-ml-anomalies-enabled') as HTMLSelectElement).value).toBe('off');
  });

  it('saves only the chosen switch, and null for "inherit"', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse());
    const onSave = vi.fn(async () => true);
    const settings = { branding: { theme: 'dark' }, ml: { anomalies: { enabled: false, create_alerts: true } } };
    const { getByTestId } = render(<OrgMlFeaturesCard orgId="o1" settings={settings} onSave={onSave} />);
    const alerts = getByTestId('org-ml-anomalies-create-alerts') as HTMLSelectElement;

    fireEvent.change(getByTestId('org-ml-anomalies-enabled'), { target: { value: 'on' } });
    expect(onSave).toHaveBeenLastCalledWith({ anomalies: { enabled: true } });
    await waitFor(() => expect(alerts).not.toHaveAttribute('aria-disabled'));

    fireEvent.change(alerts, { target: { value: 'inherit' } });
    expect(onSave).toHaveBeenLastCalledWith({ anomalies: { create_alerts: null } });
    await waitFor(() => expect(alerts).not.toHaveAttribute('aria-disabled'));

    fireEvent.change(getByTestId('org-ml-remediation-suggestions-enabled'), { target: { value: 'on' } });
    expect(onSave).toHaveBeenLastCalledWith({ remediation_suggestions: { enabled: true } });
    await waitFor(() => expect(alerts).not.toHaveAttribute('aria-disabled'));
    // It writes nothing by itself: the page's shared save does.
    expect(fetchWithAuth.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  it('shows the choice while it is saved, and the stored one again when the save fails', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse());
    let finish!: (ok: boolean) => void;
    const onSave = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const { getByTestId } = render(
      <OrgMlFeaturesCard orgId="o1" settings={{ ml: { anomalies: { enabled: false } } }} onSave={onSave} />,
    );
    const select = getByTestId('org-ml-anomalies-enabled') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'on' } });
    expect(select.value).toBe('on');
    expect(select).toHaveAttribute('aria-disabled', 'true');
    finish(false);
    await waitFor(() => expect(select.value).toBe('off'));
    expect(select).not.toHaveAttribute('aria-disabled');
  });

  it('attributes an inherited value to the partner when the resolver says so, even if it equals the default', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse({ 'ml.anomalies.enabled': { enabled: true, inheritedEnabled: false, inheritedSource: 'partner_settings', source: 'org_settings' } }));
    const { findByText } = render(<OrgMlFeaturesCard orgId="o1" settings={{ ml: { anomalies: { enabled: true } } }} onSave={vi.fn(async () => true)} />);
    await findByText((text) => text.startsWith('orgSettingsPage.ai.mlFeatures.inheritOff') && text.includes('fromPartner'));
  });

  it('ignores a kill switch on an unrelated ML flag', async () => {
    fetchWithAuth.mockResolvedValue({
      ok: true,
      json: async () => ({ mlFeatureFlags: {
        'ml.rca.enabled': { flag: 'ml.rca.enabled', enabled: false, defaultEnabled: false, inheritedEnabled: false, inheritedSource: 'default', source: 'global_kill_switch' },
        'ml.anomalies.enabled': { flag: 'ml.anomalies.enabled', enabled: false, defaultEnabled: false, inheritedEnabled: false, inheritedSource: 'default', source: 'default' },
      } }),
    });
    const { getByTestId, queryByTestId } = render(<OrgMlFeaturesCard orgId="o1" settings={{}} onSave={vi.fn(async () => true)} />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    expect(queryByTestId('org-ml-kill-switch-notice')).toBeNull();
    expect((getByTestId('org-ml-anomalies-enabled') as HTMLSelectElement).disabled).toBe(false);
  });

  it('renders a platform-disabled notice instead of editable controls under the global kill switch', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse({ 'ml.anomalies.enabled': { source: 'global_kill_switch' } }));
    const { findByTestId } = render(<OrgMlFeaturesCard orgId="o1" settings={{}} onSave={vi.fn(async () => true)} />);
    await findByTestId('org-ml-kill-switch-notice');
    expect((await findByTestId('org-ml-anomalies-enabled') as HTMLSelectElement).disabled).toBe(true);
  });
  it('shows a Suggested fixes row with the inherited value and the org override (#6934)', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse({ 'ml.remediation_suggestions.enabled': { enabled: true, inheritedEnabled: true, inheritedSource: 'partner_settings', source: 'partner_settings' } }));
    const { getByTestId, findByText } = render(<OrgMlFeaturesCard orgId="o1" settings={{}} onSave={vi.fn(async () => true)} />);
    expect((getByTestId('org-ml-remediation-suggestions-enabled') as HTMLSelectElement).value).toBe('inherit');
    await findByText((text) => text.startsWith('orgSettingsPage.ai.mlFeatures.inheritOn') && text.includes('fromPartner'));

    const { getAllByTestId } = render(
      <OrgMlFeaturesCard orgId="o1" settings={{ ml: { remediation_suggestions: { enabled: false } } }} onSave={vi.fn(async () => true)} />,
    );
    expect((getAllByTestId('org-ml-remediation-suggestions-enabled').at(-1) as HTMLSelectElement).value).toBe('off');
  });

  it('scopes the kill switch per section: a remediation kill switch locks only the Suggested fixes row (#6934)', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse({ 'ml.remediation_suggestions.enabled': { source: 'global_kill_switch' } }));
    const { findByTestId, getByTestId, queryByTestId } = render(<OrgMlFeaturesCard orgId="o1" settings={{}} onSave={vi.fn(async () => true)} />);
    await findByTestId('org-ml-remediation-kill-switch-notice');
    expect((getByTestId('org-ml-remediation-suggestions-enabled') as HTMLSelectElement).disabled).toBe(true);
    expect(queryByTestId('org-ml-kill-switch-notice')).toBeNull();
    expect((getByTestId('org-ml-anomalies-enabled') as HTMLSelectElement).disabled).toBe(false);
  });

  it('an anomalies kill switch does not lock the Suggested fixes row (#6934)', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse({ 'ml.anomalies.enabled': { source: 'global_kill_switch' } }));
    const { findByTestId, getByTestId, queryByTestId } = render(<OrgMlFeaturesCard orgId="o1" settings={{}} onSave={vi.fn(async () => true)} />);
    await findByTestId('org-ml-kill-switch-notice');
    expect(queryByTestId('org-ml-remediation-kill-switch-notice')).toBeNull();
    expect((getByTestId('org-ml-remediation-suggestions-enabled') as HTMLSelectElement).disabled).toBe(false);
  });
});

describe('OrgMlFeaturesCard: with a screen reader and the keyboard', () => {
  it('names each list by its label, with what it does as the description', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse());
    const { getByLabelText } = render(<OrgMlFeaturesCard orgId="o1" settings={{}} onSave={vi.fn(async () => true)} />);
    const key = 'orgSettingsPage.ai.mlFeatures';
    for (const [label, description, testId] of [
      ['anomaliesEnabled', 'anomaliesEnabledDescription', 'org-ml-anomalies-enabled'],
      ['createAlerts', 'createAlertsDescription', 'org-ml-anomalies-create-alerts'],
      ['remediation.enabled', 'remediation.enabledDescription', 'org-ml-remediation-suggestions-enabled'],
    ]) {
      const select = getByLabelText(`${key}.${label}`);
      expect(select).toHaveAttribute('data-testid', testId);
      expect(select).toHaveAccessibleDescription(`${key}.${description}`);
    }
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
  });

  it('keeps the focus in the list while its choice is saved, and takes no second choice meanwhile', async () => {
    fetchWithAuth.mockResolvedValue(flagsResponse());
    let finish!: (ok: boolean) => void;
    const onSave = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    const { getByTestId } = render(<OrgMlFeaturesCard orgId="o1" settings={{}} onSave={onSave} />);
    const select = getByTestId('org-ml-anomalies-enabled') as HTMLSelectElement;
    select.focus();
    fireEvent.change(select, { target: { value: 'on' } });
    expect(select).not.toBeDisabled();
    expect(select).toHaveAttribute('aria-disabled', 'true');
    expect(select).toHaveFocus();
    fireEvent.change(select, { target: { value: 'off' } });
    fireEvent.change(getByTestId('org-ml-anomalies-create-alerts'), { target: { value: 'off' } });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(select.value).toBe('on');
    finish(true);
    await waitFor(() => expect(select).not.toHaveAttribute('aria-disabled'));
    expect(select).toHaveFocus();
  });
});
