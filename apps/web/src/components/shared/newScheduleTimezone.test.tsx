/** #15049: every form starts a new schedule in the partner's zone, and leaves a stored one alone. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PARTNER_ZONE = 'America/Denver';
vi.mock('../../lib/defaultTimezone', () => ({
  browserTimezone: () => 'Europe/Paris',
  getPartnerTimezone: async () => 'America/Denver',
}));
const save = vi.hoisted(() => vi.fn());
vi.mock('../configurationPolicies/featureTabs/useFeatureLink', () => ({
  useFeatureLink: () => ({ save, remove: vi.fn(), saving: false, error: undefined, clearError: vi.fn() }),
}));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth }));

import AutomationTab from '../configurationPolicies/featureTabs/AutomationTab';
import MaintenanceTab from '../configurationPolicies/featureTabs/MaintenanceTab';
import SensitiveDataTab from '../configurationPolicies/featureTabs/SensitiveDataTab';
import type { FeatureLink } from '../configurationPolicies/featureTabs/types';
import DiscoveryProfileForm from '../discovery/DiscoveryProfileForm';
import { formScheduleToApi, scheduleToForm } from '../discovery/discoveryProfileEdit';
import BusinessHoursForm from '../settings/BusinessHoursForm';

const link = (featureType: string, inlineSettings: Record<string, unknown>) =>
  ({ id: 'link-1', featureType, featurePolicyId: null, inlineSettings }) as FeatureLink;
const tab = { policyId: 'policy-1', linkedPolicyId: null, onLinkChanged: vi.fn() };
const saved = () => save.mock.calls[0]![1].inlineSettings;
const pressSave = () => fireEvent.click(screen.getByRole('button', { name: /^save$/i }));
/** Lets the read of the partner's zone finish. */
const settle = () => act(async () => { await Promise.resolve(); });

beforeEach(() => {
  save.mockReset().mockResolvedValue(link('x', {}));
  fetchWithAuth.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [] }) });
});

describe.each([
  ['sensitive data', SensitiveDataTab, 'sensitive_data'],
  ['maintenance', MaintenanceTab, 'maintenance'],
] as const)('%s tab', (_name, Tab, type) => {
  it('saves new settings in the partner zone', async () => {
    render(<Tab {...tab} existingLink={undefined} />);
    await settle();
    pressSave();
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(saved().timezone).toBe(PARTNER_ZONE);
  });

  it('keeps the stored zone', async () => {
    render(<Tab {...tab} existingLink={link(type, { timezone: 'Asia/Tokyo' })} />);
    await settle();
    pressSave();
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(saved().timezone).toBe('Asia/Tokyo');
  });
});

it('sensitive data: stored settings without a zone stay in UTC', async () => {
  render(<SensitiveDataTab {...tab} existingLink={link('sensitive_data', { scheduleType: 'cron', cron: '0 2 * * *' })} />);
  await settle();
  pressSave();
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(saved().timezone).toBe('UTC');
});

describe('automation tab', () => {
  it('starts a new item and an added schedule in the partner zone', async () => {
    render(<AutomationTab {...tab} existingLink={undefined} />);
    await settle();
    fireEvent.click(screen.getAllByRole('button', { name: /add automation/i })[0]!);
    await settle();
    fireEvent.click(screen.getByTestId('automation-0-add-schedule'));
    for (const index of [0, 1]) {
      expect(screen.getByTestId(`automation-0-trigger-${index}-timezone-trigger`)).toHaveTextContent(PARTNER_ZONE);
    }
  });

  it('shows UTC for a stored schedule without a zone', async () => {
    render(<AutomationTab {...tab} existingLink={link('automation', {
      items: [{ name: 'Old', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', actions: [{ type: 'run_script' }] }],
    })} />);
    await settle();
    fireEvent.click(screen.getByText('Old'));
    expect(screen.getByTestId('automation-0-trigger-0-timezone-trigger')).toHaveTextContent('UTC');
  });
});

describe('discovery profile', () => {
  const zone = () => screen.getByTestId('discovery-profile-timezone-trigger');
  const sites = [
    { id: 's-1', name: 'Never set', timezone: 'UTC' },
    { id: 's-2', name: 'Tokyo', timezone: 'Asia/Tokyo' },
  ];

  it('starts in the partner zone and follows the zone of the chosen site', async () => {
    render(<DiscoveryProfileForm sites={sites} onSubmit={vi.fn()} />);
    await waitFor(() => expect(zone()).toHaveTextContent(PARTNER_ZONE));
    const site = screen.getByTestId('discovery-profile-site-select');
    fireEvent.change(site, { target: { value: 's-2' } });
    expect(zone()).toHaveTextContent('Asia/Tokyo');
    fireEvent.change(site, { target: { value: 's-1' } });
    expect(zone()).toHaveTextContent(PARTNER_ZONE);
  });

  it('is not unsaved work because the partner zone arrived', async () => {
    const onDirtyChange = vi.fn();
    render(<DiscoveryProfileForm sites={sites} onDirtyChange={onDirtyChange} />);
    await waitFor(() => expect(zone()).toHaveTextContent(PARTNER_ZONE));
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
  });

  it('reads a stored cron without a zone as UTC, and leaves the zone open for a profile without one', () => {
    const stored = scheduleToForm({ type: 'cron', cron: '00 02 * * *' });
    expect(stored.timezone).toBe('UTC');
    expect(formScheduleToApi(stored)).toMatchObject({ timezone: 'UTC' });
    expect(scheduleToForm({ type: 'manual' }).timezone).toBe('');
  });
});

describe('business hours', () => {
  const props = { orgs: [], forcedOrgId: null, onSaved: vi.fn(), onCancel: vi.fn() };
  it('starts a new calendar in the partner zone', async () => {
    render(<BusinessHoursForm {...props} calendar={null} />);
    await waitFor(() => expect(screen.getByTestId('business-hours-timezone-trigger')).toHaveTextContent(PARTNER_ZONE));
  });

  it('keeps the zone of a stored calendar', async () => {
    const calendar = { id: 'c-1', name: 'Office', currentRevision: { timezone: 'Asia/Tokyo', intervals: [] } };
    render(<BusinessHoursForm {...props} calendar={calendar as never} />);
    await settle();
    expect(screen.getByTestId('business-hours-timezone-trigger')).toHaveTextContent('Asia/Tokyo');
  });
});
