/** The tabs of a device whose reads ask for more than devices:read. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceDetails from './DeviceDetails';
import type { Device } from './deviceTypes';
import { useAuthStore } from '../../stores/auth';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(async () => new Response('{}', { status: 404 })),
}));
vi.mock('./DeviceOverviewState', () => ({ default: () => <div data-testid="view">overview</div> }));
vi.mock('./DeviceScriptHistory', () => ({ default: () => <div data-testid="view">scripts</div> }));
vi.mock('../aiOperator/OperatorTaskActivityFeed', () => ({ default: () => <div data-testid="view">operator-tasks</div> }));
vi.mock('../topology/TopologyEntry', () => ({ default: () => <div data-testid="view">topology</div> }));

const device = {
  id: 'device-1', hostname: 'edge-01', displayName: 'Edge', os: 'linux', osVersion: '24.04', status: 'online', cpuPercent: 1,
  ramPercent: 1, lastSeen: '2026-02-09T10:00:00.000Z', orgId: 'org-1', orgName: 'Example', siteId: 'site-1', siteName: 'HQ', agentVersion: '1.0.0',
} as Device;

const signIn = (...grants: Array<[string, string]>) =>
  useAuthStore.setState({
    user: {
      id: 'u1', email: 'reader@example.com', name: 'Reader', mfaEnabled: true,
      permissions: grants.length ? grants.map(([resource, action]) => ({ resource, action })) : undefined,
    } as never,
  });
const open = (hash: string) => history.replaceState(null, '', `/devices/device-1${hash}`);
const view = () => screen.getByTestId('view').textContent;
/** jsdom measures nothing, so every other tab is under More. */
const offered = () => {
  if (!screen.queryByTestId('device-tab-details')) fireEvent.click(screen.getByTestId('device-tab-more'));
  return ['operator-tasks', 'topology', 'scripts'].filter((tab) => screen.queryByTestId(`device-tab-${tab}`) !== null);
};

beforeEach(() => open(''));
afterEach(() => history.replaceState(null, '', '/'));

describe('the tabs of a device by permission', () => {
  it.each([
    ['ai_agents', 'operator-tasks'],
    ['topology', 'topology'],
    ['scripts', 'scripts'],
  ])('%s:read brings the tab %s, and only that one', (resource, tab) => {
    signIn(['devices', 'read'], [resource, 'read']);
    open(`#${tab}`);
    render(<DeviceDetails device={device} />);
    expect(view()).toBe(tab);
    expect(offered()).toEqual([tab]);
  });

  it.each(['operator-tasks', 'topology', 'scripts/exec-1'])('a link to #%s opens the overview for a person who may only read devices', async (hash) => {
    signIn(['devices', 'read']);
    open(`#${hash}`);
    render(<DeviceDetails device={device} />);
    await waitFor(() => expect(window.location.hash).toBe('#overview'));
    expect(view()).toBe('overview');
    expect(offered()).toEqual([]);
  });

  it('keeps a link while the permissions are not known, and opens it once they are', () => {
    signIn();
    open('#scripts/exec-1');
    render(<DeviceDetails device={device} />);
    expect(window.location.hash).toBe('#scripts/exec-1');
    act(() => signIn(['devices', 'read'], ['scripts', 'read']));
    expect(view()).toBe('scripts');
    expect(window.location.hash).toBe('#scripts/exec-1');
  });
});
