import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import * as shared from '@breeze/shared';
import { i18n, loadLocale } from '../../lib/i18n';
import { RecordOrgProvider } from '@/hooks/useRecordOrg';

const auth = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' as const }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: auth.fetchWithAuth }));

import DeviceEffectiveConfigTab from './DeviceEffectiveConfigTab';
import { FEATURE_META } from '../configurationPolicies/featureTabs/types';

const ID = '0277b48e-bfc6-4e21-94de-6aacc6f667a7';
const json = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: '', json: async () => body });
const feature = (featureType: string, over: Record<string, unknown> = {}) => ({
  featureType, featurePolicyId: null, inlineSettings: null, sourceLevel: 'organization', sourceTargetId: 'org-1',
  sourcePolicyId: 'pol-1', sourcePolicyName: 'Standard', sourcePriority: 0, ...over,
});
/** One policy with these features; `other` answers every other read. */
function serve(features: ReturnType<typeof feature>[], other: (url: string) => unknown = () => json({}, 404)) {
  auth.fetchWithAuth.mockImplementation(async (url: string) =>
    url.startsWith('/configuration-policies/effective/')
      ? json({
          deviceId: 'dev-1',
          features: Object.fromEntries(features.map((f) => [f.featureType, f])),
          inheritanceChain: [{ level: 'organization', targetId: 'org-1', policyId: 'pol-1', policyName: 'Standard', priority: 0, featureTypes: features.map((f) => f.featureType) }],
        })
      : other(url));
}
const card = async (name: string) =>
  (await screen.findByRole('heading', { level: 4, name })).closest('div.rounded-lg') as HTMLElement;

describe('DeviceEffectiveConfigTab names what applies', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('remote access and privileged access have a card and a name in the table', async () => {
    serve([
      feature('remote_access', { inlineSettings: { webrtcDesktop: false } }),
      feature('pam', { inlineSettings: { uacInterceptionEnabled: true } }),
    ]);
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    expect(await card('Remote Access')).toHaveTextContent('Remote desktop: no');
    expect(await card('Privileged Access')).toHaveTextContent('UAC capture enabled: yes');
    const chips = within(screen.getByRole('table')).getAllByTestId('chain-feature-contributed').map((el) => el.textContent);
    expect(chips).toEqual(['Remote Access', 'Privileged Access']);
  });

  it('their Breeze Defaults are neither a card nor "not enforced"', async () => {
    serve([feature('patch'), feature('pam', { sourceLevel: 'default' }), feature('warranty', { sourceLevel: 'default' })]);
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    expect(await screen.findByTestId('effective-config-not-enforced')).toHaveTextContent('Warranty');
    expect(screen.getByTestId('effective-config-not-enforced')).not.toHaveTextContent('Privileged Access');
    expect(screen.queryByRole('heading', { level: 4, name: 'Privileged Access' })).toBeNull();
  });

  it('a linked item stands by its name, not by the start of its id', async () => {
    serve([feature('software_policy', { featurePolicyId: ID })], (url) =>
      url === `/software-policies/${ID}` ? json({ data: { id: ID, name: 'Approved browsers' } }) : json({}, 404));
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    expect(await screen.findByTestId('effective-config-linked-software_policy')).toHaveTextContent('Linked: Approved browsers');
    expect(document.body.textContent).not.toContain(ID.slice(0, 8));
  });

  it('an older backup link names its destination', async () => {
    serve([feature('backup', { featurePolicyId: ID })], (url) =>
      url === `/backup/configs/${ID}` ? json({ id: ID, name: 'Office NAS' }) : json({}, 404));
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    expect(await screen.findByTestId('effective-config-linked-backup')).toHaveTextContent('Linked: Office NAS');
  });

  it('a linked item is read for the organization of the device, not the one in the header', async () => {
    serve([feature('software_policy', { featurePolicyId: ID })], () => json({ data: { id: ID, name: 'Approved browsers' } }));
    render(<RecordOrgProvider value="org-of-device"><DeviceEffectiveConfigTab deviceId="dev-1" /></RecordOrgProvider>);
    expect(await screen.findByTestId('effective-config-linked-software_policy')).toHaveTextContent('Linked: Approved browsers');
    expect(auth.fetchWithAuth).toHaveBeenCalledWith(`/software-policies/${ID}`, expect.objectContaining({ orgIdOverride: 'org-of-device' }));
  });

  it('a name that cannot be read says so', async () => {
    serve([feature('software_policy', { featurePolicyId: ID })], () => json({}, 403));
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    expect(await screen.findByTestId('effective-config-linked-software_policy')).toHaveTextContent('its name could not be read');
  });

  it('does not call an item deleted whose route has no read of one item', async () => {
    serve([feature('sensitive_data', { featurePolicyId: ID })]);
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    expect(await screen.findByTestId('effective-config-linked-sensitive_data')).toHaveTextContent('its name could not be read');
    expect(auth.fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('shows no schedule for sensitive data: the policy starts no scan', async () => {
    serve([feature('sensitive_data', { inlineSettings: {
      scheduleType: 'cron', intervalMinutes: 60, cron: '0 2 * * *', timezone: 'UTC', detectionClasses: ['credential', 'pci'], workers: 4,
    } })]);
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const lines = within(await card('Data Discovery')).getAllByRole('listitem').map((li) => li.textContent);
    expect(lines).toEqual(['Detection classes: 2 items', 'Workers: 4']);
  });

  it('settings and feature lines speak the language of the page', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    serve([feature('maintenance', { inlineSettings: { windowStart: '18:00', durationHours: 3, recurrence: 'weekly', dayOfWeek: 'sat', suppressAlerts: true } })]);
    render(<DeviceEffectiveConfigTab deviceId="dev-1" />);
    const lines = within(await card('Wartung')).getAllByRole('listitem').map((li) => li.textContent);
    expect(lines).toEqual(['Beginn des Fensters: 18:00', 'Dauer (Stunden): 3', 'Wiederholung: wöchentlich am Samstag', 'Warnungen unterdrücken: ja']);
    expect(FEATURE_META.patch.description).toBe('Einstellungen für das Patch-Management');
  });

  it('every stored setting has a translated name', () => {
    const shapeOf = (schema: any): Record<string, unknown> | undefined => {
      let node = schema;
      for (let i = 0; i < 8 && node && !node.shape; i++) node = node._def?.innerType ?? node._def?.in;
      return node?.shape;
    };
    const keys = new Set(Object.keys(shared.SECURITY_SCAN_SETTINGS_DEFAULTS));
    for (const [name, schema] of Object.entries(shared)) {
      if (/InlineSettingsSchema$/.test(name)) for (const key of Object.keys(shapeOf(schema) ?? {})) keys.add(key);
    }
    expect(keys.size).toBeGreaterThan(90);
    // Never listed by name: objects, the maintenance day (part of the recurrence),
    // and the settings of the two features with their own summary.
    for (const unlisted of ['targets', 'retention', 'hpCmsl', 'dayOfWeek', 'dayOfMonth', 'extraAllow', 'defaultTtlHours', 'remoteRelay', 'catchUpNights', 'reboot']) keys.delete(unlisted);
    const missing = [...keys].filter((key) => !['fields', 'restriction.settings'].some((g) => i18n.exists(`devices:deviceEffectiveConfigTab.${g}.${key}`)));
    expect(missing).toEqual([]);
  });
});
