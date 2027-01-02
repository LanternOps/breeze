import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('./featureTabs/AutomationTab', async () => {
  const { default: FeatureTabShell } = await import('./featureTabs/FeatureTabShell');
  return {
    default: () => (
      <div data-testid="automation-editor">
        <FeatureTabShell title="Automations" description="d" icon={<span />} isConfigured saving={false} onSave={vi.fn()}><input /></FeatureTabShell>
      </div>
    ),
  };
});

import ConfigPolicyDetailPage from './ConfigPolicyDetailPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const GROUP = '11111111-1111-4111-8111-111111111111';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let types: string[];
let filtered: boolean;

beforeEach(() => {
  filtered = false;
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'write' }] } as never });
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    const featureLinks = types.map((featureType) => ({ id: featureType, featureType, featurePolicyId: null, inlineSettings: {} }));
    if (url === '/configuration-policies/pol-1') {
      return json({ id: 'pol-1', name: 'Kiosk policy', status: 'active', orgId: 'org-1', partnerId: null, featureLinks, parentPolicyId: null, parentPolicy: null, childPolicies: [] });
    }
    if (url === '/configuration-policies/pol-1/features') return json({ data: featureLinks });
    if (url === '/configuration-policies/pol-1/reach') {
      return json({ direct: 9, throughChildren: 0, organizations: 1, execution: { direct: 4, throughChildren: 0, groups: [{ id: GROUP, name: 'Kiosks', ...(filtered ? { filtered } : {}) }] } });
    }
    if (url === '/groups/execution-verdicts') {
      return json({ data: [{ groupId: GROUP, execution: { source: 'admissions', memberCount: 9, admitted: 4, proposed: 5, removalProposed: 0 } }] });
    }
    return json({ error: 'not found' }, 404);
  });
});

it.each([
  [['automation'], 'Save · reaches 4 devices'],
  [['automation', 'patch'], 'Save · reaches 9 devices'],
])('with %j on, the automation tab says "%s" and words the reviewed group', async (on, save) => {
  types = on;
  render(<ConfigPolicyDetailPage policyId="pol-1" />);
  fireEvent.click(await screen.findByTestId('config-policy-rail-tab-automation'));
  const editor = await screen.findByTestId('automation-editor');
  await waitFor(() => expect(within(editor).getByRole('button', { name: /^save/i })).toHaveTextContent(save));
  expect(await screen.findByTestId(`group-execution-notice-${GROUP}`)).toHaveTextContent('Kiosks: Runs on 4 admitted devices.');
});

it('names no number for a group that the assignment narrows by a filter', async () => {
  types = ['automation'];
  filtered = true;
  render(<ConfigPolicyDetailPage policyId="pol-1" />);
  fireEvent.click(await screen.findByTestId('config-policy-rail-tab-automation'));
  expect(await screen.findByTestId(`group-execution-notice-${GROUP}`))
    .toHaveTextContent("Kiosks: Runs on the admitted devices that match the assignment's filters.");
});
