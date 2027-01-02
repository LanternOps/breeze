import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { systemToolsRoutes } from './systemTools';
import { ERROR_CODES } from '@breeze/shared';

const mockExecuteCommand = vi.fn();

vi.mock('../services/commandQueue', () => ({
  executeCommand: (...args: unknown[]) => mockExecuteCommand(...args),
  executeCommandWithCallerPrecheck: (deviceId: unknown, type: unknown, payload: unknown, _context: unknown, options: unknown) =>
    mockExecuteCommand(deviceId, type, payload, options),
  DEVICE_UNREACHABLE_ERROR: 'Device is not currently reachable over the live connection. Please try again in a moment.',
  SEND_RETRY_ATTEMPTS: 3,
  CommandTypes: {
    LIST_PROCESSES: 'LIST_PROCESSES',
    GET_PROCESS: 'GET_PROCESS',
    KILL_PROCESS: 'KILL_PROCESS',
    LIST_SERVICES: 'LIST_SERVICES',
    GET_SERVICE: 'GET_SERVICE',
    START_SERVICE: 'START_SERVICE',
    STOP_SERVICE: 'STOP_SERVICE',
    RESTART_SERVICE: 'RESTART_SERVICE',
    TASKS_LIST: 'TASKS_LIST',
    TASK_GET: 'TASK_GET',
    TASK_RUN: 'TASK_RUN',
    TASK_ENABLE: 'TASK_ENABLE',
    TASK_DISABLE: 'TASK_DISABLE',
    TASK_HISTORY: 'TASK_HISTORY',
    REGISTRY_KEYS: 'REGISTRY_KEYS',
    REGISTRY_VALUES: 'REGISTRY_VALUES',
    REGISTRY_GET: 'REGISTRY_GET',
    REGISTRY_SET: 'REGISTRY_SET',
    REGISTRY_DELETE: 'REGISTRY_DELETE',
    REGISTRY_KEY_CREATE: 'REGISTRY_KEY_CREATE',
    REGISTRY_KEY_DELETE: 'REGISTRY_KEY_DELETE',
    EVENT_LOGS_LIST: 'EVENT_LOGS_LIST',
    EVENT_LOGS_QUERY: 'EVENT_LOGS_QUERY',
    EVENT_LOG_GET: 'EVENT_LOG_GET',
    FILE_READ: 'FILE_READ',
    FILE_COPY: 'file_copy',
    FILE_LIST: 'file_list',
    FILE_WRITE: 'file_write',
    FILE_DELETE: 'file_delete',
    FILE_RENAME: 'file_rename',
    FILE_TRASH_LIST: 'file_trash_list',
    FILE_TRASH_RESTORE: 'file_trash_restore',
    FILE_TRASH_PURGE: 'file_trash_purge',
  }
}));

vi.mock('../services/sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/sentry')>()),
  captureException: vi.fn(),
}));

vi.mock('../services/auditService', () => ({
  createAuditLog: vi.fn().mockResolvedValue(undefined),
  // The file-download handler now records a sensitive-read audit, which reaches
  // auditEvents -> createAuditLogAsync. Without this export the mock's getter
  // throws and the audit chokepoint has to swallow it, so the route would never
  // exercise the real audit path.
  createAuditLogAsync: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  },
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => any) => fn()),
  withDbAccessContext: vi.fn(async (_context: unknown, fn: () => any) => fn())
}));

vi.mock('../db/schema', () => ({
  devices: {},
  organizations: {},
  auditLogs: {},
  patchPolicies: {},
  alertRules: {},
  backupConfigs: {},
  securityPolicies: {},
  automationPolicies: {},
  maintenanceWindows: {},
  softwarePolicies: {},
  sensitiveDataPolicies: {},
  peripheralPolicies: {}
}));

vi.mock('../services/remoteAccessPolicy', () => ({
  checkRemoteAccess: vi.fn().mockResolvedValue({ allowed: true }),
  resolveRemoteAccessForDevice: vi.fn().mockResolvedValue({
    settings: { webrtcDesktop: true, vncRelay: true, remoteTools: true, enableProxy: true, defaultAllowedPorts: [], autoEnableProxy: false, maxConcurrentTunnels: 5, idleTimeoutMinutes: 5, maxSessionDurationHours: 8 },
    policyName: null,
    policyId: null,
  }),
}));

vi.mock('../middleware/auth', () => ({
  dbAccessContextFromAuth: vi.fn(() => ({})),
  withAuthDbAccessContext: vi.fn((_auth: unknown, fn: () => Promise<unknown>) => fn()),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      token: {
        sub: 'user-123',
        email: 'test@example.com',
        roleId: 'role-123',
        orgId: 'org-123',
        partnerId: null,
        scope: 'organization',
        type: 'access',
        mfa: true,
      },
      scope: 'organization',
      partnerId: null,
      orgId: 'org-123'
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: unknown, next: () => Promise<unknown>) => next()),
  requireMfa: vi.fn(() => async (_c: unknown, next: () => Promise<unknown>) => next()),
  // Mirrors the real requirePermission: resolve the caller's permissions once
  // (through the mocked module below, so per-test mockResolvedValueOnce grants
  // such as allowedSiteIds reach the router) and keep them in context.
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: () => Promise<unknown>) => {
    const perms = await import('../services/permissions');
    const auth = c.get('auth');
    const userPerms = await perms.getUserPermissions(auth.user.id, {
      partnerId: auth.partnerId || undefined,
      orgId: auth.orgId || undefined,
    });
    if (!userPerms || !perms.hasPermission(userPerms, resource, action)) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    c.set('permissions', userPerms);
    return next();
  }),
}));

vi.mock('../services/permissions', () => ({
  getUserPermissions: vi.fn(async () => ({
    permissions: [{ resource: '*', action: '*' }],
    partnerId: null,
    orgId: 'org-123',
    roleId: 'role-123',
    scope: 'organization',
  })),
  hasPermission: vi.fn(() => true),
  canAccessSite: vi.fn((permissions: { allowedSiteIds?: string[] }, siteId: string) =>
    permissions.allowedSiteIds?.includes(siteId) ?? true
  ),
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
    DEVICES_EXECUTE: { resource: 'devices', action: 'execute' },
    SCRIPTS_EXECUTE: { resource: 'scripts', action: 'execute' },
  }
}));

import { db } from '../db';
import { createAuditLog } from '../services/auditService';
import { noteBeforeCommand } from '../services/commandPhase';
import { captureException } from '../services/sentry';
import { DbPoolAcquireTimeoutError } from '../db/prologueDeadline';
import { getUserPermissions } from '../services/permissions';

const INTERRUPTED_TEXTS = [
  'agent restarted while command was running',
  'command execution interrupted during shutdown',
];

describe('system tools routes', () => {
  let app: Hono;
  const deviceId = '11111111-1111-1111-1111-111111111111';
  const deviceRecord = { id: deviceId, orgId: 'org-123', siteId: 'site-allowed', hostname: 'device-1' };

  const mockDeviceSelect = (device = deviceRecord) => {
    vi.mocked(db.select).mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(device ? [device] : [])
        })
      })
    } as any);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/system-tools', systemToolsRoutes);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined)
    } as any);
  });

  it('lists processes via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        processes: [{ pid: 10, name: 'node', cpuPercent: 1, memoryMB: 32 }],
        total: 1,
        page: 1,
        limit: 50,
        totalPages: 1
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/processes`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.meta.total).toBe(1);
  });

  it('answers a device parked in a holding org with 403 DEVICE_PENDING_ASSIGNMENT and sends nothing', async () => {
    mockDeviceSelect();
    const { checkRemoteAccess } = await import('../services/remoteAccessPolicy');
    vi.mocked(checkRemoteAccess).mockResolvedValueOnce({
      allowed: false,
      code: 'DEVICE_PENDING_ASSIGNMENT',
      reason: 'This device is waiting to be assigned to an organization; remote access is unavailable until then',
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/processes`);

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(expect.objectContaining({ code: 'DEVICE_PENDING_ASSIGNMENT' }));
    expect(mockExecuteCommand).not.toHaveBeenCalled();
  });

  it('denies system tool commands when site scope excludes the device', async () => {
    vi.mocked(getUserPermissions).mockResolvedValueOnce({
      permissions: [{ resource: '*', action: '*' }],
      partnerId: null,
      orgId: 'org-123',
      roleId: 'role-123',
      scope: 'organization',
      allowedSiteIds: ['site-allowed']
    } as never);
    mockDeviceSelect({ ...deviceRecord, siteId: 'site-denied' });

    const res = await app.request(`/system-tools/devices/${deviceId}/processes`);

    expect(res.status).toBe(403);
    expect(mockExecuteCommand).not.toHaveBeenCalled();
  });

  // Site-scope coverage across every systemTools sub-cluster. The contract
  // test (`site-scope-coverage.integration.test.ts`) statically checks each
  // handler references a gate; these tests verify the gate actually rejects
  // cross-site requests at runtime. Mirrors Task 35 sweep.
  it.each([
    ['fileBrowser:list', `/system-tools/devices/${'11111111-1111-1111-1111-111111111111'}/files?path=%2Ftmp`],
    ['fileBrowser:drives', `/system-tools/devices/${'11111111-1111-1111-1111-111111111111'}/files/drives`],
    ['fileBrowser:trash', `/system-tools/devices/${'11111111-1111-1111-1111-111111111111'}/files/trash`],
    ['services:list', `/system-tools/devices/${'11111111-1111-1111-1111-111111111111'}/services`],
    ['registry:keys', `/system-tools/devices/${'11111111-1111-1111-1111-111111111111'}/registry/keys?keyPath=HKLM%5CSoftware`],
    ['scheduledTasks:list', `/system-tools/devices/${'11111111-1111-1111-1111-111111111111'}/tasks`],
    ['eventLogs:list', `/system-tools/devices/${'11111111-1111-1111-1111-111111111111'}/eventlogs`],
  ])('site-scope denies %s when caller is restricted to a different site', async (_label, path) => {
    vi.mocked(getUserPermissions).mockResolvedValueOnce({
      permissions: [{ resource: '*', action: '*' }],
      partnerId: null,
      orgId: 'org-123',
      roleId: 'role-123',
      scope: 'organization',
      allowedSiteIds: ['site-allowed'],
    } as never);
    // The chokepoint middleware in systemTools/index.ts is the first gate to
    // reject; mock the device row once for that lookup.
    mockDeviceSelect({ ...deviceRecord, siteId: 'site-denied' });

    const res = await app.request(path);
    expect(res.status).toBe(403);
    expect(mockExecuteCommand).not.toHaveBeenCalled();
  });

  it('returns 500 on invalid process payload from agent', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: '{not-json'
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/processes`);

    // 500, not 502: an origin 502 body is replaced by Cloudflare's branded
    // error page on hosted deployments, so the client can never read this.
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('Failed to parse agent response');
    expect(body.code).toBe('invalid_agent_response');
  });

  it('gets process details via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        pid: 2048,
        name: 'svchost.exe',
        cpuPercent: 0.2,
        memoryMb: 84
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/processes/2048`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.pid).toBe(2048);
    expect(body.data.name).toBe('svchost.exe');
  });

  it('kills a process and logs audit', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ name: 'chrome.exe' })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/processes/3456/kill?force=true`, {
      method: 'POST'
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.message).toContain('chrome.exe');
    expect(createAuditLog).toHaveBeenCalled();
  });

  it('lists services via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        services: [{ name: 'WinRM', displayName: 'Windows Remote Management', status: 'Running', startupType: 'Automatic' }],
        total: 1,
        page: 1,
        limit: 50,
        totalPages: 1
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/services`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].status).toBe('running');
    expect(body.data[0].startType).toBe('auto');
    expect(body.meta.total).toBe(1);
  });

  it('keeps a masked systemd unit apart from a disabled one (#13357)', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        services: [
          { name: 'brzlab-masked', displayName: 'brzlab-masked', status: 'Stopped', startupType: 'Masked' },
          { name: 'brzlab-off', displayName: 'brzlab-off', status: 'Stopped', startupType: 'Disabled' },
          // An agent from before #13357 reports a masked unit as Disabled.
          { name: 'old-agent-masked', displayName: 'old-agent-masked', status: 'Stopped', startupType: 'Disabled' },
        ],
        total: 3,
        page: 1,
        limit: 50,
        totalPages: 1
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/services`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.map((s: { startType: string }) => s.startType)).toEqual(['masked', 'disabled', 'disabled']);
  });

  it('forwards a high services limit and clamps it to the route maximum (500)', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ services: [], total: 0, page: 1, limit: 500, totalPages: 0 })
    });

    // The web Services tab requests ?limit=500 to fetch the full list in one
    // request; values above the route cap must clamp to 500, not fall back to 50.
    await app.request(`/system-tools/devices/${deviceId}/services?limit=500`);
    expect(mockExecuteCommand).toHaveBeenLastCalledWith(
      deviceId,
      'LIST_SERVICES',
      expect.objectContaining({ limit: 500 }),
      expect.anything()
    );

    await app.request(`/system-tools/devices/${deviceId}/services?limit=600`);
    expect(mockExecuteCommand).toHaveBeenLastCalledWith(
      deviceId,
      'LIST_SERVICES',
      expect.objectContaining({ limit: 500 }),
      expect.anything()
    );
  });

  it('gets service details via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        name: 'WinRM',
        displayName: 'Windows Remote Management',
        status: 'Stopped',
        startupType: 'Manual',
        account: 'LocalSystem'
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/services/WinRM`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.name).toBe('WinRM');
    expect(body.data.status).toBe('stopped');
    expect(body.data.startType).toBe('manual');
  });

  it('starts a service via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ success: true })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/services/WinRM/start`, {
      method: 'POST'
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  it('stops a service via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ success: true })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/services/WinRM/stop`, {
      method: 'POST'
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  it('restarts a service via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ success: true })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/services/WinRM/restart`, {
      method: 'POST'
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  describe('agent self-protection for BreezeAgent service', () => {
    // #13646: a deliberate agent refusal is a 422, not a server fault.
    it.each([
      ['agent', 'BreezeAgent', 'cannot stop the Breeze agent service — the device will go offline and become unreachable'],
      ['watchdog', 'breeze-watchdog', 'cannot stop the Breeze watchdog service — it restarts the agent if the agent stops responding; use Restart instead'],
      ['systemd target', 'reboot.target', 'target units cannot be started, stopped or restarted here'],
      ['power service', 'systemd-poweroff.service', "systemd-poweroff.service changes the device's power or boot state and cannot be started, stopped or restarted here"],
      ['launchd KeepAlive job', 'com.apple.syslogd', 'cannot stop com.apple.syslogd: launchd keeps it running (KeepAlive) and restarts it after a stop, and the plist it was loaded from is not installed in /Library/LaunchDaemons, so it cannot be unloaded and started again from here'],
    ])('relays the agent refusal to stop the %s as a 422', async (_label, name, error) => {
      for (const errorCode of [undefined, 'protected_service']) {
        mockDeviceSelect();
        mockExecuteCommand.mockResolvedValue({ status: 'failed', error, errorCode });

        const res = await app.request(`/system-tools/devices/${deviceId}/services/${name}/stop`, {
          method: 'POST'
        });

        expect(res.status, String(errorCode)).toBe(422);
        expect(await res.json()).toEqual({ error, code: ERROR_CODES.AGENT_COMMAND_REJECTED });
      }
    });

    it('audits the refusal to stop the BreezeAgent service as a failure', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'failed',
        error: 'Cannot stop the Breeze agent service: operation blocked by self-protection'
      });

      await app.request(`/system-tools/devices/${deviceId}/services/BreezeAgent/stop`, {
        method: 'POST'
      });

      expect(createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'stop_service',
          result: 'failure',
          errorMessage: expect.stringContaining('self-protection')
        })
      );
    });

    it('succeeds with delayed restart for the BreezeAgent service', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: JSON.stringify({ success: true, delayed: true })
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/services/BreezeAgent/restart`, {
        method: 'POST'
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.message).toContain('BreezeAgent');
      expect(createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'restart_service',
          result: 'success'
        })
      );
    });

    it('logs audit with failure result when stop is blocked', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'failed',
        error: 'Cannot stop the Breeze agent service: operation blocked by self-protection'
      });

      await app.request(`/system-tools/devices/${deviceId}/services/BreezeAgent/stop`, {
        method: 'POST'
      });

      expect(createAuditLog).toHaveBeenCalledTimes(1);
      const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0];
      expect(auditCall).toMatchObject({
        action: 'stop_service',
        resourceType: 'device',
        resourceId: deviceId,
        details: { name: 'BreezeAgent' },
        result: 'failure'
      });
    });

    it('logs audit with success result when restart is accepted', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: JSON.stringify({ success: true, delayed: true })
      });

      await app.request(`/system-tools/devices/${deviceId}/services/BreezeAgent/restart`, {
        method: 'POST'
      });

      expect(createAuditLog).toHaveBeenCalledTimes(1);
      const auditCall = vi.mocked(createAuditLog).mock.calls[0]![0];
      expect(auditCall).toMatchObject({
        action: 'restart_service',
        resourceType: 'device',
        resourceId: deviceId,
        details: { name: 'BreezeAgent' },
        result: 'success'
      });
    });
  });

  it('lists registry keys', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        keys: [
          { name: 'Microsoft', path: 'SOFTWARE\\Microsoft', subKeyCount: 10, valueCount: 0 },
          { name: 'Policies', path: 'SOFTWARE\\Policies', subKeyCount: 2, valueCount: 1 }
        ]
      })
    });

    const res = await app.request(
      `/system-tools/devices/${deviceId}/registry/keys?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE`
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(2);
    expect(body.data[0].name).toBe('Microsoft');
  });

  it('lists registry values', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        values: [
          { name: '', type: 'REG_SZ', data: '' },
          { name: 'InstallDate', type: 'REG_DWORD', data: '1704067200' },
          { name: 'Bin', type: 'REG_BINARY', data: '00 01 0A FF' }
        ]
      })
    });

    const res = await app.request(
      `/system-tools/devices/${deviceId}/registry/values?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE`
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].name).toBe('(Default)');
    expect(body.data[1].data).toBe(1704067200);
    expect(body.data[2].data).toEqual([0, 1, 10, 255]);
  });

  it('gets registry value details', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        name: 'ProductName',
        type: 'REG_SZ',
        data: 'Windows 11 Pro'
      })
    });

    const res = await app.request(
      `/system-tools/devices/${deviceId}/registry/value?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE&name=ProductName`
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.name).toBe('ProductName');
  });

  it('sets a registry value and logs audit', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ success: true })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/registry/value`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hive: 'HKEY_LOCAL_MACHINE',
        path: 'SOFTWARE',
        name: 'TestValue',
        type: 'REG_SZ',
        data: 'Hello'
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  describe('registry 64-bit numbers and exact values', () => {
    const TWO_53_PLUS_1 = '9007199254740993';
    const MAX_U64 = '18446744073709551615';
    const readValues = async (values: unknown[]) => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ values }) });
      const res = await app.request(
        `/system-tools/devices/${deviceId}/registry/values?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE`
      );
      expect(res.status).toBe(200);
      return (await res.json()).data;
    };
    const put = async (body: Record<string, unknown>) => {
      mockDeviceSelect();
      return app.request(`/system-tools/devices/${deviceId}/registry/value`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hive: 'HKEY_LOCAL_MACHINE', path: 'SOFTWARE', name: 'Counter', ...body })
      });
    };
    const writes = () => mockExecuteCommand.mock.calls.filter((call) => call[1] === 'REGISTRY_SET');

    beforeEach(() => {
      mockExecuteCommand.mockReset();
      vi.mocked(createAuditLog).mockClear();
    });

    it.each([TWO_53_PLUS_1, MAX_U64, '0'])('reads REG_QWORD %s without losing a digit', async (digits) => {
      const [value] = await readValues([{ name: 'Counter', type: 'REG_QWORD', data: digits }]);
      expect(value).toMatchObject({ dataText: digits, exact: true });
      // `data` never holds a rounded number either.
      expect(String(value.data)).toBe(digits);
    });

    it('marks a REG_QWORD the agent sent as an unsafe number as not read exactly', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: `{"values":[{"name":"Counter","type":"REG_QWORD","data":${TWO_53_PLUS_1}}]}`
      });
      const res = await app.request(
        `/system-tools/devices/${deviceId}/registry/values?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE`
      );
      const [value] = (await res.json()).data;
      expect(value).toMatchObject({ exact: false, dataText: null, data: '' });
    });

    it.each([
      ['a cut string', 'REG_SZ', `${'a'.repeat(4093)}...`],
      ['cut binary', 'REG_BINARY', `${'AB '.repeat(1364)}A...`],
      ['a value the agent left out', 'REG_SZ', '<omitted: registry value is 70000 bytes; max readable size is 65536 bytes>'],
      ['binary the agent left out', 'REG_BINARY', '<omitted: registry value is 70000 bytes; max readable size is 65536 bytes>'],
      ['a type that cannot be written', 'REG_TYPE_0', '[0 1]'],
      ['text the agent could not decode', 'REG_SZ', 'a\uFFFDb'],
      ['a multi-string whose spaces are lost', 'REG_MULTI_SZ', ' a\nb'],
    ])('marks %s as not read exactly', async (_label, type, data) => {
      const [value] = await readValues([{ name: 'V', type, data }]);
      expect(value.exact).toBe(false);
    });

    it.each([
      ['cut binary shows only its whole bytes', 'AB CD E...', [0xab, 0xcd]],
      ['binary that was left out shows no bytes', '<omitted: registry value is 70000 bytes; max readable size is 65536 bytes>', []],
    ])('%s', async (_label, data, shown) => {
      const [value] = await readValues([{ name: 'V', type: 'REG_BINARY', data }]);
      expect(value).toMatchObject({ data: shown, exact: false });
    });

    it.each([
      [TWO_53_PLUS_1, TWO_53_PLUS_1],
      [MAX_U64, MAX_U64],
      ['0xFFFFFFFFFFFFFFFF', MAX_U64],
      ['0x20000000000001', TWO_53_PLUS_1],
      ['0', '0'],
      [0, '0'],
      [42, '42'],
    ])('writes REG_QWORD %s as the digits %s', async (data, sent) => {
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: '{"success":true}' });
      const res = await put({ type: 'REG_QWORD', data });
      expect(res.status).toBe(200);
      expect(writes()).toHaveLength(1);
      expect(writes()[0]![2]).toMatchObject({ type: 'REG_QWORD', data: sent });
      expect((await res.json()).data.dataText).toBe(sent);
    });

    it.each([
      ['REG_QWORD', '18446744073709551616'],
      ['REG_QWORD', '0x10000000000000000'],
      ['REG_QWORD', '-1'],
      ['REG_QWORD', '1.5'],
      ['REG_QWORD', '1e3'],
      ['REG_QWORD', '12abc'],
      ['REG_QWORD', ''],
      ['REG_QWORD', 9007199254740992],
      ['REG_QWORD', 1.5],
      ['REG_DWORD', '4294967296'],
      ['REG_DWORD', -1],
      ['REG_DWORD', 'abc'],
      ['REG_BINARY', '1g'],
      ['REG_BINARY', 'ABC'],
      ['REG_BINARY', [1, 256]],
    ])('refuses %s %j and sends nothing to the device', async (type, data) => {
      const res = await put({ type, data });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('invalid_registry_data');
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    it('writes only when the device still holds the value the edit started from', async () => {
      mockExecuteCommand
        .mockResolvedValueOnce({ status: 'completed', stdout: JSON.stringify({ name: 'Counter', type: 'REG_QWORD', data: TWO_53_PLUS_1 }) })
        .mockResolvedValueOnce({ status: 'completed', stdout: '{"success":true}' });
      const res = await put({ type: 'REG_QWORD', data: MAX_U64, expected: { type: 'REG_QWORD', data: TWO_53_PLUS_1 } });
      expect(res.status).toBe(200);
      expect(mockExecuteCommand.mock.calls.map((call) => call[1])).toEqual(['REGISTRY_GET', 'REGISTRY_SET']);
    });

    it.each([
      ['a neighbouring number', { type: 'REG_QWORD', data: '9007199254740992' }],
      ['another type', { type: 'REG_SZ', data: TWO_53_PLUS_1 }],
      ['a value it cannot read exactly', { type: 'REG_QWORD', data: '[1 2]' }],
    ])('does not write when the device now holds %s', async (_label, current) => {
      mockExecuteCommand.mockResolvedValueOnce({ status: 'completed', stdout: JSON.stringify({ name: 'Counter', ...current }) });
      const res = await put({ type: 'REG_QWORD', data: '1', expected: { type: 'REG_QWORD', data: TWO_53_PLUS_1 } });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('registry_value_changed');
      expect(writes()).toHaveLength(0);
      expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'set_registry_value', result: 'failure' }));
    });

    it('does not write, and does not call the write unverified, when the check itself fails', async () => {
      mockExecuteCommand.mockResolvedValueOnce({ status: 'timeout', error: 'timed out' });
      const res = await put({ type: 'REG_QWORD', data: '1', expected: { type: 'REG_QWORD', data: '0' } });
      expect(res.status).toBe(503);
      expect((await res.json()).unverified).toBeUndefined();
      expect(writes()).toHaveLength(0);
    });

    it.each([
      ['REG_SZ', 'old text', 'old text'],
      ['REG_MULTI_SZ', ['a', 'b'], 'a\nb'],
      ['REG_BINARY', [0, 171], '00 AB'],
      ['REG_DWORD', 7, '7'],
    ])('compares %s as the agent writes it', async (type, expected, agentData) => {
      mockExecuteCommand
        .mockResolvedValueOnce({ status: 'completed', stdout: JSON.stringify({ name: 'Counter', type, data: agentData, ...(type === 'REG_MULTI_SZ' ? { exact: true } : {}) }) })
        .mockResolvedValueOnce({ status: 'completed', stdout: '{"success":true}' });
      const res = await put({ type, data: expected, expected: { type, data: expected } });
      expect(res.status).toBe(200);
      expect(writes()).toHaveLength(1);
    });

    const answer = (value: Record<string, unknown>) => ({ status: 'completed', stdout: JSON.stringify({ name: 'Counter', ...value }) });
    const MISSING = { status: 'failed', error: 'value not found: The system cannot find the file specified.' };
    const sent = () => mockExecuteCommand.mock.calls.map((call) => call[1]);

    it.each([
      ['says it is whole', { exact: true }, true],
      ['says it is not', { exact: false }, false],
      ['says nothing, as an older one', {}, false],
    ])('calls a list exact only when the agent %s', async (_label, report, exact) => {
      const [value] = await readValues([{ name: 'V', type: 'REG_MULTI_SZ', data: 'a\nb', ...report }]);
      expect(value).toMatchObject({ data: ['a', 'b'], exact });
    });

    it.each([
      ['with what it started from', { expected: { type: 'REG_MULTI_SZ', data: ['a', 'b'] } }],
      ['without it', {}],
    ])('does not write over a list the agent did not call whole, %s', async (_label, extra) => {
      mockExecuteCommand.mockResolvedValueOnce(answer({ type: 'REG_MULTI_SZ', data: 'a\nb' }));
      const res = await put({ type: 'REG_MULTI_SZ', data: ['a'], ...extra });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('registry_list_not_exact');
      expect(sent()).toEqual(['REGISTRY_GET']);
    });

    const SCALARS = [['REG_SZ', 'a', 'a'], ['REG_EXPAND_SZ', '%A%', '%A%'], ['REG_DWORD', '7', 7], ['REG_QWORD', '7', '7']] as const;

    it.each(SCALARS)('%s is not exact when the agent says so, and exact when it says nothing', async (type, data) => {
      const [no, yes, silent] = await readValues([{ name: 'V', type, data, exact: false }, { name: 'V', type, data, exact: true }, { name: 'V', type, data }]);
      expect([no.exact, yes.exact, silent.exact]).toEqual([false, true, true]);
    });

    it.each(SCALARS)('does not write over a %s that the agent did not read exactly', async (type, data, shown) => {
      mockExecuteCommand.mockResolvedValueOnce(answer({ type, data, exact: false }));
      const res = await put({ type, data: shown, expected: { type, data: shown } });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('registry_value_not_exact');
      expect(sent()).toEqual(['REGISTRY_GET']);
    });

    it('creates a list where there is none', async () => {
      mockExecuteCommand.mockResolvedValueOnce(MISSING).mockResolvedValueOnce({ status: 'completed', stdout: '{}' });
      const res = await put({ type: 'REG_MULTI_SZ', data: ['a', 'b'], expected: null });
      expect(res.status).toBe(200);
      expect(sent()).toEqual(['REGISTRY_GET', 'REGISTRY_SET']);
      expect(writes()[0]![2]).toMatchObject({ data: 'a\nb' });
    });

    it.each([
      ['a blank entry', ['a', '', 'b']],
      ['only a blank entry', ['']],
      ['an entry of spaces', ['a', '  ']],
      ['white space in front', [' a']],
      ['white space behind', ['a\t']],
      ['a line break', ['a\nb']],
      ['a carriage return', ['a\rb']],
      ['a blank line in text', 'a\n\nb'],
    ])('refuses a list with %s', async (_label, data) => {
      const res = await put({ type: 'REG_MULTI_SZ', data });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('invalid_registry_data');
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    it('refuses a new value whose name exists', async () => {
      mockExecuteCommand.mockResolvedValueOnce(answer({ type: 'REG_SZ', data: 'here' }));
      const res = await put({ type: 'REG_SZ', data: 'new', expected: null });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('registry_value_exists');
      expect(sent()).toEqual(['REGISTRY_GET']);
    });

    it('writes a new value when the device has none of that name', async () => {
      mockExecuteCommand.mockResolvedValueOnce(MISSING).mockResolvedValueOnce({ status: 'completed', stdout: '{}' });
      expect((await put({ type: 'REG_SZ', data: 'new', expected: null })).status).toBe(200);
      expect(sent()).toEqual(['REGISTRY_GET', 'REGISTRY_SET']);
    });

    it.each([
      ['the key cannot be opened', 'failed to open key: Access is denied.'],
      ['the value is too large to read', 'registry value exceeds maximum readable size of 65536 bytes'],
    ])('writes no new value when %s', async (_label, error) => {
      mockExecuteCommand.mockResolvedValueOnce({ status: 'failed', error });
      expect((await put({ type: 'REG_SZ', data: 'new', expected: null })).status).toBeGreaterThanOrEqual(400);
      expect(writes()).toHaveLength(0);
    });

    it('answers 409 when the value an edit started from is gone', async () => {
      mockExecuteCommand.mockResolvedValueOnce(MISSING);
      const res = await put({ type: 'REG_SZ', data: 'new', expected: { type: 'REG_SZ', data: 'old' } });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('registry_value_changed');
    });

    describe('delete with the value that was shown', () => {
      const remove = async (body?: string) => {
        mockDeviceSelect();
        return app.request(
          `/system-tools/devices/${deviceId}/registry/value?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE&name=Counter`,
          { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body }
        );
      };
      const shown = (type: string, data: unknown, exact?: boolean) => JSON.stringify({ expected: { type, data, exact } });
      const LEFT_OUT = '<omitted: registry value is 70000 bytes; max readable size is 65536 bytes>';

      it.each([
        ['text', 'REG_SZ', 'a', { type: 'REG_SZ', data: 'a' }],
        ['a 64-bit number', 'REG_QWORD', MAX_U64, { type: 'REG_QWORD', data: MAX_U64 }],
        ['a list that is not whole', 'REG_MULTI_SZ', ['a', 'b'], { type: 'REG_MULTI_SZ', data: 'a\nb' }],
        ['binary', 'REG_BINARY', [0, 171], { type: 'REG_BINARY', data: '00 AB' }],
      ])('deletes %s the device still holds', async (_label, type, data, held) => {
        mockExecuteCommand.mockResolvedValueOnce(answer(held)).mockResolvedValueOnce({ status: 'completed', stdout: '{}' });
        expect((await remove(shown(type, data))).status).toBe(200);
        expect(sent()).toEqual(['REGISTRY_GET', 'REGISTRY_DELETE']);
      });

      it.each([
        ['other data', { type: 'REG_SZ', data: 'b' }],
        ['another type', { type: 'REG_EXPAND_SZ', data: 'a' }],
      ])('deletes nothing when the device holds %s', async (_label, held) => {
        mockExecuteCommand.mockResolvedValueOnce(answer(held));
        const res = await remove(shown('REG_SZ', 'a'));
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe('registry_value_changed');
        expect(sent()).toEqual(['REGISTRY_GET']);
        expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'delete_registry_value', result: 'failure' }));
      });

      it('answers 409 when the value is already gone', async () => {
        mockExecuteCommand.mockResolvedValueOnce(MISSING);
        expect((await remove(shown('REG_SZ', 'a'))).status).toBe(409);
        expect(sent()).toEqual(['REGISTRY_GET']);
      });

      it('deletes nothing, and does not call it unverified, when the check gets no answer', async () => {
        mockExecuteCommand.mockResolvedValueOnce({ status: 'timeout', error: 'timed out' });
        const res = await remove(shown('REG_SZ', 'a'));
        expect(res.status).toBe(503);
        expect((await res.json()).unverified).toBeUndefined();
        expect(sent()).toEqual(['REGISTRY_GET']);
      });

      it.each([
        ['text', 'REG_SZ', LEFT_OUT],
        ['binary', 'REG_BINARY', []],
        ['a list', 'REG_MULTI_SZ', [LEFT_OUT]],
      ])('can still delete %s that was too large to show', async (_label, type, data) => {
        mockExecuteCommand
          .mockResolvedValueOnce({ status: 'failed', error: 'registry value exceeds maximum readable size of 65536 bytes' })
          .mockResolvedValueOnce({ status: 'completed', stdout: '{}' });
        expect((await remove(shown(type, data, false))).status).toBe(200);
        expect(sent()).toEqual(['REGISTRY_GET', 'REGISTRY_DELETE']);
      });

      it.each([
        ['became too large to read', { status: 'failed', error: 'registry value exceeds maximum readable size of 65536 bytes' }],
        ['can no longer be read whole', answer({ type: 'REG_BINARY', data: '<omitted: registry value is 70000 bytes>' })],
      ])('deletes nothing when a value that was shown whole %s', async (_label, held) => {
        mockExecuteCommand.mockResolvedValueOnce(held);
        expect((await remove(shown('REG_BINARY', [], true))).status).toBe(409);
        expect(sent()).toEqual(['REGISTRY_GET']);
      });

      it.each([
        ['a list that was not whole', 'REG_MULTI_SZ', ['a', 'b']],
        ['a text that was cut', 'REG_SZ', `${'a'.repeat(4093)}...`],
      ])('deletes nothing when %s has become too large to read', async (_label, type, data) => {
        mockExecuteCommand.mockResolvedValueOnce({ status: 'failed', error: 'registry value exceeds maximum readable size of 65536 bytes' });
        const res = await remove(shown(type, data, false));
        expect(res.status).toBe(409);
        expect(sent()).toEqual(['REGISTRY_GET']);
      });

      it('refuses a body it cannot read, and deletes nothing', async () => {
        for (const body of ['{', '[]', '{"expected":{"type":"REG_SZ"}}', '{"expected":null}']) {
          expect((await remove(body)).status, body).toBe(400);
        }
        expect(mockExecuteCommand).not.toHaveBeenCalled();
      });

      it('deletes without a check for a caller that sends no body', async () => {
        mockExecuteCommand.mockResolvedValueOnce({ status: 'completed', stdout: '{}' });
        expect((await remove()).status).toBe(200);
        expect(sent()).toEqual(['REGISTRY_DELETE']);
      });
    });

    it('says when the agent left keys or values out', async () => {
      const read = async (what: 'keys' | 'values', payload: Record<string, unknown>) => {
        mockDeviceSelect();
        mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify(payload) });
        const res = await app.request(`/system-tools/devices/${deviceId}/registry/${what}?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE`);
        return (await res.json()).truncated;
      };
      const value = { name: 'V', type: 'REG_SZ', data: 'a' };
      expect(await read('keys', { keys: [{ name: 'A' }], truncated: true })).toBe(true);
      expect(await read('keys', { keys: [{ name: 'A' }] })).toBe(false);
      expect(await read('values', { values: Array(256).fill(value), truncated: true })).toBe(true);
      expect(await read('values', { values: [value] })).toBe(false);
      // Only the text of one value was cut: the list itself is complete.
      expect(await read('values', { values: [value, { ...value, data: `${'a'.repeat(4093)}...` }], truncated: true })).toBe(false);
    });
  });

  it('passes the asked number of entries on to the agent', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ entries: [] }) });
    await app.request(`/system-tools/devices/${deviceId}/files?path=/data&limit=5000`);
    expect(mockExecuteCommand.mock.calls.at(-1)![2]).toEqual({ path: '/data', limit: 5000 });
  });

  it('deletes a registry value and logs audit', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ deleted: true })
    });

    const res = await app.request(
      `/system-tools/devices/${deviceId}/registry/value?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE&name=TestValue`,
      { method: 'DELETE' }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  it('creates a registry key and logs audit', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ created: true })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/registry/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hive: 'HKEY_LOCAL_MACHINE',
        path: 'SOFTWARE\\Breeze'
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  it.each([
    ['says so', { created: false, existed: true }, true],
    ['created it', { created: true, existed: false }, undefined],
    ['says nothing, as an older one', { created: true }, undefined],
  ])('a registry key that is there already: the agent %s', async (_label, stdout, existed) => {
    mockDeviceSelect();
    vi.mocked(createAuditLog).mockClear();
    mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify(stdout) });
    const res = await app.request(`/system-tools/devices/${deviceId}/registry/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hive: 'HKEY_LOCAL_MACHINE', path: 'SOFTWARE\\Breeze' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ success: true, message: expect.stringMatching(existed ? /already exists/ : /created/) });
    expect(body.existed).toBe(existed);
    expect(vi.mocked(createAuditLog).mock.calls[0]![0].details).toEqual({ hive: 'HKEY_LOCAL_MACHINE', path: 'SOFTWARE\\Breeze', existed });
  });

  it('deletes a registry key and logs audit', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ deleted: true })
    });

    const res = await app.request(
      `/system-tools/devices/${deviceId}/registry/key?hive=HKEY_LOCAL_MACHINE&path=SOFTWARE\\Breeze`,
      { method: 'DELETE' }
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  it('lists event logs via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        logs: [
          { name: 'System', displayName: 'System', recordCount: 1000 },
          { name: 'Application', displayName: 'Application', recordCount: 800 }
        ]
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/eventlogs`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(2);
    expect(body.data[0].name).toBe('System');
    expect(body.data[0].recordCount).toBe(1000);
  });

  it('omits recordCount for a log the agent sent no count for, never 0 (#11975)', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        logs: [
          { name: 'Setup', displayName: 'Setup', recordCount: 0 },
          { name: 'HardwareEvents', displayName: 'HardwareEvents' }
        ]
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/eventlogs`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].recordCount).toBe(0);
    expect(body.data[1]).not.toHaveProperty('recordCount');
  });

  it('queries event logs via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        events: [
          {
            recordId: 15234,
            timeCreated: '2026-02-08T10:00:00.000Z',
            level: 'Error',
            source: 'Service Control Manager',
            eventId: 7001,
            message: 'A service failed to start',
            computer: 'KIT',
            userId: 'S-1-5-18'
          }
        ],
        total: 1,
        page: 1,
        limit: 50,
        totalPages: 1
      })
    });

    const res = await app.request(
      `/system-tools/devices/${deviceId}/eventlogs/System/events?level=critical&eventId=6008`
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].recordId).toBe(15234);
    expect(body.meta.total).toBe(1);
  });

  it('gets event log details via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        recordId: 15234,
        timeCreated: '2026-02-08T10:00:00.000Z',
        level: 'Warning',
        source: 'Kernel-General',
        eventId: 16,
        message: 'The access history in hive was cleared',
        computer: 'KIT',
        userId: 'S-1-5-18'
      })
    });

    const res = await app.request(
      `/system-tools/devices/${deviceId}/eventlogs/System/events/15234`
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.recordId).toBe(15234);
    expect(body.data.level).toBe('warning');
  });

  it('lists scheduled tasks via agent command', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        tasks: [{
          name: 'Windows Defender Scheduled Scan',
          path: '\\Microsoft\\Windows\\Windows Defender\\Windows Defender Scheduled Scan',
          status: 'ready',
          lastRun: '2026-02-08T09:00:00.000Z',
          nextRun: '2026-02-09T09:00:00.000Z',
          author: 'Microsoft Corporation',
          description: 'Scans for malicious software',
          triggers: ['Daily']
        }],
        total: 1,
        page: 1,
        limit: 2,
        totalPages: 1
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/tasks?limit=2&page=1`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].state).toBe('ready');
    expect(body.meta.total).toBe(1);
  });

  it('returns 500 on invalid scheduled task payload from agent', async () => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: '{not-json'
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/tasks?limit=2&page=1`);

    // 500, not 502: an origin 502 body is replaced by Cloudflare's branded
    // error page on hosted deployments, so the client can never read this.
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain('Failed to parse agent response');
    expect(body.code).toBe('invalid_agent_response');
  });

  it('gets task details via agent command', async () => {
    mockDeviceSelect();
    const encodedPath = encodeURIComponent('\\Microsoft\\Windows\\Windows Defender\\Windows Defender Scheduled Scan');
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        name: 'Windows Defender Scheduled Scan',
        path: '\\Microsoft\\Windows\\Windows Defender\\Windows Defender Scheduled Scan',
        status: 'running',
        lastRun: '2026-02-08T09:00:00.000Z',
        nextRun: '2026-02-09T09:00:00.000Z',
        triggers: ['Daily']
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/tasks/${encodedPath}`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.path).toContain('Windows Defender Scheduled Scan');
    expect(body.data.state).toBe('running');
  });

  it('runs task via agent command', async () => {
    mockDeviceSelect();
    const encodedPath = encodeURIComponent('\\Microsoft\\Windows\\Windows Defender\\Windows Defender Scheduled Scan');
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ success: true })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/tasks/${encodedPath}/run`, {
      method: 'POST'
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  it('enables task via agent command', async () => {
    mockDeviceSelect();
    const encodedPath = encodeURIComponent('\\Backup\\Daily Backup');
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ success: true })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/tasks/${encodedPath}/enable`, {
      method: 'POST'
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  it('disables task via agent command', async () => {
    mockDeviceSelect();
    const encodedPath = encodeURIComponent('\\Microsoft\\Windows\\WindowsUpdate\\Scheduled Start');
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({ success: true })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/tasks/${encodedPath}/disable`, {
      method: 'POST'
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(createAuditLog).toHaveBeenCalled();
  });

  it('gets scheduled task history via agent command', async () => {
    mockDeviceSelect();
    const encodedPath = encodeURIComponent('\\Microsoft\\Windows\\Windows Defender\\Windows Defender Scheduled Scan');
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        path: '\\Microsoft\\Windows\\Windows Defender\\Windows Defender Scheduled Scan',
        total: 1,
        history: [{
          id: '321',
          eventId: 102,
          timestamp: '2026-02-08T09:30:00.000Z',
          level: 'Information',
          message: 'Task completed',
          resultCode: 0
        }]
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/tasks/${encodedPath}/history?limit=10`);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].level).toBe('info');
    expect(body.data[0].resultCode).toBe(0);
  });

  describe('what the device answered, unchanged', () => {
    const agentEvent = (over: Record<string, unknown> = {}) => ({
      recordId: 900,
      timeCreated: '2026-02-08T10:00:00Z',
      level: 'Error',
      source: 'Disk',
      eventId: 7,
      message: 'bad block',
      ...over,
    });
    const answerEvents = (events: unknown[]) => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ events, total: events.length, page: 1, limit: 50, totalPages: 1 }) });
    };
    const queryEvents = (query: string) => app.request(`/system-tools/devices/${deviceId}/eventlogs/System/events?${query}`);
    const sentPayload = () => mockExecuteCommand.mock.calls.at(-1)![2] as Record<string, unknown>;

    it('asks the device for every chosen level, the dates, the source and the event id in one query', async () => {
      answerEvents([agentEvent()]);
      const res = await queryEvents(
        'levels=error,information&source=Disk&eventId=7&startTime=2026-02-01T00:00:00.000Z&endTime=2026-02-09T00:00:00.000Z&beforeRecordId=1000&limit=100',
      );
      expect(res.status).toBe(200);
      const payload = sentPayload();
      expect(payload.query).toBe(
        "*[System[(Level=2 or Level=0 or Level=4) and Provider[@Name='Disk'] and (EventID=7)"
        + " and TimeCreated[@SystemTime>='2026-02-01T00:00:00.000Z' and @SystemTime<='2026-02-09T00:00:00.000Z']"
        + ' and (EventRecordID<1000)]]',
      );
      // The agent refuses an XPath query that comes with its own filters.
      expect(payload).toMatchObject({ level: '', source: '', eventId: 0, limit: 100, page: 1 });
      expect((await res.json()).meta).toMatchObject({ filterApplied: true, hasMore: false });
    });

    it('asks for a start time alone, which was accepted and then forgotten', async () => {
      answerEvents([agentEvent()]);
      await queryEvents('startTime=2026-02-01T00:00:00.000Z');
      expect(sentPayload().query).toBe("*[System[TimeCreated[@SystemTime>='2026-02-01T00:00:00.000Z']]]");
    });

    it('asks for event id 0 alone, which the filter of the agent reads as no filter', async () => {
      answerEvents([agentEvent({ eventId: 0 })]);
      await queryEvents('eventId=0');
      expect(sentPayload()).toMatchObject({ query: '*[System[(EventID=0)]]', eventId: 0 });
    });

    it('sends a query without the new filters exactly as before', async () => {
      answerEvents([]);
      await queryEvents('level=critical&source=Disk&eventId=6008');
      expect(sentPayload()).toEqual({ logName: 'System', level: 'critical', source: 'Disk', eventId: 6008, page: 1, limit: 50 });
    });

    it('quotes a source with an apostrophe and refuses one that cannot be quoted', async () => {
      answerEvents([]);
      await queryEvents(`levels=error&source=${encodeURIComponent("O'Neil")}`);
      expect(sentPayload().query).toContain(`Provider[@Name="O'Neil"]`);
      mockExecuteCommand.mockClear();
      mockDeviceSelect();
      const refused = await queryEvents(`levels=error&source=${encodeURIComponent(`a'b"c`)}`);
      expect(refused.status).toBe(400);
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    it.each(['levels=error,loud', 'levels=', 'eventId=abc', 'beforeRecordId=-1', 'beforeRecordId=1%20or%201=1'])(
      'refuses the filter %s instead of dropping it', async (query) => {
        answerEvents([]);
        expect((await queryEvents(query)).status).toBe(400);
        expect(mockExecuteCommand).not.toHaveBeenCalled();
      });

    it('leaves out events outside the filter and says so when an older agent ignored the query', async () => {
      answerEvents([agentEvent({ recordId: 1, level: 'Error' }), agentEvent({ recordId: 2, level: 'Warning' })]);
      const body = await (await queryEvents('levels=error&limit=2')).json();
      expect(body.data.map((e: { recordId: number }) => e.recordId)).toEqual([1]);
      // No cursor to go on from, so no "more" that asking again would bring.
      expect(body.meta).toMatchObject({ filterApplied: false, hasMore: false });
    });

    it('says when there are more events behind the last one', async () => {
      answerEvents([agentEvent({ recordId: 2 }), agentEvent({ recordId: 1 })]);
      expect((await (await queryEvents('levels=error&limit=2')).json()).meta.hasMore).toBe(true);
    });

    it('passes on a level it cannot read as unknown, with the word the device used', async () => {
      answerEvents([agentEvent({ level: 'Fehler' }), agentEvent({ level: '' })]);
      const body = await (await queryEvents('levels=error')).json();
      expect(body.data[0]).toMatchObject({ level: 'unknown', levelText: 'Fehler' });
      expect(body.data[1].level).toBe('unknown');
      expect(body.data[1]).not.toHaveProperty('levelText');
      expect(body.meta.filterApplied).toBe(true);
    });

    it('lists up to 500 tasks in one answer and passes on that the list was cut', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ tasks: [], total: 500, truncated: true }) });
      const res = await app.request(`/system-tools/devices/${deviceId}/tasks?limit=500`);
      expect(sentPayload().limit).toBe(500);
      expect((await res.json()).meta).toMatchObject({ total: 500, truncated: true });
    });

    it.each([
      ['files?path=/srv', { path: '/srv', entries: [], truncated: true }],
      ['files/trash', { items: [], truncated: true }],
    ])('passes on that the list of %s was cut', async (path, payload) => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify(payload) });
      const body = await (await app.request(`/system-tools/devices/${deviceId}/${path}`)).json();
      expect(body.truncated).toBe(true);
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ ...payload, truncated: undefined }) });
      expect((await (await app.request(`/system-tools/devices/${deviceId}/${path}`)).json()).truncated).toBe(false);
    });

    it('does not call a failed or unreadable service stopped, or an unreadable start type manual', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ services: [
        { name: 'a', status: 'Failed', startupType: 'Automatic' },
        { name: 'b', status: 'Unknown', startupType: 'Unknown' },
        { name: 'c', status: 'PausePending', startupType: 'Manual' },
        { name: 'd' },
      ] }) });
      const { data } = await (await app.request(`/system-tools/devices/${deviceId}/services`)).json();
      expect(data.map((s: { status: string; startType: string }) => [s.status, s.startType])).toEqual([
        ['failed', 'auto'], ['unknown', 'unknown'], ['unknown', 'manual'], ['unknown', 'unknown'],
      ]);
    });
  });

  it('downloads file content via agent command', async () => {
    mockDeviceSelect();
    const encoded = Buffer.from('hello from device', 'utf8').toString('base64');
    mockExecuteCommand.mockResolvedValue({
      status: 'completed',
      stdout: JSON.stringify({
        path: '/tmp/example.txt',
        size: 17,
        encoding: 'base64',
        content: encoded
      })
    });

    const res = await app.request(`/system-tools/devices/${deviceId}/files/download?path=%2Ftmp%2Fexample.txt`);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('example.txt');
    const content = Buffer.from(await res.arrayBuffer()).toString('utf8');
    expect(content).toBe('hello from device');
  });

  describe('POST /files/copy', () => {
    it('returns 404 when device not found', async () => {
      mockDeviceSelect(null as any);
      const res = await app.request(`/system-tools/devices/${deviceId}/files/copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ sourcePath: '/tmp/a.txt', destPath: '/tmp/b.txt' }]
        })
      });
      expect(res.status).toBe(404);
    });

    it('returns results for successful copy', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: JSON.stringify({ success: true })
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/files/copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ sourcePath: '/tmp/a.txt', destPath: '/tmp/b.txt' }]
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toHaveLength(1);
      expect(body.results[0].status).toBe('success');
      expect(body.results[0].sourcePath).toBe('/tmp/a.txt');
      expect(body.results[0].destPath).toBe('/tmp/b.txt');
    });

    it('handles failed copy operation', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'failed',
        error: 'Permission denied'
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/files/copy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ sourcePath: '/tmp/a.txt', destPath: '/tmp/b.txt' }]
        })
      });

      // 200 even when every item failed: the batch WAS processed, and the
      // per-item detail below is the payload that matters. Answering 502 got
      // this body replaced by Cloudflare's branded page, so the UI could only
      // say "Copy failed" with no per-item reason at all.
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toHaveLength(1);
      expect(body.results[0].status).toBe('failure');
      expect(body.results[0].error).toBe('Permission denied');
      expect(body.results[0].code).toBe(ERROR_CODES.AGENT_EXECUTION_FAILED);
    });
  });

  describe('POST /files/move', () => {
    it('returns 404 when device not found', async () => {
      mockDeviceSelect(null as any);
      const res = await app.request(`/system-tools/devices/${deviceId}/files/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ sourcePath: '/tmp/old.txt', destPath: '/tmp/new.txt' }]
        })
      });
      expect(res.status).toBe(404);
    });

    it('returns results for successful move', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: JSON.stringify({ success: true })
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/files/move`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [{ sourcePath: '/tmp/old.txt', destPath: '/tmp/new.txt' }]
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toHaveLength(1);
      expect(body.results[0].status).toBe('success');
      expect(body.results[0].sourcePath).toBe('/tmp/old.txt');
      expect(body.results[0].destPath).toBe('/tmp/new.txt');
    });
  });

  describe.each([
    ['copy', 'Nothing was copied', 'file_copy'],
    ['move', 'Nothing was moved', 'file_rename'],
  ])('POST /files/%s onto the source itself', (verb, said, command) => {
    const send = async (osType: string, items: Array<[string, string]>) => {
      mockDeviceSelect({ ...deviceRecord, osType } as any);
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: '{}' });
      const res = await app.request(`/system-tools/devices/${deviceId}/files/${verb}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: items.map(([sourcePath, destPath]) => ({ sourcePath, destPath })) }),
      });
      expect(res.status).toBe(200);
      return (await res.json()).results;
    };

    it.each([
      ['linux', '/srv/a.txt', '/srv/a.txt'],
      ['linux', '/srv/a.txt', '/srv/./a.txt'],
      ['linux', '/srv/a.txt', '/srv//a.txt'],
      ['linux', '/srv/folder', '/srv/folder/'],
      ['macos', '/Users/Shared/a.txt', '/Users/shared/A.txt'],
      ['windows', 'C:\\Temp\\a.txt', 'C:/Temp/a.txt'],
      ['windows', 'C:\\Temp\\a.txt', 'c:\\temp\\.\\A.TXT'],
      ['windows', 'C:\\Temp\\folder\\', 'C:\\Temp\\folder'],
    ])('on %s refuses %s to %s and sends nothing', async (osType, from, to) => {
      const [result] = await send(osType, [[from, to]]);
      expect(result).toMatchObject({ sourcePath: from, destPath: to, status: 'failure', code: 'same_path' });
      expect(result.error).toContain(said);
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    it.each([
      ['linux', '/srv/data', '/srv/data/copy'],
      ['linux', '/srv/data/', '/srv//data/./sub/data'],
      ['linux', '/', '/srv'],
      ['macos', '/Users/ann/Data', '/users/ANN/DATA/Data'],
      ['macos', '/Users/ann/Straße', '/Users/ann/strasse/copy'],
      ['macos', '/Users/ann/caf\u00e9', '/Users/ann/cafe\u0301/copy'],
      ['windows', 'C:\\Data', 'c:/DATA/Data'],
      ['windows', 'C:\\', 'C:\\Data'],
      ['windows', 'C:\\Data', 'C:\\Data. \\copy'],
      ['windows', 'C:\\Data\\sub', 'C:\\Data.\\Sub \\copy'],
    ])('on %s refuses %s to %s, which lies inside it, and sends nothing', async (osType, from, to) => {
      const [result] = await send(osType, [[from, to]]);
      expect(result).toMatchObject({ sourcePath: from, destPath: to, status: 'failure', code: 'target_inside_source' });
      expect(result.error).toContain(said);
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    // Replacing the folder that holds the source writes over the source.
    it.each([
      ['linux', '/x/foo/foo', '/x/foo'],
      ['linux', '/x/foo/sub/foo/', '/x/./foo'],
      ['macos', '/Users/ann/Data/data', '/Users/ann/DATA'],
      ['windows', 'C:\\Data\\Data', 'c:/data'],
      ['windows', 'C:\\Data. \\sub\\Data', 'C:\\Data'],
    ])('on %s refuses %s to %s, which holds it, and sends nothing', async (osType, from, to) => {
      const [result] = await send(osType, [[from, to]]);
      expect(result).toMatchObject({ sourcePath: from, destPath: to, status: 'failure', code: 'source_inside_target' });
      expect(result.error).toContain(said);
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    it.each([
      ['linux', '/x/foo2/foo', '/x/foo'],
      ['linux', '/srv/data.', '/srv/data'],
      ['linux', '/srv/data', '/srv/data2/copy'],
      ['linux', '/srv/data', '/srv/DATA/copy'],
      ['windows', 'C:\\Data\\sub', 'C:\\Data\\other'],
    ])('on %s sends %s to %s, which is another folder', async (osType, from, to) => {
      expect((await send(osType, [[from, to]]))[0].status).toBe('success');
    });

    it('runs the other items of the request', async () => {
      const results = await send('linux', [['/srv/a.txt', '/srv/a.txt'], ['/srv/b.txt', '/srv/c.txt']]);
      expect(results.map((r: { status: string }) => r.status)).toEqual(['failure', 'success']);
      expect(mockExecuteCommand.mock.calls.map((call) => call[1])).toEqual([command]);
    });

    it.each([
      ['/srv/a.txt', '/srv/A.txt'],
      ['/srv/a\\b', '/srv/a/b'],
    ])('on linux %s and %s are two files', async (from, to) => {
      expect((await send('linux', [[from, to]]))[0].status).toBe('success');
    });
  });

  describe('POST /files/delete', () => {
    it('returns 404 when device not found', async () => {
      mockDeviceSelect(null as any);
      const res = await app.request(`/system-tools/devices/${deviceId}/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: ['/tmp/delete-me.txt']
        })
      });
      expect(res.status).toBe(404);
    });

    it('returns results for successful delete', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: JSON.stringify({ success: true })
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/files/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paths: ['/tmp/delete-me.txt']
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toHaveLength(1);
      expect(body.results[0].status).toBe('success');
      expect(body.results[0].path).toBe('/tmp/delete-me.txt');
    });
  });

  describe('GET /files/trash', () => {
    it('returns 404 when device not found', async () => {
      mockDeviceSelect(null as any);
      const res = await app.request(`/system-tools/devices/${deviceId}/files/trash`);
      expect(res.status).toBe(404);
    });

    it('returns trash items', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: JSON.stringify({
          items: [
            { trashId: 'trash-1', originalPath: '/tmp/deleted.txt', deletedAt: '2026-02-08T10:00:00.000Z', size: 1024 },
            { trashId: 'trash-2', originalPath: '/tmp/old.log', deletedAt: '2026-02-07T08:00:00.000Z', size: 512 }
          ]
        })
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/files/trash`);

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.data[0].trashId).toBe('trash-1');
      expect(body.data[1].originalPath).toBe('/tmp/old.log');
    });
  });

  describe('POST /files/trash/restore', () => {
    it('returns 404 when device not found', async () => {
      mockDeviceSelect(null as any);
      const res = await app.request(`/system-tools/devices/${deviceId}/files/trash/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trashIds: ['trash-1']
        })
      });
      expect(res.status).toBe(404);
    });

    it('returns results for successful restore', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: JSON.stringify({ restoredPath: '/tmp/restored.txt' })
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/files/trash/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trashIds: ['trash-1']
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results).toHaveLength(1);
      expect(body.results[0].status).toBe('success');
      expect(body.results[0].trashId).toBe('trash-1');
      expect(body.results[0].restoredPath).toBe('/tmp/restored.txt');
    });
  });

  describe('POST /files/trash/purge', () => {
    it('returns 404 when device not found', async () => {
      mockDeviceSelect(null as any);
      const res = await app.request(`/system-tools/devices/${deviceId}/files/trash/purge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trashIds: ['trash-1']
        })
      });
      expect(res.status).toBe(404);
    });

    it('returns success for purge', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'completed',
        stdout: JSON.stringify({ purged: 3 })
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/files/trash/purge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trashIds: ['trash-1', 'trash-2', 'trash-3']
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.purged).toBe(3);
    });

    const purge = (body: unknown) => app.request(`/system-tools/devices/${deviceId}/files/trash/purge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    // An empty list is what the agent takes as "everything".
    it.each([
      ['an empty list', { trashIds: [] }],
      ['nothing said', {}],
      ['a list and everything', { trashIds: ['trash-1'], purgeAll: true }],
      ['purgeAll: false', { purgeAll: false }],
      // The trash folder itself, by a name that only Windows gives it or by any.
      ...['.', '. ', ' ', '...', ' . '].map((id): [string, unknown] => [`the id "${id}"`, { trashIds: ['trash-1', id] }]),
    ])('refuses %s and sends nothing', async (_case, body) => {
      mockDeviceSelect();
      expect((await purge(body)).status).toBe(400);
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    it.each(['.', '. ', ' ', '...'])('restore refuses the id "%s" too', async (id) => {
      mockDeviceSelect();
      const res = await app.request(`/system-tools/devices/${deviceId}/files/trash/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashIds: [id] }),
      });
      expect(res.status).toBe(400);
      expect(mockExecuteCommand).not.toHaveBeenCalled();
    });

    it('takes an id with dots and spaces in it', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ purged: 1 }) });
      expect((await purge({ trashIds: ['1700000000000-my report.txt'] })).status).toBe(200);
    });

    it('empties the whole trash only when that is said', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ purged: 9 }) });
      const res = await purge({ purgeAll: true });
      expect(await res.json()).toMatchObject({ success: true, purged: 9 });
      expect(mockExecuteCommand.mock.calls[0]!.slice(1, 3)).toEqual(['file_trash_purge', { trashIds: [] }]);
      expect(vi.mocked(createAuditLog).mock.calls[0]![0]).toMatchObject({ details: { purgeAll: true } });
    });

    it('passes on which items the device could not remove', async () => {
      mockDeviceSelect();
      const errors = ['trash-2: access is denied'];
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ purged: 1, errors }) });
      const res = await purge({ trashIds: ['trash-1', 'trash-2'] });
      expect(await res.json()).toEqual({ success: true, purged: 1, errors });
    });

    it('does not claim that nothing went when the device sent no count', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: '' });
      const body = await (await purge({ trashIds: ['trash-1'] })).json();
      expect(body).toEqual({ success: true, warning: expect.any(String) });
    });

    it.each([[undefined], [[]], ['no list'], [[7, null]]])('leaves the errors out when the device sends %j', async (errors) => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify({ purged: 1, errors }) });
      expect(await (await purge({ trashIds: ['trash-1'] })).json()).toEqual({ success: true, purged: 1 });
    });

    it('is unverified when it ran into the time limit', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'timeout', error: 'Command timed out after 30000ms' });
      const res = await purge({ trashIds: ['trash-1'] });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'AGENT_TIMEOUT', unverified: true });
    });
  });

  it.each([[{ copied: true, skippedLinks: 2 }, 2], [{ copied: true }, undefined], [{ skippedLinks: 'x' }, undefined]])('a folder copy answered with %j', async (stdout, skippedLinks) => {
    mockDeviceSelect();
    mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify(stdout) });
    const res = await app.request(`/system-tools/devices/${deviceId}/files/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ sourcePath: '/srv/a', destPath: '/srv/x/a' }] }),
    });
    const [item] = (await res.json()).results;
    expect(item.status).toBe('success');
    expect(item.skippedLinks).toBe(skippedLinks);
    expect((vi.mocked(createAuditLog).mock.calls[0]![0].details as Record<string, unknown>).skippedLinks).toBe(skippedLinks);
  });

  const poolTimeout = () => new DbPoolAcquireTimeoutError({ contextLabel: 'test', elapsedMs: 5, timeoutMs: 5 });
  /** What executeCommand throws when it got no connection for writing the command. */
  const busyBeforeCommand = () => {
    const err = poolTimeout();
    noteBeforeCommand(err);
    return err;
  };

  describe('a process, service, task or registry action whose answer is lost', () => {
    const key = 'hive=HKEY_LOCAL_MACHINE&path=SOFTWARE';
    const json = (method: string, body: unknown) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const taskUrl = `/tasks/${encodeURIComponent('\\Backup')}`;
    const ACTIONS: Array<[string, string, RequestInit]> = [
      ['kill process', '/processes/7/kill', { method: 'POST' }],
      ['start service', '/services/web/start', { method: 'POST' }],
      ['stop service', '/services/web/stop', { method: 'POST' }],
      ['restart service', '/services/web/restart', { method: 'POST' }],
      ['run task', `${taskUrl}/run`, { method: 'POST' }],
      ['enable task', `${taskUrl}/enable`, { method: 'POST' }],
      ['disable task', `${taskUrl}/disable`, { method: 'POST' }],
      ['set value', '/registry/value', json('PUT', { hive: 'HKEY_LOCAL_MACHINE', path: 'SOFTWARE', name: 'V', type: 'REG_SZ', data: 'a' })],
      ['delete value', `/registry/value?${key}&name=V`, { method: 'DELETE' }],
      ['create key', '/registry/key', json('POST', { hive: 'HKEY_LOCAL_MACHINE', path: 'SOFTWARE\\B' })],
      ['delete key', `/registry/key?${key}\\B`, { method: 'DELETE' }],
    ];
    const act = (url: string, init: RequestInit) => {
      mockDeviceSelect();
      return app.request(`/system-tools/devices/${deviceId}${url}`, init);
    };

    it.each(ACTIONS)('%s: an exception after it was sent is unverified', async (_label, url, init) => {
      mockExecuteCommand.mockRejectedValue(new Error('internal detail'));
      const res = await act(url, init);
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body).toMatchObject({ unverified: true, code: 'AGENT_EXECUTION_FAILED' });
      expect(JSON.stringify(body)).not.toContain('internal detail');
    });

    it.each(ACTIONS)('%s: a busy database before the command was written is a failure', async (_label, url, init) => {
      mockExecuteCommand.mockRejectedValue(busyBeforeCommand());
      const res = await act(url, init);
      const body = await res.json();
      expect(body.unverified).toBeUndefined();
      expect(body).toMatchObject({ error: expect.stringMatching(/busy.*Nothing was sent/), code: 'AGENT_EXECUTION_FAILED' });
      expect(captureException).not.toHaveBeenCalled();
    });

    it('a busy database after the command was written is unverified', async () => {
      mockExecuteCommand.mockRejectedValue(poolTimeout());
      const [, url, init] = ACTIONS[0]!;
      expect(await (await act(url, init)).json()).toMatchObject({ unverified: true });
      expect(captureException).toHaveBeenCalledTimes(1);
    });

    it('another error while the command was written is unverified', async () => {
      const err = new Error('connection lost');
      noteBeforeCommand(err);
      mockExecuteCommand.mockRejectedValue(err);
      const [, url, init] = ACTIONS[0]!;
      expect(await (await act(url, init)).json()).toMatchObject({ unverified: true });
    });

    it.each(ACTIONS)('%s: what was done is told although the audit entry failed', async (_label, url, init) => {
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: '{}' });
      vi.mocked(createAuditLog).mockRejectedValueOnce(new Error('audit down'));
      const res = await act(url, init);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true });
    });
  });

  // The command may be on its way when something fails here.
  describe('a file action whose answer is lost', () => {
    const post = (path: string, body: unknown) => {
      mockDeviceSelect();
      return app.request(`/system-tools/devices/${deviceId}/files/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    };
    const items = [{ sourcePath: '/srv/a.txt', destPath: '/srv/x/a.txt' }];

    it.each([
      ['copy', { items }],
      ['move', { items }],
      ['delete', { paths: ['/srv/a.txt'] }],
      ['trash/restore', { trashIds: ['trash-1'] }],
    ])('%s: the item is unverified, and the reason inside is not told', async (path, body) => {
      mockExecuteCommand.mockRejectedValue(new Error('internal detail'));
      const res = await post(path, body);
      expect(res.status).toBe(200);
      const { results } = await res.json();
      expect(results).toEqual([expect.objectContaining({ status: 'failure', unverified: true, code: 'AGENT_EXECUTION_FAILED' })]);
      expect(JSON.stringify(results)).not.toContain('internal detail');
      expect(vi.mocked(createAuditLog).mock.calls[0]![0]).toMatchObject({
        result: 'failure', details: { unverified: true }, errorMessage: expect.stringMatching(/^\[unverified\]/),
      });
    });

    it.each(INTERRUPTED_TEXTS.flatMap((error) => [
      ['copy', { items }, error] as const,
      ['move', { items }, error] as const,
      ['delete', { paths: ['/srv/a.txt'] }, error] as const,
      ['delete', { paths: ['/srv/a.txt'], permanent: true }, error] as const,
      ['trash/restore', { trashIds: ['trash-1'] }, error] as const,
    ]))('%s of %j is not known when the agent answers "%s"', async (path, body, error) => {
      mockExecuteCommand.mockResolvedValue({ status: 'failed', exitCode: 1, error, provenance: 'agent_result' });
      const { results } = await (await post(path, body)).json();
      expect(results).toEqual([expect.objectContaining({ status: 'failure', unverified: true, code: 'AGENT_TIMEOUT', error: expect.stringContaining('may have completed') })]);
      expect(vi.mocked(createAuditLog).mock.calls[0]![0]).toMatchObject({
        result: 'failure', details: { unverified: true }, errorMessage: `[unverified] ${error}`,
      });
    });

    it.each(INTERRUPTED_TEXTS.flatMap((error) => [
      ['upload', { path: '/srv/a.txt', content: 'x' }, error] as const,
      ['mkdir', { path: '/srv/new' }, error] as const,
      ['trash/purge', { trashIds: ['trash-1'] }, error] as const,
      ['trash/purge', { purgeAll: true }, error] as const,
    ]))('%s of %j is not known when the agent answers "%s"', async (path, body, error) => {
      mockExecuteCommand.mockResolvedValue({ status: 'failed', exitCode: 1, error, provenance: 'agent_result' });
      const res = await post(path, body);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ unverified: true, code: 'AGENT_TIMEOUT', error: expect.stringContaining('may have completed') });
      expect(vi.mocked(createAuditLog).mock.calls[0]![0]).toMatchObject({ result: 'failure', errorMessage: `[unverified] ${error}` });
    });

    it.each(['files?path=/srv', 'files/drives', 'files/download?path=/srv/a.txt', 'files/trash'])('GET %s can be tried again when the agent was interrupted', async (path) => {
      for (const error of INTERRUPTED_TEXTS) {
        mockDeviceSelect();
        mockExecuteCommand.mockResolvedValue({ status: 'failed', exitCode: 1, error, provenance: 'agent_result' });
        const res = await app.request(`/system-tools/devices/${deviceId}/${path}`);
        expect(res.status).toBe(503);
        const json = await res.json();
        expect(json).toMatchObject({ code: 'DEVICE_UNREACHABLE' });
        expect(json).not.toHaveProperty('unverified');
      }
    });

    it('an item that a busy database kept from being sent has failed, and the next one is still tried', async () => {
      mockExecuteCommand.mockRejectedValueOnce(busyBeforeCommand()).mockResolvedValueOnce({ status: 'completed', stdout: '{}' });
      const { results } = await (await post('copy', { items: [...items, { sourcePath: '/srv/b.txt', destPath: '/srv/x/b.txt' }] })).json();
      expect(results.map((r: { status: string }) => r.status)).toEqual(['failure', 'success']);
      expect(results[0].error).toMatch(/Nothing was sent/);
      expect(results[0].unverified).toBeFalsy();
    });

    it.each([
      ['upload', { path: '/srv/a.txt', content: 'x' }],
      ['mkdir', { path: '/srv/new' }],
      ['trash/purge', { trashIds: ['trash-1'] }],
    ])('%s: the answer is unverified', async (path, body) => {
      mockExecuteCommand.mockRejectedValue(new Error('connection lost'));
      const res = await post(path, body);
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ unverified: true, code: 'AGENT_EXECUTION_FAILED' });
    });

    it.each([
      ['upload', { path: '/srv/a.txt', content: 'x' }, { size: 1 }],
      ['mkdir', { path: '/srv/new' }, { path: '/srv/new' }],
      ['copy', { items }, {}],
      ['trash/purge', { trashIds: ['trash-1'] }, { purged: 1 }],
    ])('%s: what the device did is told although the audit entry failed', async (path, body, stdout) => {
      mockExecuteCommand.mockResolvedValue({ status: 'completed', stdout: JSON.stringify(stdout) });
      vi.mocked(createAuditLog).mockRejectedValueOnce(new Error('audit down'));
      const res = await post(path, body);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success ?? json.results[0].status === 'success').toBe(true);
    });
  });

  // Issue #4025. Every systemTools route outside the File Browser tested
  // `result.status === 'failed'` and nothing else, so a `status: 'timeout'`
  // result fell straight through into the success path:
  //
  //   - `kill_process` answered `{ success: true, "Process N terminated
  //     successfully" }` when the agent never replied — while the audit row it
  //     had just written said `result: 'failure'`. The trail and the response
  //     actively contradicted each other about whether a device was mutated.
  //   - Every listing parsed `undefined` stdout as `{}` and returned HTTP 200
  //     with an empty array, so a technician read "no processes running" off a
  //     device that simply did not answer in time.
  //
  // These routes now share the File Browser's classifier. The table below
  // covers every one of the 25 sites so a new route cannot regress silently.
  describe('agent timeout is never reported as success (#4025)', () => {
    const taskPath = encodeURIComponent('\\Backup\\Daily Backup');
    const registryQs = 'hive=HKEY_LOCAL_MACHINE&path=SOFTWARE';
    const jsonPost = (body: unknown) => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    type RouteCase = {
      label: string;
      path: string;
      init?: RequestInit;
      /** Route changes device state → response must warn the result is unverified. */
      mutating: boolean;
      /** `action` on the audit row a mutating route writes. */
      audit?: string;
    };

    const routes: RouteCase[] = [
      // processes.ts
      { label: 'processes:list', path: '/processes', mutating: false },
      { label: 'processes:get', path: '/processes/2048', mutating: false },
      { label: 'processes:kill', path: '/processes/3456/kill?force=true', init: { method: 'POST' }, mutating: true, audit: 'kill_process' },
      // services.ts
      { label: 'services:list', path: '/services', mutating: false },
      { label: 'services:get', path: '/services/WinRM', mutating: false },
      { label: 'services:start', path: '/services/WinRM/start', init: { method: 'POST' }, mutating: true, audit: 'start_service' },
      { label: 'services:stop', path: '/services/WinRM/stop', init: { method: 'POST' }, mutating: true, audit: 'stop_service' },
      { label: 'services:restart', path: '/services/WinRM/restart', init: { method: 'POST' }, mutating: true, audit: 'restart_service' },
      // registry.ts
      { label: 'registry:keys', path: `/registry/keys?${registryQs}`, mutating: false },
      { label: 'registry:values', path: `/registry/values?${registryQs}`, mutating: false },
      { label: 'registry:value:get', path: `/registry/value?${registryQs}&name=ProductName`, mutating: false },
      {
        label: 'registry:value:set',
        path: '/registry/value',
        init: {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hive: 'HKEY_LOCAL_MACHINE', path: 'SOFTWARE', name: 'TestValue', type: 'REG_SZ', data: 'Hello' }),
        },
        mutating: true,
        audit: 'set_registry_value',
      },
      {
        // The read that precedes a write: nothing was written, so it is not `mutating`.
        label: 'registry:value:check',
        path: '/registry/value',
        init: {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hive: 'HKEY_LOCAL_MACHINE', path: 'SOFTWARE', name: 'TestValue', type: 'REG_SZ', data: 'Hello', expected: { type: 'REG_SZ', data: 'Old' } }),
        },
        mutating: false,
      },
      { label: 'registry:value:delete', path: `/registry/value?${registryQs}&name=TestValue`, init: { method: 'DELETE' }, mutating: true, audit: 'delete_registry_value' },
      {
        // The read before a delete that says which value was shown: nothing was deleted yet.
        label: 'registry:value:delete:check',
        path: `/registry/value?${registryQs}&name=TestValue`,
        init: { method: 'DELETE', body: JSON.stringify({ expected: { type: 'REG_SZ', data: 'x' } }) },
        mutating: false,
        audit: 'delete_registry_value',
      },
      { label: 'registry:key:create', path: '/registry/key', init: jsonPost({ hive: 'HKEY_LOCAL_MACHINE', path: 'SOFTWARE\\Breeze' }), mutating: true, audit: 'create_registry_key' },
      { label: 'registry:key:delete', path: `/registry/key?${registryQs}\\Breeze`, init: { method: 'DELETE' }, mutating: true, audit: 'delete_registry_key' },
      // eventLogs.ts
      { label: 'eventLogs:list', path: '/eventlogs', mutating: false },
      { label: 'eventLogs:info', path: '/eventlogs/System', mutating: false },
      { label: 'eventLogs:query', path: '/eventlogs/System/events', mutating: false },
      { label: 'eventLogs:get', path: '/eventlogs/System/events/15234', mutating: false },
      // scheduledTasks.ts
      { label: 'tasks:list', path: '/tasks', mutating: false },
      { label: 'tasks:get', path: `/tasks/${taskPath}`, mutating: false },
      { label: 'tasks:history', path: `/tasks/${taskPath}/history?limit=10`, mutating: false },
      { label: 'tasks:run', path: `/tasks/${taskPath}/run`, init: { method: 'POST' }, mutating: true, audit: 'run_scheduled_task' },
      { label: 'tasks:enable', path: `/tasks/${taskPath}/enable`, init: { method: 'POST' }, mutating: true, audit: 'enable_scheduled_task' },
      { label: 'tasks:disable', path: `/tasks/${taskPath}/disable`, init: { method: 'POST' }, mutating: true, audit: 'disable_scheduled_task' },
    ];

    // Cross-reference the table against the SOURCE, not against itself.
    //
    // `expect(routes).toHaveLength(25)` was the first version of this and it
    // was a lie: the array literal is declared 40 lines up, so the assertion
    // only fails if someone deletes a row — never if someone adds a route to
    // one of the five files without a row here, which is the case the guard
    // exists for. Proven by adding a 26th real call site and watching the
    // suite stay green.
    //
    // Reading the files is what makes it a guard. Every `executeCommand` in
    // these five modules must be followed by an `isCommandFailure` gate, and
    // the table must have one row per gate.
    it('has one row per agent command in the five converted route files', () => {
      const files = ['processes', 'services', 'registry', 'eventLogs', 'scheduledTasks'];
      const ungated: string[] = [];
      let dispatchTotal = 0;

      for (const name of files) {
        const src = readFileSync(join(__dirname, 'systemTools', `${name}.ts`), 'utf8');

        // Pair each dispatch with the text that FOLLOWS it, up to the next
        // dispatch. Counting `executeCommand`s, `executeWrite`s and `isCommandFailure`s
        // separately and comparing the totals would let one route grow a
        // second gate while another loses its only one — the totals still
        // balance and #4025 walks back in. Matching on a bare
        // `isCommandFailure(` reference rather than a full `if (…) {` also
        // keeps this from red-flagging the `!isCommandFailure(result)` idiom
        // fileBrowser.ts uses, which is equally correct.
        const segments = src.split(/await execute(?:Command(?:WithCallerPrecheck)?|Write)\(/).slice(1);
        dispatchTotal += segments.length;

        segments.forEach((segment, index) => {
          if (!/isCommandFailure\(/.test(segment)) {
            ungated.push(`${name}.ts dispatch #${index + 1}`);
          }
        });
      }

      // A dispatch with no failure gate before the next one is a route that
      // can still report an agent timeout as success.
      expect(ungated, `agent commands with no isCommandFailure gate: ${ungated.join(', ')}`).toEqual([]);

      expect(routes, `source has ${dispatchTotal} agent commands; the table has ${routes.length} rows`)
        .toHaveLength(dispatchTotal);
    });

    it.each(routes)('$label answers 503 agent_timeout, never a success', async ({ path, init, mutating }) => {
      mockDeviceSelect();
      // `stdout` is absent on a timeout — exactly what used to parse to `{}`
      // and become an empty listing or a "terminated successfully" message.
      mockExecuteCommand.mockResolvedValue({ status: 'timeout', error: 'Command timed out' });

      const res = await app.request(`/system-tools/devices/${deviceId}${path}`, init);

      // 503, not 502/504: Cloudflare replaces an origin 502/504 body with its
      // own branded page, which would blank this message on hosted.
      // These two lines are what actually pin #4025: pre-fix the route
      // answered 200 with a success body, so `status` and `code` are the
      // assertions that go red. The shape checks below them document the
      // contract but can never be the ones that catch the bug — vitest stops
      // at the first failure, so they are never reached in a red run.
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.code).toBe(ERROR_CODES.AGENT_TIMEOUT);
      expect(body.error).toContain("didn't respond in time");
      expect(body.success).toBeUndefined();
      expect(body.data).toBeUndefined();
      expect(body.message).toBeUndefined();
      // Only a state-changing route can leave the device in an unknown state.
      expect(body.unverified).toBe(mutating ? true : undefined);
    });

    it.each(routes.filter((route) => route.mutating))(
      '$label warns the operation may have completed, and tags its audit row',
      async ({ path, init, audit }) => {
        mockDeviceSelect();
        mockExecuteCommand.mockResolvedValue({ status: 'timeout', error: 'Command timed out' });

        const res = await app.request(`/system-tools/devices/${deviceId}${path}`, init);
        const body = await res.json();

        // Re-running a kill/registry-delete/service-stop against a
        // half-completed state can compound the damage, so the copy must tell
        // the user to verify rather than "please try again".
        expect(body.error).toContain('may have completed');
        expect(body.error).not.toContain('Please try again');

        // The audit trail must agree with the response that the device's final
        // state was never confirmed. Asserted for all 11 mutating routes, not
        // just kill_process: the `[unverified]` marker on a timed-out registry
        // key delete or service stop is exactly the breadcrumb an admin needs
        // to answer "did this actually happen on the device?", and it could
        // previously be dropped from ten of them with a green suite.
        expect(createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            action: audit,
            result: 'failure',
            errorMessage: expect.stringContaining('[unverified]'),
          }),
        );
      },
    );

    // An agent that stopped with the command running says so itself, once it is
    // back or as it goes. How far it came, nobody knows: the same as no answer.
    const interrupted = (error: string) => ({ status: 'failed', exitCode: 1, error, provenance: 'agent_result' });

    it.each(routes.filter((route) => route.mutating).flatMap((route) => INTERRUPTED_TEXTS.map((error) => ({ ...route, error }))))(
      '$label: "$error" is an outcome that is not known',
      async ({ path, init, audit, error }) => {
        mockDeviceSelect();
        mockExecuteCommand.mockResolvedValue(interrupted(error));
        const res = await app.request(`/system-tools/devices/${deviceId}${path}`, init);
        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body).toMatchObject({ code: ERROR_CODES.AGENT_TIMEOUT, unverified: true });
        expect(body.error).toContain('may have completed');
        expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: audit, result: 'failure', errorMessage: `[unverified] ${error}` }));
      },
    );

    it.each(routes.filter((route) => !route.mutating).flatMap((route) => INTERRUPTED_TEXTS.map((error) => ({ ...route, error }))))(
      '$label: "$error" is a read that can be tried again',
      async ({ path, init, error }) => {
        mockDeviceSelect();
        mockExecuteCommand.mockResolvedValue(interrupted(error));
        const res = await app.request(`/system-tools/devices/${deviceId}${path}`, init);
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual({ code: ERROR_CODES.DEVICE_UNREACHABLE, error: expect.stringMatching(/not currently reachable.*try again/) });
      },
    );

    it('kill_process says in the details of its audit row too that the outcome is not known', async () => {
      const details = async (result: object) => {
        vi.mocked(createAuditLog).mockClear();
        mockDeviceSelect();
        mockExecuteCommand.mockResolvedValue(result);
        await app.request(`/system-tools/devices/${deviceId}/processes/3456/kill`, { method: 'POST' });
        return vi.mocked(createAuditLog).mock.calls[0]![0].details as Record<string, unknown>;
      };
      for (const error of INTERRUPTED_TEXTS) expect((await details(interrupted(error))).unverified).toBe(true);
      expect((await details({ status: 'failed', error: 'Access is denied.', provenance: 'agent_result' })).unverified).toBeUndefined();
      expect((await details({ status: 'completed', stdout: '{}' })).unverified).toBeUndefined();
    });

    it('kill_process no longer contradicts its own audit row', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'timeout', error: 'Command timed out' });

      const res = await app.request(
        `/system-tools/devices/${deviceId}/processes/3456/kill?force=true`,
        { method: 'POST' },
      );

      const body = await res.json();
      expect(res.status).toBe(503);
      expect(body.success).toBeUndefined();
      expect(body.message).toBeUndefined();

      // The audit row already said 'failure' before this fix; the response now
      // agrees, and the trail is tagged so an admin reviewing it can see the
      // device's final state was never confirmed.
      expect(createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'kill_process',
          result: 'failure',
          errorMessage: expect.stringContaining('[unverified]'),
        }),
      );
    });

    // The queue can report a timeout as a plain `failed` with timeout-shaped
    // prose. Testing `status === 'timeout'` literally in the routes would miss
    // it and present an unverifiable mutation as a verified failure that is
    // safe to retry — the same trap fixed in `buildBulkItemFailure`.
    it('treats a prose-only timeout on a mutating route as unverified', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'failed', error: 'command timed out after 30s' });

      const res = await app.request(`/system-tools/devices/${deviceId}/services/WinRM/stop`, {
        method: 'POST',
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.code).toBe(ERROR_CODES.AGENT_TIMEOUT);
      expect(body.unverified).toBe(true);
    });

    it('still surfaces a real agent failure as a 500 with the agent message', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'failed', error: 'access is denied' });

      const res = await app.request(`/system-tools/devices/${deviceId}/registry/keys?${registryQs}`);

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe('access is denied');
      expect(body.code).toBe(ERROR_CODES.AGENT_EXECUTION_FAILED);
      expect(body.unverified).toBeUndefined();
    });

    it('keeps the 404 the routes used to derive from a "not found" substring', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({ status: 'failed', error: 'service not found: WinRM' });

      const res = await app.request(`/system-tools/devices/${deviceId}/services/WinRM`);

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.code).toBe(ERROR_CODES.PATH_NOT_FOUND);
    });

    // Verbatim from commandQueue.ts:832,1013 — `Device is ${device.status},
    // cannot execute command`. Using the real producer string rather than a
    // paraphrase is the whole point: the paraphrase 'Device is offline' passed
    // while the five OTHER non-online states were being mislabelled.
    it('reports an offline device as 503 device_offline, not a timeout', async () => {
      mockDeviceSelect();
      mockExecuteCommand.mockResolvedValue({
        status: 'failed',
        error: 'Device is offline, cannot execute command',
      });

      const res = await app.request(`/system-tools/devices/${deviceId}/tasks`);

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.code).toBe(ERROR_CODES.DEVICE_OFFLINE);
      expect(body.error).toBe('The device is offline.');
      expect(body.unverified).toBeUndefined();
    });

    // `device_status` has seven values and the queue refuses all six non-online
    // ones with the same sentence. Reporting every one of them as "offline"
    // sends a technician to chase a network fault — `updating` is set on every
    // agent self-update (agentWs.ts:2156), and `quarantined` is a security
    // containment state that must not read as a connectivity problem.
    it.each(['maintenance', 'decommissioned', 'quarantined', 'updating', 'pending'])(
      'names the real device state for a %s device instead of calling it offline',
      async (deviceState) => {
        mockDeviceSelect();
        mockExecuteCommand.mockResolvedValue({
          status: 'failed',
          error: `Device is ${deviceState}, cannot execute command`,
        });

        const res = await app.request(`/system-tools/devices/${deviceId}/services/WinRM/restart`, {
          method: 'POST',
        });

        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body.code).toBe(ERROR_CODES.DEVICE_OFFLINE);
        expect(body.error).toBe(`The device is ${deviceState} and cannot run commands.`);
        expect(body.error).not.toContain('offline');
      },
    );
  });
});
