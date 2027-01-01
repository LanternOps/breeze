import { describe, expect, it, vi } from 'vitest';

vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
  deleteItemAsync: vi.fn(async () => undefined),
}));

vi.mock('../services/serverConfig', () => ({
  getServerUrl: async () => 'http://localhost:3001',
}));

vi.mock('../services/installationId', () => ({
  getOrCreateInstallationId: async () => 'install-test',
}));

// services/api now imports @sentry/react-native (#2707 header-loss breadcrumb);
// mock it so this jsdom-less suite doesn't pull real react-native in.
vi.mock('@sentry/react-native', () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

import reducer, {
  blockPairedDevice,
  fetchPairedDevices,
  revokeConnectedAppAsync,
  fetchConnectedApps,
  clearLifecycleErrors,
  resetLifecycle,
} from './lifecycleSlice';
import type { PairedMobileDevice } from '../services/mobileDevices';
import type { ConnectedApp } from '../services/connectedApps';

const initial = reducer(undefined, { type: '@@INIT' });

describe('lifecycleSlice — reducers', () => {
  it('clearLifecycleErrors clears both error fields', () => {
    const seeded = { ...initial, devicesError: 'x', appsError: 'y' };
    const next = reducer(seeded, clearLifecycleErrors());
    expect(next.devicesError).toBeNull();
    expect(next.appsError).toBeNull();
  });

  it('resetLifecycle drops devices and apps', () => {
    const seeded = {
      ...initial,
      devices: [{
        id: 'd-1',
        deviceId: 'inst-1',
        platform: 'ios' as const,
        model: null,
        osVersion: null,
        appVersion: null,
        lastActiveAt: null,
        status: 'active' as const,
        blockedAt: null,
        blockedReason: null,
        createdAt: new Date().toISOString(),
        isCurrent: false,
      }],
    };
    const next = reducer(seeded, resetLifecycle());
    expect(next.devices).toHaveLength(0);
    expect(next.apps).toHaveLength(0);
  });
});

describe('lifecycleSlice — fetch + block lifecycle', () => {
  it('fetchPairedDevices.fulfilled stores devices and clears loading', () => {
    const payload: PairedMobileDevice[] = [{
        id: 'd-1',
        deviceId: 'inst-1',
        platform: 'ios',
        model: 'iPhone',
        osVersion: '18',
        appVersion: '1.0',
        lastActiveAt: null,
        status: 'active',
        blockedAt: null,
        blockedReason: null,
        createdAt: new Date().toISOString(),
        isCurrent: true,
      }];
    const loading = reducer(initial, fetchPairedDevices.pending('r'));
    const next = reducer(loading, fetchPairedDevices.fulfilled(payload, 'r'));
    expect(next.devicesLoading).toBe(false);
    expect(next.devices).toHaveLength(1);
    expect(next.devices[0].isCurrent).toBe(true);
  });

  it('blockPairedDevice.fulfilled marks the matching device blocked in place', () => {
    const seeded = {
      ...initial,
      pendingDeviceId: 'd-2',
      devices: [
        {
          id: 'd-1',
          deviceId: 'inst-1',
          platform: 'ios' as const,
          model: null,
          osVersion: null,
          appVersion: null,
          lastActiveAt: null,
          status: 'active' as const,
          blockedAt: null,
          blockedReason: null,
          createdAt: '',
          isCurrent: true,
        },
        {
          id: 'd-2',
          deviceId: 'inst-2',
          platform: 'android' as const,
          model: null,
          osVersion: null,
          appVersion: null,
          lastActiveAt: null,
          status: 'active' as const,
          blockedAt: null,
          blockedReason: null,
          createdAt: '',
          isCurrent: false,
        },
      ],
    };

    const action = { type: blockPairedDevice.fulfilled.type, payload: 'd-2' };
    const next = reducer(seeded, action);
    expect(next.pendingDeviceId).toBeNull();
    expect(next.devices[0].status).toBe('active');
    expect(next.devices[1].status).toBe('blocked');
    expect(next.devices[1].blockedAt).not.toBeNull();
  });

  it('blockPairedDevice.rejected clears pending and is not mistaken for a list that could not be read', () => {
    const seeded = { ...initial, pendingDeviceId: 'd-1' };
    const action = { type: blockPairedDevice.rejected.type, payload: 'boom' };
    const next = reducer(seeded, action);
    expect(next.pendingDeviceId).toBeNull();
    expect(next.devicesError).toBeNull();
  });
});

describe('lifecycleSlice — connected apps', () => {
  it('fetchConnectedApps.fulfilled stores apps', () => {
    const payload = [
        {
          clientId: 'claude',
          displayName: 'Claude Desktop',
          createdAt: '',
          lastUsedAt: null,
          lastApprovalDecidedAt: null,
          revokedAt: null,
        },
      ];
    const next = reducer(
      reducer(initial, fetchConnectedApps.pending('r')),
      fetchConnectedApps.fulfilled(payload, 'r'),
    );
    expect(next.apps).toHaveLength(1);
  });

  it('revokeConnectedAppAsync.fulfilled stamps revokedAt on the matching client', () => {
    const seeded = {
      ...initial,
      pendingAppId: 'claude',
      apps: [
        {
          clientId: 'claude',
          displayName: 'Claude Desktop',
          createdAt: '',
          lastUsedAt: null,
          lastApprovalDecidedAt: null,
          revokedAt: null,
        },
      ],
    };
    const action = { type: revokeConnectedAppAsync.fulfilled.type, payload: 'claude' };
    const next = reducer(seeded, action);
    expect(next.apps[0].revokedAt).not.toBeNull();
    expect(next.pendingAppId).toBeNull();
  });
});

describe('lifecycleSlice — what a list knows about itself', () => {
  const device = (id: string): PairedMobileDevice => ({
    id, deviceId: id, platform: 'ios', model: null, osVersion: null, appVersion: null, lastActiveAt: null,
    status: 'active', blockedAt: null, blockedReason: null, createdAt: '', isCurrent: false,
  });
  const app = (clientId: string): ConnectedApp => ({
    clientId, displayName: clientId, createdAt: '', lastUsedAt: null, lastApprovalDecidedAt: null, revokedAt: null,
  });

  it('is only "loaded" once an answer arrived, not after a failure', () => {
    let s = reducer(initial, fetchPairedDevices.pending('r1'));
    s = reducer(s, fetchConnectedApps.pending('r2'));
    expect([s.devicesLoaded, s.appsLoaded]).toEqual([false, false]);
    s = reducer(s, fetchPairedDevices.rejected(null, 'r1', undefined, 'offline'));
    s = reducer(s, fetchConnectedApps.fulfilled([], 'r2'));
    expect([s.devicesLoaded, s.devicesError, s.devicesLoading]).toEqual([false, 'offline', false]);
    expect([s.appsLoaded, s.appsError]).toEqual([true, null]);
  });

  it('ignores an older answer that arrives after a newer one', () => {
    let s = reducer(initial, fetchPairedDevices.pending('old'));
    s = reducer(s, fetchPairedDevices.pending('new'));
    s = reducer(s, fetchPairedDevices.fulfilled([device('new')], 'new'));
    s = reducer(s, fetchPairedDevices.fulfilled([], 'old'));
    expect(s.devices.map((d) => d.id)).toEqual(['new']);

    s = reducer(s, fetchConnectedApps.pending('old'));
    s = reducer(s, fetchConnectedApps.pending('new'));
    s = reducer(s, fetchConnectedApps.rejected(null, 'old', undefined, 'late failure'));
    expect([s.appsLoading, s.appsError]).toEqual([true, null]);
    s = reducer(s, fetchConnectedApps.fulfilled([app('new')], 'new'));
    expect(s.apps.map((a) => a.clientId)).toEqual(['new']);
  });

  it('ignores an answer for the session before a sign-out', () => {
    expect(reducer(initial, fetchPairedDevices.fulfilled([device('other')], 'r')).devices).toEqual([]);
    expect(reducer(initial, fetchConnectedApps.fulfilled([app('other')], 'r')).apps).toEqual([]);
  });

  it('keeps a revocation that was confirmed while the list was being read', () => {
    let s = reducer({ ...initial, devices: [device('lost')], apps: [app('claude')] }, fetchPairedDevices.pending('r'));
    s = reducer(s, fetchConnectedApps.pending('r2'));
    s = reducer(s, blockPairedDevice.fulfilled('lost', 'b', { id: 'lost' }));
    s = reducer(s, revokeConnectedAppAsync.fulfilled('claude', 'b2', { clientId: 'claude' }));
    s = reducer(s, fetchPairedDevices.fulfilled([device('lost'), device('two')], 'r'));
    s = reducer(s, fetchConnectedApps.fulfilled([app('claude')], 'r2'));
    expect(s.devices.map((d) => d.status)).toEqual(['blocked', 'active']);
    expect(s.apps[0].revokedAt).not.toBeNull();
    // The next read is the server's word again.
    s = reducer(s, fetchPairedDevices.pending('r3'));
    s = reducer(s, fetchPairedDevices.fulfilled([device('lost')], 'r3'));
    expect(s.devices[0].status).toBe('active');
  });

  it('a revocation that failed does not say that the list of apps could not be read', () => {
    const s = reducer(initial, revokeConnectedAppAsync.rejected(null, 'r', { clientId: 'x' }, 'boom'));
    expect(s.appsError).toBeNull();
  });
});
