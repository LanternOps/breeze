import { createSlice, createAsyncThunk, type PayloadAction } from '@reduxjs/toolkit';

import {
  listMobileDevices,
  blockMobileDevice,
  type PairedMobileDevice,
} from '../services/mobileDevices';
import {
  listConnectedApps,
  revokeConnectedApp,
  type ConnectedApp,
} from '../services/connectedApps';
import { track } from '../lib/analytics';

interface LifecycleState {
  devices: PairedMobileDevice[];
  apps: ConnectedApp[];
  devicesLoading: boolean;
  appsLoading: boolean;
  /** An answer has arrived since sign-in. Without it an empty list means nothing. */
  devicesLoaded: boolean;
  appsLoaded: boolean;
  /** Why the last READ failed. A failed revocation is not a failed read; Settings toasts it. */
  devicesError: string | null;
  appsError: string | null;
  /** The newest read; the answer to any other one is dropped (also one from before a sign-out). */
  devicesRequestId: string | null;
  appsRequestId: string | null;
  /** Revoked while a read was on its way, so that its older answer cannot undo it. */
  devicesRevokedDuringRead: string[];
  appsRevokedDuringRead: string[];
  pendingDeviceId: string | null;
  pendingAppId: string | null;
}

const initialState: LifecycleState = {
  devices: [],
  apps: [],
  devicesLoading: false,
  appsLoading: false,
  devicesLoaded: false,
  appsLoaded: false,
  devicesError: null,
  appsError: null,
  devicesRequestId: null,
  appsRequestId: null,
  devicesRevokedDuringRead: [],
  appsRevokedDuringRead: [],
  pendingDeviceId: null,
  pendingAppId: null,
};

export const fetchPairedDevices = createAsyncThunk<PairedMobileDevice[], void, { rejectValue: string }>(
  'lifecycle/fetchPairedDevices',
  async (_, { rejectWithValue }) => {
    try {
      return await listMobileDevices();
    } catch (err) {
      const e = err as { message?: string };
      return rejectWithValue(e.message ?? 'Failed to load devices');
    }
  }
);

export const blockPairedDevice = createAsyncThunk<
  string,
  { id: string; reason?: string },
  { rejectValue: string }
>('lifecycle/blockPairedDevice', async ({ id, reason }, { rejectWithValue }) => {
  try {
    await blockMobileDevice(id, reason);
    return id;
  } catch (err) {
    const e = err as { message?: string };
    return rejectWithValue(e.message ?? 'Failed to revoke device');
  }
});

export const fetchConnectedApps = createAsyncThunk<ConnectedApp[], void, { rejectValue: string }>(
  'lifecycle/fetchConnectedApps',
  async (_, { rejectWithValue }) => {
    try {
      return await listConnectedApps();
    } catch (err) {
      const e = err as { message?: string };
      return rejectWithValue(e.message ?? 'Failed to load apps');
    }
  }
);

export const revokeConnectedAppAsync = createAsyncThunk<
  string,
  { clientId: string; reason?: string },
  { rejectValue: string }
>('lifecycle/revokeConnectedApp', async ({ clientId, reason }, { rejectWithValue }) => {
  try {
    await revokeConnectedApp(clientId, reason);
    return clientId;
  } catch (err) {
    const e = err as { message?: string };
    return rejectWithValue(e.message ?? 'Failed to revoke app');
  }
});

const lifecycleSlice = createSlice({
  name: 'lifecycle',
  initialState,
  reducers: {
    clearLifecycleErrors(state) {
      state.devicesError = null;
      state.appsError = null;
    },
    resetLifecycle(state) {
      Object.assign(state, initialState);
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(fetchPairedDevices.pending, (state, action) => {
        state.devicesRequestId = action.meta.requestId;
        state.devicesRevokedDuringRead = [];
        state.devicesLoading = true;
        state.devicesError = null;
      })
      .addCase(fetchPairedDevices.fulfilled, (state, action) => {
        if (state.devicesRequestId !== action.meta.requestId) return;
        const revoked = state.devices.filter((x) => state.devicesRevokedDuringRead.includes(x.id));
        state.devicesRequestId = null;
        state.devicesLoading = false;
        state.devicesLoaded = true;
        state.devices = action.payload.map((x) => revoked.find((r) => r.id === x.id) ?? x);
      })
      .addCase(fetchPairedDevices.rejected, (state, action) => {
        if (state.devicesRequestId !== action.meta.requestId) return;
        state.devicesRequestId = null;
        state.devicesLoading = false;
        state.devicesError = action.payload ?? 'Failed to load devices';
      })
      .addCase(blockPairedDevice.pending, (state, action) => {
        state.pendingDeviceId = action.meta.arg.id;
      })
      .addCase(blockPairedDevice.fulfilled, (state, action: PayloadAction<string>) => {
        state.pendingDeviceId = null;
        if (state.devicesLoading) state.devicesRevokedDuringRead.push(action.payload);
        const i = state.devices.findIndex((d) => d.id === action.payload);
        if (i !== -1) {
          const existing = state.devices[i];
          if (existing) {
            // was_current_device tells us whether the user revoked the
            // phone in their hand vs. another paired device. We don't
            // emit the device id or hostname.
            track('device_revoked', { was_current_device: existing.isCurrent === true });
            state.devices[i] = {
              ...existing,
              status: 'blocked',
              blockedAt: new Date().toISOString(),
            };
          }
        }
      })
      .addCase(blockPairedDevice.rejected, (state) => {
        state.pendingDeviceId = null;
      })
      .addCase(fetchConnectedApps.pending, (state, action) => {
        state.appsRequestId = action.meta.requestId;
        state.appsRevokedDuringRead = [];
        state.appsLoading = true;
        state.appsError = null;
      })
      .addCase(fetchConnectedApps.fulfilled, (state, action) => {
        if (state.appsRequestId !== action.meta.requestId) return;
        const revoked = state.apps.filter((x) => state.appsRevokedDuringRead.includes(x.clientId));
        state.appsRequestId = null;
        state.appsLoading = false;
        state.appsLoaded = true;
        state.apps = action.payload.map((x) => revoked.find((r) => r.clientId === x.clientId) ?? x);
      })
      .addCase(fetchConnectedApps.rejected, (state, action) => {
        if (state.appsRequestId !== action.meta.requestId) return;
        state.appsRequestId = null;
        state.appsLoading = false;
        state.appsError = action.payload ?? 'Failed to load apps';
      })
      .addCase(revokeConnectedAppAsync.pending, (state, action) => {
        state.pendingAppId = action.meta.arg.clientId;
      })
      .addCase(revokeConnectedAppAsync.fulfilled, (state, action: PayloadAction<string>) => {
        state.pendingAppId = null;
        if (state.appsLoading) state.appsRevokedDuringRead.push(action.payload);
        const i = state.apps.findIndex((a) => a.clientId === action.payload);
        if (i !== -1) {
          const existing = state.apps[i];
          if (existing) {
            track('oauth_client_revoked');
            state.apps[i] = { ...existing, revokedAt: new Date().toISOString() };
          }
        }
      })
      .addCase(revokeConnectedAppAsync.rejected, (state) => {
        state.pendingAppId = null;
      });
  },
});

export const { clearLifecycleErrors, resetLifecycle } = lifecycleSlice.actions;
export default lifecycleSlice.reducer;

// ============================================================
// Selectors
// ============================================================

import type { RootState } from './index';

export const selectPairedDevices = (s: RootState) => s.lifecycle.devices;
export const selectActivePairedDevicesCount = (s: RootState) =>
  s.lifecycle.devices.filter((d) => d.status === 'active').length;
export const selectConnectedApps = (s: RootState) => s.lifecycle.apps;
export const selectActiveConnectedAppsCount = (s: RootState) =>
  s.lifecycle.apps.filter((a) => a.revokedAt === null).length;
export const selectPairedDevicesLoaded = (s: RootState) => s.lifecycle.devicesLoaded;
export const selectPairedDevicesLoading = (s: RootState) => s.lifecycle.devicesLoading;
export const selectPairedDevicesError = (s: RootState) => s.lifecycle.devicesError;
export const selectConnectedAppsLoaded = (s: RootState) => s.lifecycle.appsLoaded;
export const selectConnectedAppsLoading = (s: RootState) => s.lifecycle.appsLoading;
export const selectConnectedAppsError = (s: RootState) => s.lifecycle.appsError;
