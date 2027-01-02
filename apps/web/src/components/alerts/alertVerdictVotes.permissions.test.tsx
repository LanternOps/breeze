import { render, screen } from '@testing-library/react';
import '../../lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ granted: new Set<string>(), fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => h.granted.has(`${r}:${a}`) }),
  hasPermission: (_p: unknown, r: string, a: string) => h.granted.has(`${r}:${a}`),
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => h.fetchWithAuth(...args),
}));

import AlertDetailPage from './AlertDetailPage';
import AlertDetails from './AlertDetails';
import AlertList, { type Alert } from './AlertList';

const alert: Alert = {
  id: 'a-1', title: 'CPU high', message: 'CPU over 90%', severity: 'critical', status: 'active',
  deviceId: 'd-1', deviceName: 'web-01', triggeredAt: '2026-08-24T16:00:00Z',
  aiVerdict: {
    id: 'verdict-1', classification: 'actionable', confidence: 0.72, rationale: 'Climbs steadily.', patternKind: null,
    feedback: null, feedbackBy: null, suggestedIntentId: null, createdAt: '2026-08-28T00:00:00Z',
  },
};

const places: [string, () => void][] = [
  ['the list', () => void render(<AlertList total={1} page={1} onPageChange={vi.fn()} alerts={[alert]} />)],
  ['the panel', () => void render(<AlertDetails alert={alert} isOpen onClose={() => {}} />)],
  ['the page', () => void render(<AlertDetailPage alertId={alert.id} />)],
];
const votes = () => screen.queryAllByRole('button', { name: /helpful|verdict|correct/i });

beforeEach(() => {
  h.granted.clear();
  h.fetchWithAuth.mockReset();
  h.fetchWithAuth.mockImplementation(async (url: string) =>
    new Response(JSON.stringify(String(url).endsWith('/tickets') ? { data: [] } : alert)));
});

describe.each(places)('the votes on an AI verdict in %s', (_place, show) => {
  it('are not offered without ai_agents:read, the verdict itself is', async () => {
    h.granted.add('alerts:read').add('alerts:acknowledge').add('alerts:write');
    show();
    expect((await screen.findAllByTestId('alert-verdict-badge')).length).toBeGreaterThan(0);
    expect(votes()).toHaveLength(0);
  });

  it('are offered with it', async () => {
    h.granted.add('ai_agents:read');
    show();
    await screen.findAllByTestId('alert-verdict-badge');
    expect(votes()).toHaveLength(2);
  });
});
