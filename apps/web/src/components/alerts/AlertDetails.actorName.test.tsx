import { render, screen } from '@testing-library/react';
import '../../lib/i18n';
import { describe, it, expect, vi } from 'vitest';

// The drawer renders a remediation panel that fetches on mount; stub it so this
// suite stays focused on the "Acknowledged by" rendering.
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({
  default: () => null,
}));

const held = vi.hoisted(() => ({ permissions: [] as string[], users: [] as string[] | null }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(async (url: string) => (url === '/users' && held.users === null
    ? { ok: false, status: 500, json: async () => ({}) }
    : { ok: true, status: 200, json: async () => ({ data: url === '/users' ? held.users!.map((id) => ({ id })) : [] }) }) as unknown as Response),
}));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: (r: string, a: string) => held.permissions.includes(`${r}:${a}`) }) }));

import AlertDetails from './AlertDetails';
import type { Alert } from './AlertList';

const ACK_USER_ID = '9cea2f85-2da1-445d-88cc-7c404d7504c4';
const RESOLVE_USER_ID = '1f0e3f2c-9a2b-4c7d-9f10-8f6a2b3c4d5e';

const baseAlert: Alert = {
  id: 'a-1',
  title: 'CPU high',
  message: 'CPU over 90%',
  severity: 'critical',
  status: 'acknowledged',
  deviceId: 'd-1',
  deviceName: 'web-01',
  triggeredAt: '2026-08-24T16:00:00Z',
  acknowledgedAt: '2026-08-24T17:00:19Z',
};

function renderDrawer(alert: Alert) {
  return render(<AlertDetails alert={alert} isOpen onClose={() => {}} />);
}

describe('AlertDetails — acknowledged/resolved actor (#3966)', () => {
  it('shows the technician’s name instead of the raw user id', () => {
    const { baseElement: container } = renderDrawer({
      ...baseAlert,
      acknowledgedBy: ACK_USER_ID,
      acknowledgedByName: 'Breeze Admin',
    });

    expect(screen.getByText(/Breeze Admin/)).toBeTruthy();
    expect(container.textContent).not.toContain(ACK_USER_ID);
  });

  it('opens the user from their name, for a reader who may open users', async () => {
    const alert: Alert = {
      ...baseAlert, status: 'resolved', resolvedAt: '2026-08-24T18:00:00Z',
      acknowledgedBy: ACK_USER_ID, acknowledgedByName: 'Breeze Admin', resolvedBy: RESOLVE_USER_ID, resolvedByName: 'Dana Tech',
    };
    held.permissions = ['users:read'];
    held.users = [ACK_USER_ID, RESOLVE_USER_ID];
    const { unmount } = renderDrawer(alert);
    expect(await screen.findByRole('link', { name: 'Breeze Admin' })).toHaveAttribute('href', `/settings/users#${ACK_USER_ID}`);
    expect(screen.getByRole('link', { name: 'Dana Tech' })).toHaveAttribute('href', `/settings/users#${RESOLVE_USER_ID}`);
    unmount();
    held.permissions = [];
    renderDrawer(alert);
    expect(screen.queryByRole('link', { name: 'Breeze Admin' })).toBeNull();
  });

  it('shows the plain name of a person who is not among the users the reader can open', async () => {
    held.permissions = ['users:read'];
    held.users = [RESOLVE_USER_ID];
    renderDrawer({
      ...baseAlert, status: 'resolved', resolvedAt: '2026-08-24T18:00:00Z',
      acknowledgedBy: ACK_USER_ID, acknowledgedByName: 'Partner Technician', resolvedBy: RESOLVE_USER_ID, resolvedByName: 'Dana Tech',
    });
    await screen.findByRole('link', { name: 'Dana Tech' });
    expect(screen.getByText('Partner Technician')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Partner Technician' })).toBeNull();
  });

  it('keeps the raw id available as a tooltip for tooling', () => {
    const { baseElement: container } = renderDrawer({
      ...baseAlert,
      acknowledgedBy: ACK_USER_ID,
      acknowledgedByName: 'Breeze Admin',
    });

    expect(container.querySelector(`[title="${ACK_USER_ID}"]`)).toBeTruthy();
  });

  it('falls back to a generic label — never the UUID — when the name is unknown', () => {
    const { baseElement: container } = renderDrawer({
      ...baseAlert,
      acknowledgedBy: ACK_USER_ID,
      acknowledgedByName: null,
    });

    expect(screen.getByText(/Unknown user/)).toBeTruthy();
    expect(container.textContent).not.toContain(ACK_USER_ID);
  });

  it('omits the "by" clause entirely when no actor id is set', () => {
    renderDrawer({ ...baseAlert, acknowledgedBy: undefined, acknowledgedByName: undefined });

    // Right after an optimistic acknowledge the client has a timestamp but no
    // actor yet — it must not claim an unknown user.
    expect(screen.queryByText(/Unknown user/)).toBeNull();
  });

  it('resolves the resolvedBy actor the same way', () => {
    const { baseElement: container } = renderDrawer({
      ...baseAlert,
      status: 'resolved',
      resolvedAt: '2026-08-24T18:00:00Z',
      resolvedBy: RESOLVE_USER_ID,
      resolvedByName: 'Dana Tech',
    });

    expect(screen.getByText(/Dana Tech/)).toBeTruthy();
    expect(container.textContent).not.toContain(RESOLVE_USER_ID);
  });
});

describe('AlertDetails — resolution reason (#13577)', () => {
  const resolved: Alert = { ...baseAlert, status: 'resolved', resolvedAt: '2026-08-24T18:00:00Z' };

  it('shows Automatically and a readable reason for a system resolve', () => {
    renderDrawer({ ...resolved, resolutionReason: 'source_retired', resolutionNote: 'raw machine text' });
    const info = screen.getByTestId('alert-resolution-info');
    expect(info.textContent).toContain('Automatically');
    expect(info.textContent).toContain('monitor no longer applies');
  });

  it('shows the note for a manual resolve without a raw user id', () => {
    const { baseElement: container } = renderDrawer({
      ...resolved, resolvedBy: RESOLVE_USER_ID, resolvedByName: 'Dana Tech',
      resolutionReason: 'manual', resolutionNote: 'Replaced the disk',
    });
    expect(screen.getByTestId('alert-resolution-info').textContent).toBe('Replaced the disk');
    expect(container.textContent).not.toContain('Automatically');
    expect(container.textContent).not.toContain(RESOLVE_USER_ID);
  });
});
