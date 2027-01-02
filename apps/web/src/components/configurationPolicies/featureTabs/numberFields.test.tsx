import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const saveMock = vi.hoisted(() => vi.fn());
vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({ save: saveMock, remove: vi.fn(), saving: false, error: undefined, clearError: vi.fn() }),
}));
vi.mock('../../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })),
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { permissions: [{ resource: '*', action: '*' }] } }),
}));

import ComplianceTab from './ComplianceTab';
import EventLogTab from './EventLogTab';
import PatchTab from './PatchTab';
import SecurityTab from './SecurityTab';
import WarrantyTab from './WarrantyTab';

const props = { policyId: 'policy-1', existingLink: undefined, linkedPolicyId: null, onLinkChanged: vi.fn() };
const saved = () => (saveMock.mock.calls.at(-1)![1] as { inlineSettings: Record<string, unknown> }).inlineSettings;
/** What a person does: the field gets each longer text in turn, then loses focus. */
const type = (field: HTMLInputElement, text: string) => {
  for (let i = 0; i <= text.length; i += 1) {
    fireEvent.change(field, { target: { value: text.slice(0, i) } });
    expect(field.value).toBe(text.slice(0, i));
  }
};

// The fields used to correct the number at every key: with 7 as the smallest
// allowed number, 14 was typed as 1, became 7, and then 74.
describe('number fields of the feature tabs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saveMock.mockResolvedValue(null);
  });

  it('shows and saves the number that was typed, though its first digit alone is too small', async () => {
    render(<EventLogTab {...props} />);
    const field = screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
    type(field, '14');
    fireEvent.blur(field);
    expect(field.value).toBe('14');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saved().retentionDays).toBe(14);
  });

  it('corrects a number outside the range only when the field is left', async () => {
    render(<EventLogTab {...props} />);
    const field = screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
    type(field, '3');
    fireEvent.blur(field);
    expect(field.value).toBe('7');
    type(field, '999');
    fireEvent.blur(field);
    expect(field.value).toBe('365');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saved().retentionDays).toBe(365);
  });

  it('a field left empty shows the number it had', () => {
    render(<WarrantyTab {...props} />);
    const field = screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
    const before = field.value;
    type(field, '');
    fireEvent.blur(field);
    expect(field.value).toBe(before);
  });

  it('the security scan time limit can be typed digit by digit', () => {
    render(<SecurityTab {...props} />);
    const field = screen.getByTestId('security-scan-timeout-minutes') as HTMLInputElement;
    type(field, '45');
    fireEvent.blur(field);
    expect(field.value).toBe('45');
  });

  it('says what a number was changed to and which are allowed, until the next edit', () => {
    render(<EventLogTab {...props} />);
    const field = screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
    type(field, '999');
    expect(screen.queryByTestId('number-corrected')).toBeNull();
    fireEvent.blur(field);
    expect(screen.getByRole('status')).toHaveTextContent('Changed 999 to 365. Allowed: whole numbers from 7 to 365.');
    expect(field).toHaveAccessibleDescription(/Changed 999 to 365/);
    type(field, '30');
    fireEvent.blur(field);
    expect(field.value).toBe('30');
    expect(screen.queryByTestId('number-corrected')).toBeNull();
  });

  it('says so too when the correction is the number that was there before', () => {
    render(<EventLogTab {...props} existingLink={{ id: 'l', featureType: 'event_log', featurePolicyId: null, inlineSettings: { retentionDays: 365 } }} />);
    const field = screen.getAllByRole('spinbutton')[0] as HTMLInputElement;
    type(field, '400');
    fireEvent.blur(field);
    expect(field.value).toBe('365');
    expect(screen.getByTestId('number-corrected')).toHaveTextContent('Changed 400 to 365.');
  });

  // The limits are those of the API schemas: a number it accepts is sent as typed.
  it('sends a compliance check interval of 2880 minutes as typed', async () => {
    render(<ComplianceTab {...props} existingLink={{ id: 'l', featureType: 'compliance', featurePolicyId: null, inlineSettings: { items: [
      { name: 'Rules', enforcementLevel: 'monitor', checkIntervalMinutes: 60, rules: [{ type: 'required_software', softwareName: 'Contoso Agent', versionOperator: 'any' }] },
    ] } }} />);
    if (!screen.queryByDisplayValue('60')) fireEvent.click(screen.getByRole('button', { name: /^Rules/ }));
    const field = screen.getByDisplayValue('60') as HTMLInputElement;
    type(field, '2880');
    fireEvent.blur(field);
    expect(field.value).toBe('2880');
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect((saved().items as { checkIntervalMinutes: number }[])[0]!.checkIntervalMinutes).toBe(2880);
  });

  it('sends warranty thresholds of 730 days as typed', async () => {
    render(<WarrantyTab {...props} />);
    for (const field of screen.getAllByRole('spinbutton') as HTMLInputElement[]) {
      type(field, '730');
      fireEvent.blur(field);
      expect(field.value).toBe('730');
    }
    fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    expect(saved()).toMatchObject({ warnDays: 730, criticalDays: 730 });
  });

  it('sends 0 restart postponements as typed', async () => {
    render(<PatchTab {...props} existingLink={{ id: 'l', featureType: 'patch', featurePolicyId: null, inlineSettings: { rebootPolicy: 'if_required', rebootAllowDeferral: true, rebootMaxDeferrals: 3 } }} />);
    const field = await screen.findByTestId('patch-reboot-max-deferrals') as HTMLInputElement;
    type(field, '0');
    fireEvent.blur(field);
    expect(field.value).toBe('0');
    expect(screen.queryByTestId('number-corrected')).toBeNull();
  });
});
