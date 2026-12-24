import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '@/stores/auth';
import {
  bulkDecommissionDevices,
  decommissionDevice,
  executeScript,
  forceRebootDevice,
  requestBulkWakeCommand,
  sendBulkCommand,
  sendDeviceCommand,
  sendWakeCommand,
  summarizeBulkCommandFailures,
  summarizeBulkWakeFailures,
  bulkEnterMaintenanceMode,
  enterMaintenanceMode,
  exitMaintenanceMode,
  MaintenanceActionError,
  DeviceActionError,
  moveDeviceOrg,
  watchWakeOutcome,
  WakeCommandError,
  wakeFriendlyErrorMessage,
  type BulkCommandFailed,
  type BulkWakeFailed
} from '../deviceActions';
import { i18n } from '../../lib/i18n';
import { UnknownOutcomeError } from '../../lib/unknownOutcome';

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn()
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

describe('deviceActions service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('bitLockerChoice request field (#13204)', () => {
    const sentBody = () => JSON.parse((fetchWithAuthMock.mock.calls[0][1] as RequestInit).body as string);

    it('sendDeviceCommand sends bitLockerChoice at the top level only when asked', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ command: { id: 'c1' } }));
      await sendDeviceCommand('dev-1', 'reboot', undefined, { bitLockerChoice: 'none' });
      expect(sentBody()).toEqual({ type: 'reboot', bitLockerChoice: 'none' });

      fetchWithAuthMock.mockClear();
      await sendDeviceCommand('dev-1', 'reboot', { force: true });
      expect(sentBody()).not.toHaveProperty('bitLockerChoice');
      expect(sentBody()).toEqual({ type: 'reboot', payload: { force: true } });
    });

    it('sendBulkCommand sends bitLockerChoice at the top level only when asked', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ data: { commands: [], failed: [] } }));
      await sendBulkCommand(['a', 'b'], 'reboot_safe_mode', undefined, { bitLockerChoice: 'none' });
      expect(sentBody()).toEqual({ deviceIds: ['a', 'b'], type: 'reboot_safe_mode', bitLockerChoice: 'none' });

      fetchWithAuthMock.mockClear();
      await sendBulkCommand(['a'], 'reboot');
      expect(sentBody()).not.toHaveProperty('bitLockerChoice');
    });

    it('forceRebootDevice passes bitLockerChoice in the body only when given', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ data: { ok: true } }));
      await forceRebootDevice('dev-1', { stepUpGrant: 'g', bitLockerChoice: 'none' });
      expect(fetchWithAuthMock.mock.calls[0][0]).toBe('/devices/dev-1/force-reboot');
      expect(sentBody()).toEqual({ stepUpGrant: 'g', bitLockerChoice: 'none' });

      fetchWithAuthMock.mockClear();
      await forceRebootDevice('dev-1', {});
      expect(sentBody()).not.toHaveProperty('bitLockerChoice');
    });
  });

  describe('sendDeviceCommand', () => {
    it('returns command data on success', async () => {
      const command = {
        id: 'cmd-1',
        deviceId: 'dev-1',
        type: 'reboot',
        status: 'queued',
        createdAt: '2024-01-01T00:00:00.000Z'
      };

      fetchWithAuthMock.mockResolvedValue(makeResponse({ command }));

      const result = await sendDeviceCommand('dev-1', 'reboot', { force: true });

      expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/dev-1/commands', {
        method: 'POST',
        body: JSON.stringify({ type: 'reboot', payload: { force: true } })
      });
      expect(result).toEqual(command);
    });

    it('throws a helpful error when the request fails', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ error: 'Command rejected' }, false, 400));

      await expect(sendDeviceCommand('dev-1', 'reboot')).rejects.toThrow('Command rejected');
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/dev-1/commands', {
        method: 'POST',
        body: JSON.stringify({ type: 'reboot' })
      });
    });
  });

  describe('sendBulkCommand', () => {
    it('returns command results even with partial failures', async () => {
      const responsePayload = {
        data: {
          commands: [
            {
              id: 'cmd-1',
              deviceId: 'dev-1',
              type: 'reboot',
              status: 'queued',
              createdAt: '2024-01-01T00:00:00.000Z'
            }
          ],
          failed: ['dev-2']
        }
      };

      fetchWithAuthMock.mockResolvedValue(makeResponse(responsePayload));

      const result = await sendBulkCommand(['dev-1', 'dev-2'], 'reboot');

      expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/bulk/commands', {
        method: 'POST',
        body: JSON.stringify({ deviceIds: ['dev-1', 'dev-2'], type: 'reboot' })
      });
      expect(result).toEqual(responsePayload.data);
    });

    it('throws a helpful error when the request fails', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ message: 'Bulk failed' }, false, 500));

      await expect(
        sendBulkCommand(['dev-1', 'dev-2'], 'reboot', { force: true })
      ).rejects.toThrow('Bulk failed');
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/bulk/commands', {
        method: 'POST',
        body: JSON.stringify({
          deviceIds: ['dev-1', 'dev-2'],
          type: 'reboot',
          payload: { force: true }
        })
      });
    });
  });

  // RMM-QA-176 D10. These three FLIPPED from the old `toggleMaintenanceMode`
  // cases ('enables maintenance mode with a duration' / 'disables maintenance
  // mode without a duration' / 'throws a helpful error when the request
  // fails'). The old body — { enable } (+ an optional durationHours) with no
  // reason and no grant — is now rejected by the server's discriminated,
  // .strict() maintenanceModeSchema, so the assertions had to move with the
  // contract; the intent (what goes on the wire, and that a failure is not
  // swallowed) is unchanged.
  describe('maintenance mode services (RMM-QA-176)', () => {
    it('enterMaintenanceMode posts reason, duration and the grant', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ data: { success: true, action: 'enable' } }));

      const result = await enterMaintenanceMode('dev-1', {
        reason: 'scheduled patching',
        durationHours: 2,
        stepUpGrant: 'g1'
      });

      const [path, init] = fetchWithAuthMock.mock.calls[0] as [string, RequestInit];
      expect(path).toBe('/devices/dev-1/maintenance');
      expect(JSON.parse(init.body as string)).toEqual({
        enable: true,
        reason: 'scheduled patching',
        durationHours: 2,
        stepUpGrant: 'g1'
      });
      expect(result).toEqual({ success: true, action: 'enable' });
    });

    it('enterMaintenanceMode omits stepUpGrant on the FIRST submit (server-driven step-up)', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ data: { success: true } }));

      await enterMaintenanceMode('dev-1', { reason: 'scheduled patching', durationHours: 2 });

      const init = fetchWithAuthMock.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(init.body as string)).not.toHaveProperty('stepUpGrant');
    });

    it('exitMaintenanceMode posts EXACTLY { enable: false } — the route body is strict', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ data: { success: true, changed: true } }));

      await exitMaintenanceMode('dev-1');

      const [path, init] = fetchWithAuthMock.mock.calls[0] as [string, RequestInit];
      expect(path).toBe('/devices/dev-1/maintenance');
      expect(JSON.parse(init.body as string)).toEqual({ enable: false });
    });

    it('surfaces the server code so the dialog can branch on STEP_UP_REQUIRED vs MFA_REQUIRED', async () => {
      fetchWithAuthMock.mockResolvedValue(
        makeResponse({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' }, false, 403)
      );

      await expect(
        enterMaintenanceMode('dev-1', { reason: 'scheduled patching', durationHours: 2 })
      ).rejects.toMatchObject({ status: 403, code: 'STEP_UP_REQUIRED', message: 'Step-up required' });
    });

    it('a failed request still rejects when the body carries no error string', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({}, false, 500));

      await expect(exitMaintenanceMode('dev-1')).rejects.toBeInstanceOf(MaintenanceActionError);
      await expect(exitMaintenanceMode('dev-1')).rejects.toBeInstanceOf(DeviceActionError);
    });

    it('bulkEnterMaintenanceMode makes ONE call with every id', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ succeeded: [], failed: [] }));

      await bulkEnterMaintenanceMode({
        deviceIds: ['a', 'b', 'c'],
        reason: 'scheduled patching',
        durationHours: 2,
        stepUpGrant: 'g1'
      });

      expect(fetchWithAuthMock).toHaveBeenCalledTimes(1);
      expect(fetchWithAuthMock.mock.calls[0][0]).toBe('/devices/bulk/maintenance');
      const init = fetchWithAuthMock.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(init.body as string).deviceIds).toEqual(['a', 'b', 'c']);
    });

  });

  describe('moveDeviceOrg', () => {
    it('POSTs the body verbatim to /devices/:id/move-org and unwraps the JSON', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ success: true, device: { id: 'dev-1', orgId: 'o2' } }));

      const result = await moveDeviceOrg('dev-1', { orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: false });

      const [path, init] = fetchWithAuthMock.mock.calls[0] as [string, RequestInit];
      expect(path).toBe('/devices/dev-1/move-org');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({ orgId: 'o2', siteId: 's2', acceptCurrencyMismatch: false });
      expect(result).toEqual({ success: true, device: { id: 'dev-1', orgId: 'o2' } });
    });

    it('surfaces status + code so the dialog can branch on STEP_UP_REQUIRED vs MFA_REQUIRED', async () => {
      fetchWithAuthMock.mockResolvedValue(
        makeResponse({ error: 'Step-up required', code: 'STEP_UP_REQUIRED' }, false, 403)
      );

      await expect(
        moveDeviceOrg('dev-1', { orgId: 'o2', siteId: 's2' })
      ).rejects.toMatchObject({ status: 403, code: 'STEP_UP_REQUIRED', message: 'Step-up required' });
    });

    it('carries the 409 currency-guard details so the dialog can render what is blocking', async () => {
      const details = {
        sourceCurrency: 'USD', targetCurrency: 'EUR', unbilledTimeEntries: 3, unbilledParts: 1,
        blockedByCurrency: [{ currency: 'USD', timeEntries: 3, parts: 1 }],
      };
      fetchWithAuthMock.mockResolvedValue(
        makeResponse({ error: 'Unbilled work in another currency', code: 'TICKET_MOVE_CURRENCY_BLOCKED', details }, false, 409)
      );

      const err = await moveDeviceOrg('dev-1', { orgId: 'o2', siteId: 's2' }).catch((e) => e);
      expect(err).toBeInstanceOf(DeviceActionError);
      expect(err).toMatchObject({ status: 409, code: 'TICKET_MOVE_CURRENCY_BLOCKED', details });
    });

    it('a failed request still rejects with DeviceActionError when the body carries no error string', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({}, false, 500));

      await expect(moveDeviceOrg('dev-1', { orgId: 'o2', siteId: 's2' })).rejects.toBeInstanceOf(DeviceActionError);
    });
  });

  describe('executeScript', () => {
    it('executes script with parameters', async () => {
      const execution = {
        requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'partially_queued',
        targets: [
          { requestedDeviceId: 'dev-1', admission: 'admitted', executionId: 'execution-1', batchId: 'batch-1' },
          { requestedDeviceId: 'dev-2', admission: 'denied', reasonCode: 'site_access_denied' },
        ],
      };

      fetchWithAuthMock.mockResolvedValue(makeResponse(execution));

      const result = await executeScript('script-1', ['dev-1', 'dev-2'], { timeout: 120 });

      expect(fetchWithAuthMock).toHaveBeenCalledWith('/scripts/script-1/execute', {
        method: 'POST',
        body: JSON.stringify({ deviceIds: ['dev-1', 'dev-2'], parameters: { timeout: 120 } })
      });
      expect(result).toEqual(execution);
    });

    it('executes script with runAs override', async () => {
      const execution = {
        requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        status: 'queued',
        targets: [{ requestedDeviceId: 'dev-9', admission: 'admitted', executionId: 'execution-2', batchId: 'batch-2' }],
      };

      fetchWithAuthMock.mockResolvedValue(makeResponse(execution));

      const result = await executeScript('script-2', ['dev-9'], undefined, 'user');

      expect(fetchWithAuthMock).toHaveBeenCalledWith('/scripts/script-2/execute', {
        method: 'POST',
        body: JSON.stringify({ deviceIds: ['dev-9'], runAs: 'user' })
      });
      expect(result).toEqual(execution);
    });

    it.each([
      ['no answer', () => fetchWithAuthMock.mockRejectedValue(new TypeError('Failed to fetch'))],
      ['a gateway answer', () => fetchWithAuthMock.mockResolvedValue(makeResponse({ error: 'Bad gateway' }, false, 502))],
      ['a success without targets', () => fetchWithAuthMock.mockResolvedValue(makeResponse({}))],
      ['a server error that cannot be read', () => fetchWithAuthMock.mockResolvedValue({
        ok: false, status: 500, json: vi.fn().mockRejectedValue(new Error('invalid json')),
      } as unknown as Response)],
    ])('says that the outcome is not known after %s', async (_what, serve) => {
      serve();
      await expect(executeScript('script-1', ['dev-1'])).rejects.toBeInstanceOf(UnknownOutcomeError);
    });

    it('says for several devices of how many it is not known', async () => {
      fetchWithAuthMock.mockRejectedValue(new TypeError('Failed to fetch'));
      await expect(executeScript('script-1', ['dev-1', 'dev-2'])).rejects.toThrow('on how many of the 2 devices');
    });

    it('passes on that the session could not be renewed: nothing was sent', async () => {
      const err = Object.assign(new Error('Session expired'), { name: 'AuthSessionExpiredError' });
      fetchWithAuthMock.mockRejectedValue(err);
      await expect(executeScript('script-1', ['dev-1'])).rejects.toBe(err);
    });

    it('falls back to default message when the body of a refusal is unreadable', async () => {
      fetchWithAuthMock.mockResolvedValue({
        ok: false,
        status: 400,
        json: vi.fn().mockRejectedValue(new Error('invalid json'))
      } as unknown as Response);

      await expect(executeScript('script-1', ['dev-1'])).rejects.toThrow('Failed to execute script');
    });
  });

  describe('decommissionDevice', () => {
    it('returns success payload on delete', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ data: { success: true } }));

      const result = await decommissionDevice('dev-1', { uninstallAgent: true });

      // #3987: the agent choice always rides along in the JSON body. A
      // bodyless DELETE is what left zombie agents installed on removed boxes.
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/dev-1', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uninstallAgent: true }),
      });
      expect(result).toEqual({ success: true });
    });

    it('throws helpful error on failure', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ message: 'Delete rejected' }, false, 403));

      await expect(decommissionDevice('dev-1', { uninstallAgent: true })).rejects.toThrow('Delete rejected');
    });
  });

  describe('requestBulkWakeCommand', () => {
    it('posts the device ids to the bulk commands endpoint as a wake', async () => {
      const response = makeResponse({ bulkId: 'bulk-1', succeeded: [], failed: [] });
      fetchWithAuthMock.mockResolvedValue(response);

      await expect(requestBulkWakeCommand(['dev-1', 'dev-2'])).resolves.toBe(response);

      expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/bulk/commands', {
        method: 'POST',
        body: JSON.stringify({ deviceIds: ['dev-1', 'dev-2'], type: 'wake' })
      });
    });
  });

  describe('sendWakeCommand', () => {
    it('returns the wake response body on a successful dispatch', async () => {
      const wakeResponse = {
        deviceId: 'dev-1',
        type: 'wake_on_lan',
        status: 'dispatched',
        wakeAttemptId: 'wake-1',
        relay: { deviceId: 'relay-1', hostname: 'PEER-01' },
        network: '10.0.1.0/24',
        broadcast: '10.0.1.255',
        macs: ['aa:bb:cc:dd:ee:ff']
      };
      fetchWithAuthMock.mockResolvedValue(makeResponse(wakeResponse));

      const result = await sendWakeCommand('dev-1');

      expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/dev-1/commands', {
        method: 'POST',
        body: JSON.stringify({ type: 'wake' })
      });
      expect(result).toEqual(wakeResponse);
    });

    it('throws WakeCommandError carrying server-side code and message on 412', async () => {
      // 412 NO_MACS is the most common pre-flight rejection: agent hasn't checked
      // in yet, so we have no MAC to wake. UI relies on .code + .message both
      // being preserved through the throw.
      fetchWithAuthMock.mockResolvedValue(
        makeResponse(
          {
            error:
              'Target has no recorded MAC address. The agent must check in at least once before Wake-on-LAN is available.',
            code: 'NO_MACS'
          },
          false,
          412
        )
      );

      const err = await sendWakeCommand('dev-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WakeCommandError);
      const wakeErr = err as WakeCommandError;
      expect(wakeErr.code).toBe('NO_MACS');
      expect(wakeErr.message).toBe(
        'Target has no recorded MAC address. The agent must check in at least once before Wake-on-LAN is available.'
      );
    });

    it('falls back to a default message when the error body has no error/message fields', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ code: 'NO_RELAY' }, false, 503));

      const err = await sendWakeCommand('dev-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WakeCommandError);
      expect((err as WakeCommandError).code).toBe('NO_RELAY');
      expect((err as Error).message).toBe('Failed to send wake command');
    });

    it('still throws WakeCommandError when the error body is unparseable JSON', async () => {
      fetchWithAuthMock.mockResolvedValue({
        ok: false,
        status: 500,
        json: vi.fn().mockRejectedValue(new Error('invalid json'))
      } as unknown as Response);

      const err = await sendWakeCommand('dev-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WakeCommandError);
      expect((err as WakeCommandError).code).toBeUndefined();
    });
  });

  describe('watchWakeOutcome', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('resolves "online" when the device transitions to online', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeResponse({ device: { status: 'offline' } }))
        .mockResolvedValueOnce(makeResponse({ device: { status: 'offline' } }))
        .mockResolvedValueOnce(makeResponse({ device: { status: 'online' } }));

      const promise = watchWakeOutcome('dev-1', { pollIntervalMs: 100, timeoutMs: 60_000 });
      await vi.advanceTimersByTimeAsync(350);
      await expect(promise).resolves.toBe('online');
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(3);
      expect(fetchWithAuthMock).toHaveBeenCalledWith('/devices/dev-1');
    });

    it('resolves "timeout" if the device never transitions before timeoutMs', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ device: { status: 'offline' } }));

      const promise = watchWakeOutcome('dev-1', { pollIntervalMs: 100, timeoutMs: 300 });
      await vi.advanceTimersByTimeAsync(400);
      await expect(promise).resolves.toBe('timeout');
    });

    it('resolves "aborted" when the signal is aborted mid-poll', async () => {
      fetchWithAuthMock.mockResolvedValue(makeResponse({ device: { status: 'offline' } }));
      const ctrl = new AbortController();

      const promise = watchWakeOutcome('dev-1', {
        pollIntervalMs: 1000,
        timeoutMs: 60_000,
        signal: ctrl.signal,
      });
      ctrl.abort();
      await vi.advanceTimersByTimeAsync(50);
      await expect(promise).resolves.toBe('aborted');
    });

    it('keeps polling through transient HTTP errors', async () => {
      fetchWithAuthMock
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce(makeResponse({ device: { status: 'offline' } }, false, 503))
        .mockResolvedValueOnce(makeResponse({ device: { status: 'online' } }));

      const promise = watchWakeOutcome('dev-1', { pollIntervalMs: 50, timeoutMs: 60_000 });
      await vi.advanceTimersByTimeAsync(200);
      await expect(promise).resolves.toBe('online');
    });

    it('accepts `data` or `device` payload shapes from /devices/:id', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ data: { status: 'online' } }));

      const promise = watchWakeOutcome('dev-1', { pollIntervalMs: 10, timeoutMs: 60_000 });
      await vi.advanceTimersByTimeAsync(50);
      await expect(promise).resolves.toBe('online');
    });
  });

  describe('wakeFriendlyErrorMessage', () => {
    it('maps every documented failure code to a user-readable string', () => {
      expect(wakeFriendlyErrorMessage('NO_MACS')).toContain('No MAC address');
      expect(wakeFriendlyErrorMessage('NO_SUBNET')).toContain('subnet mask');
      expect(wakeFriendlyErrorMessage('IPV6_ONLY')).toContain('IPv4');
      expect(wakeFriendlyErrorMessage('NO_RELAY')).toContain('online peer agent');
      expect(wakeFriendlyErrorMessage('RELAY_OVERRIDE_INVALID')).toContain('relay');
      expect(wakeFriendlyErrorMessage('WS_SEND_FAILED')).toContain('Try again');
      expect(wakeFriendlyErrorMessage('TARGET_NOT_FOUND')).toContain('Device not found');
      expect(wakeFriendlyErrorMessage('WAKE_NOT_READY')).toContain('only shows wake for devices that are ready');
      expect(wakeFriendlyErrorMessage('WAKE_LOOKUP_FAILED')).toContain('Try again');
    });

    it('returns null for unknown / undefined codes so callers fall back to the raw server message', () => {
      expect(wakeFriendlyErrorMessage(undefined)).toBeNull();
      expect(wakeFriendlyErrorMessage('UNKNOWN_CODE_FROM_FUTURE')).toBeNull();
    });
  });

  describe('bulkDecommissionDevices', () => {
    it('counts succeeded deletions and collects id + hostname for each failure', async () => {
      fetchWithAuthMock
        .mockResolvedValueOnce(makeResponse({ data: { success: true } }))
        .mockResolvedValueOnce(makeResponse({ error: 'not found' }, false, 404))
        .mockResolvedValueOnce(makeResponse({ data: { success: true } }));

      const result = await bulkDecommissionDevices([
        { id: 'dev-1', hostname: 'host-1' },
        { id: 'dev-2', hostname: 'host-2' },
        { id: 'dev-3', hostname: 'host-3' },
      ], { uninstallAgent: true });

      // The real bug this guards: previously `catch { failed++; }` discarded
      // which device failed — a partial-failure toast could only say "1
      // failed", never name it.
      expect(result.succeeded).toBe(2);
      expect(result.failed).toEqual([{ id: 'dev-2', hostname: 'host-2' }]);
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(3);
    });

    it('falls back to id when hostname is empty', async () => {
      fetchWithAuthMock.mockResolvedValueOnce(makeResponse({ error: 'gone' }, false, 404));

      const result = await bulkDecommissionDevices([{ id: 'dev-1', hostname: '' }], { uninstallAgent: true });

      expect(result.failed).toEqual([{ id: 'dev-1', hostname: 'dev-1' }]);
    });
  });

  describe('summarizeBulkWakeFailures', () => {
    it('says why for the refusals that are not about the network', () => {
      const failure = (code: string) => ({ deviceId: code, code: code as never, message: 'raw' });
      expect(summarizeBulkWakeFailures(['TENANT_INACTIVE', 'TENANT_INACTIVE', 'SITE_ACCESS_DENIED', 'DEVICE_PENDING_ASSIGNMENT'].map(failure))).toBe(
        "1 in a site you cannot access; 1 not assigned to an organization yet; This device's organization or partner is not active. It can only receive removal and stop commands. (2)",
      );
    });

    it('groups TARGET_ONLINE skips and says an unknown code in one general phrase', () => {
      expect(summarizeBulkWakeFailures([
        { deviceId: 'a', code: 'TARGET_ONLINE', message: 'Online' },
        { deviceId: 'b', code: 'TARGET_ONLINE', message: 'Online' },
        { deviceId: 'c', code: 'FUTURE_CODE' as BulkWakeFailed['code'], message: 'Wake policy declined' },
      ])).toBe('2 already online; 1 could not be woken');
    });

    it('returns empty string when nothing failed', () => {
      expect(summarizeBulkWakeFailures([])).toBe('');
    });

    it('groups failures by code with human-readable phrasing', () => {
      const failed: BulkWakeFailed[] = [
        { deviceId: '1', code: 'NO_RELAY', message: '' },
        { deviceId: '2', code: 'NO_RELAY', message: '' },
        { deviceId: '3', code: 'NO_RELAY', message: '' },
        { deviceId: '4', code: 'NO_MACS', message: '' },
        { deviceId: '5', code: 'DECOMMISSIONED', message: '' },
      ];
      const out = summarizeBulkWakeFailures(failed);
      expect(out).toMatch(/3 with no online peer at their site/);
      expect(out).toMatch(/1 with no MAC on file/);
      expect(out).toMatch(/1 removed/);
    });

    it('labels the Wake-on-LAN policy codes instead of echoing the server message', () => {
      const out = summarizeBulkWakeFailures([
        { deviceId: '1', code: 'WAKE_NOT_READY', message: 'raw server text' },
        { deviceId: '2', code: 'WAKE_NOT_READY', message: 'raw server text' },
        { deviceId: '3', code: 'WAKE_LOOKUP_FAILED', message: 'raw server text' },
      ]);
      expect(out).toBe('2 blocked by their Wake-on-LAN policy (not ready); 1 whose Wake-on-LAN policy could not be checked — retry');
    });

    it('keeps IPv6_ONLY and NO_SUBNET in distinct code buckets', () => {
      const failed: BulkWakeFailed[] = [
        { deviceId: '1', code: 'NO_SUBNET', message: '' },
        { deviceId: '2', code: 'IPV6_ONLY', message: '' },
      ];
      const out = summarizeBulkWakeFailures(failed);
      expect(out).toBe('1 with no usable IPv4 history; 1 with IPv6 history only');
    });
  });

  // Mirrors the summarizeBulkWakeFailures suite above: bulkCommandFailureLabel's
  // DECOMMISSIONED case had no test at all, even though its sibling
  // bulkWakeFailureLabel does.
  describe('summarizeBulkCommandFailures', () => {
    it('shows the tenant-not-active text for TENANT_INACTIVE instead of the raw code, other codes unchanged', () => {
      const failed: BulkCommandFailed[] = [
        { deviceId: '1', code: 'TENANT_INACTIVE', message: 'm' },
        { deviceId: '2', code: 'TENANT_INACTIVE', message: 'm' },
        { deviceId: '3', code: 'INSERT_FAILED', message: '' },
      ];
      const out = summarizeBulkCommandFailures(failed);
      expect(out).not.toContain('TENANT_INACTIVE');
      expect(out).toContain(`${i18n.getFixedT('en', 'errors')('TENANT_INACTIVE')} (2)`);
      expect(out).toMatch(/1 could not be queued \(server error\)/);
    });

    it('returns empty string when nothing failed', () => {
      expect(summarizeBulkCommandFailures([])).toBe('');
    });

    it('groups failures by code with human-readable phrasing, including DECOMMISSIONED', () => {
      const failed: BulkCommandFailed[] = [
        { deviceId: '1', code: 'TARGET_NOT_FOUND', message: '' },
        { deviceId: '2', code: 'SITE_ACCESS_DENIED', message: '' },
        { deviceId: '3', code: 'DECOMMISSIONED', message: '' },
        { deviceId: '4', code: 'DECOMMISSIONED', message: '' },
        { deviceId: '5', code: 'INSERT_FAILED', message: '' },
      ];
      const out = summarizeBulkCommandFailures(failed);
      expect(out).toMatch(/1 not found or access denied/);
      expect(out).toMatch(/1 in a site you cannot access/);
      expect(out).toMatch(/2 removed/);
      expect(out).toMatch(/1 could not be queued \(server error\)/);
    });
  });
});
