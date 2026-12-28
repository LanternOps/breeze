// apps/web/src/lib/api/onedrive.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));

import {
  fetchM365ConnectionStatus,
  fetchOneDriveLibraries,
  fetchDeviceOneDriveState,
} from './onedrive';

beforeEach(() => {
  fetchWithAuth.mockReset();
});

describe('onedrive api client', () => {
  describe('fetchM365ConnectionStatus', () => {
    it('hits /m365/connection with no query when orgId omitted', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ connected: true })));
      await fetchM365ConnectionStatus();
      expect(fetchWithAuth).toHaveBeenCalledWith('/m365/connection');
    });

    it('appends orgId when provided', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ connected: true })));
      await fetchM365ConnectionStatus('org-1');
      expect(fetchWithAuth).toHaveBeenCalledWith('/m365/connection?orgId=org-1');
    });

    it('returns true only when connected is strictly true', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ connected: true })));
      expect(await fetchM365ConnectionStatus()).toBe(true);
    });

    it('returns false when connected is false', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ connected: false })));
      expect(await fetchM365ConnectionStatus()).toBe(false);
    });

    it('returns false when connected field is missing', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({})));
      expect(await fetchM365ConnectionStatus()).toBe(false);
    });

    it('returns false when connected is truthy but not boolean true', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ connected: 'true' })));
      expect(await fetchM365ConnectionStatus()).toBe(false);
    });

    it('resolves false (does not throw) on a 404 when the M365 flag is disabled server-side', async () => {
      fetchWithAuth.mockResolvedValue(
        new Response(JSON.stringify({ error: 'Microsoft 365 integration is not enabled' }), { status: 404 }),
      );
      await expect(fetchM365ConnectionStatus()).resolves.toBe(false);
    });

    it.each([403, 500])('throws a %s with its status: it says nothing about the connection', async (status) => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'boom' }), { status }));
      await expect(fetchM365ConnectionStatus()).rejects.toMatchObject({ status, body: { error: 'boom' } });
    });
  });

  describe('fetchOneDriveLibraries', () => {
    it('hits /onedrive/libraries with no query when orgId omitted', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ libraries: [], skippedSites: [] })));
      await fetchOneDriveLibraries();
      expect(fetchWithAuth).toHaveBeenCalledWith('/onedrive/libraries');
    });

    it('appends orgId when provided', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ libraries: [], skippedSites: [] })));
      await fetchOneDriveLibraries('org-1');
      expect(fetchWithAuth).toHaveBeenCalledWith('/onedrive/libraries?orgId=org-1');
    });

    it('returns libraries and skippedSites on success', async () => {
      const libraries = [
        {
          siteId: 's1', siteName: 'Site 1', siteUrl: 'https://x', driveId: 'd1', listId: 'l1',
          libraryName: 'Docs', tenantId: 't1', webId: 'w1', spSiteId: 'sp1', autoMountValue: 'auto',
        },
      ];
      const skippedSites = [{ siteId: 's2', code: 'accessDenied' }];
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ libraries, skippedSites })));
      const result = await fetchOneDriveLibraries('org-1');
      expect(result).toEqual({ libraries, skippedSites });
    });

    it('throws with the server error message on a 409 no-connection response', async () => {
      fetchWithAuth.mockResolvedValue(
        new Response(JSON.stringify({ error: 'This organization has no Microsoft 365 connection. Connect M365 first.' }), {
          status: 409,
        }),
      );
      await expect(fetchOneDriveLibraries('org-1')).rejects.toThrow(
        'This organization has no Microsoft 365 connection. Connect M365 first.',
      );
    });
  });

  it.each([
    ['fetchOneDriveLibraries', () => fetchOneDriveLibraries('org-1')],
    ['fetchDeviceOneDriveState', () => fetchDeviceOneDriveState('dev-1')],
  ])('%s: a refusal keeps its status and body, and an answer without its content is a failed read', async (_name, read) => {
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }));
    await expect(read()).rejects.toMatchObject({ status: 403, body: { error: 'Forbidden' } });
    fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ message: 'ok' })));
    await expect(read()).rejects.toThrow();
  });

  describe('fetchDeviceOneDriveState', () => {
    it('hits /onedrive/devices/:id/state', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ state: null })));
      await fetchDeviceOneDriveState('dev-1');
      expect(fetchWithAuth).toHaveBeenCalledWith('/onedrive/devices/dev-1/state');
    });

    it('passes through null state', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ state: null })));
      expect(await fetchDeviceOneDriveState('dev-1')).toBeNull();
    });

    it('returns the state row when present', async () => {
      const state = {
        deviceId: 'dev-1', signedIn: true, oneDriveVersion: '1.0', filesOnDemandOn: true,
        kfmFolderStates: {}, mountedLibraries: [], entitledLibraries: [], driftEntries: [],
        lastReportedAt: '2026-07-01T00:00:00Z',
      };
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ state })));
      expect(await fetchDeviceOneDriveState('dev-1')).toEqual(state);
    });

    it('throws on a non-ok response', async () => {
      fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ error: 'Device not found' }), { status: 404 }));
      await expect(fetchDeviceOneDriveState('dev-1')).rejects.toThrow('Device not found');
    });
  });
});
