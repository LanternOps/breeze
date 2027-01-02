/** The one-time password of a reset stays on the page when Back changes the tab. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
const viewer = vi.hoisted(() => ({ user: { id: 'viewer', permissions: [{ resource: '*', action: '*' }] } }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth,
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((select: (s: typeof viewer) => unknown) => select(viewer), { getState: () => viewer, subscribe: () => () => {} }),
}));

import AiRiskDashboard from './AiRiskDashboard';
import { approvalEntryHref } from './approvalEntryLink';

const PASSWORD = 'Tmp-Pass-1234!';
const row = {
  id: 'a', sessionId: 's1', toolName: 'm365_reset_password', status: 'completed', toolInput: {}, approvedBy: null, approvedAt: null,
  durationMs: null, errorMessage: null, createdAt: new Date().toISOString(), completedAt: null, intentId: 'intent-a', tempPasswordState: 'available',
};
let giveSecret: () => void;
const goTo = (hash: string) => act(async () => {
  window.history.replaceState(window.history.state, '', `#${hash}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});

beforeEach(() => {
  const secret = new Promise<void>((resolve) => { giveSecret = resolve; });
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => {
    if (url.endsWith('/reveal-secret')) {
      await secret;
      return { ok: true, status: 200, json: async () => ({ data: { temporaryPassword: PASSWORD } }) };
    }
    return { ok: true, status: 200, json: async () => ({ summary: { total: 1, byStatus: {}, byTool: [] }, timeSeries: [], executions: [row], data: [] }) };
  });
  window.location.hash = approvalEntryHref('intent-a').split('#')[1]!;
});

it('stays until Done while the tab changes, and is in no address', async () => {
  render(<AiRiskDashboard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Reveal temporary password' }));
  await act(async () => giveSecret());
  expect(await screen.findByTestId('temp-password-value')).toHaveValue(PASSWORD);

  await goTo('guardrails');
  expect(screen.getByTestId('temp-password-value')).toHaveValue(PASSWORD);
  expect(window.location.href).not.toContain(PASSWORD);
  await goTo('approvals');
  expect(await screen.findAllByTestId('temp-password-value')).toHaveLength(1);

  fireEvent.click(screen.getByTestId('temp-password-done'));
  expect(screen.queryByTestId('temp-password-value')).toBeNull();
  expect(document.body.innerHTML).not.toContain(PASSWORD);
});

it('shows an answer that comes after the tab has changed', async () => {
  render(<AiRiskDashboard />);
  fireEvent.click(await screen.findByRole('button', { name: 'Reveal temporary password' }));
  await goTo('guardrails');
  await act(async () => giveSecret());
  expect(await screen.findByTestId('temp-password-value')).toHaveValue(PASSWORD);
  expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).endsWith('/reveal-secret'))).toHaveLength(1);
});
