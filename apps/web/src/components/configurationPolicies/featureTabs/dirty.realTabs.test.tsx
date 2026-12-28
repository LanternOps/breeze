import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The unsaved-changes flag (#12469) through real tabs and the real
// useFeatureLink: only fetchWithAuth and the toast are stubbed. One tab of each
// save style: HardwareMonitoringTab passes `() => void persist()`, WarrantyTab
// passes its async handleSave.
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: { user: null }) => unknown) => selector({ user: null }),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

import { fetchWithAuth } from '../../../stores/auth';
import { i18n } from '@/lib/i18n';
import { useFeaturesStore } from '../../../stores/featuresStore';
import { FeatureDirtyReporterContext } from './featureEditing';
import HardwareMonitoringTab from './HardwareMonitoringTab';
import WarrantyTab from './WarrantyTab';
import type { FeatureTabProps } from './types';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 400): Response =>
  ({ ok, status, statusText: 'x', json: vi.fn().mockResolvedValue(payload), headers: new Headers() }) as unknown as Response;

const props = (featureType: 'hardware_monitoring' | 'warranty'): FeatureTabProps => ({
  policyId: 'pol-1',
  existingLink: { id: `l-${featureType}`, featureType, featurePolicyId: null, inlineSettings: {} },
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
});

async function saveWithResponse(response: Response) {
  // The shell uses the saving render to distinguish a sent request from local validation.
  const request = Promise.withResolvers<Response>();
  fetchMock.mockReturnValueOnce(request.promise);
  const button = screen.getByRole('button', { name: 'Save' });
  fireEvent.click(button);
  expect(button).toBeDisabled();
  await act(async () => request.resolve(response));
  expect(button).toBeEnabled();
}

describe('unsaved changes through real tabs (#12469)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // WarrantyTab reads /config for a hidden feature; a settled store keeps that request out of fetchMock.
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['hp_warranty_collection'] });
    await i18n.changeLanguage('en');
  });

  it.each([
    ['HardwareMonitoringTab (void persist)', 'hardware_monitoring' as const, HardwareMonitoringTab],
    ['WarrantyTab (async handleSave)', 'warranty' as const, WarrantyTab],
  ])('%s: a good save clears the flag, a refused one keeps it', async (_name, featureType, Tab) => {
    const report = vi.fn();
    render(
      <FeatureDirtyReporterContext.Provider value={report}>
        <Tab {...props(featureType)} />
      </FeatureDirtyReporterContext.Provider>,
    );
    const field = screen.getAllByRole('spinbutton')[0];

    // Refused by the server: stays dirty.
    fireEvent.change(field, { target: { value: '15' } });
    expect(report).toHaveBeenLastCalledWith(true);
    report.mockClear();
    await saveWithResponse(json({ error: 'Nope' }, false, 400));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('save-blocked-hint')).toHaveTextContent('Nope');
    expect(report).not.toHaveBeenCalledWith(false);

    // Accepted: clean.
    await saveWithResponse(json({ data: { id: `l-${featureType}`, featureType, featurePolicyId: null, inlineSettings: {} } }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenLastCalledWith(false);
  });
});

describe('Change for this policy through a real tab (#12470)', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['hp_warranty_collection'] });
    await i18n.changeLanguage('en');
  });

  it('unlocking writes nothing; Save then creates this policy\'s own link once', async () => {
    const onLinkChanged = vi.fn();
    render(
      <WarrantyTab
        policyId="pol-1"
        existingLink={undefined}
        parentLink={{ id: 'l-parent', featureType: 'warranty', featurePolicyId: null, inlineSettings: {} }}
        linkedPolicyId="pol-parent"
        onLinkChanged={onLinkChanged}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('feature-tab-change-for-policy'));
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
    await saveWithResponse(json({ data: { id: 'l-own', featureType: 'warranty', featurePolicyId: null, inlineSettings: {} } }));
    expect(onLinkChanged).toHaveBeenCalledWith(expect.objectContaining({ id: 'l-own' }), 'warranty');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/configuration-policies/pol-1/features');
    expect(init.method).toBe('POST');
  });
});
