import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { ERROR_CODES } from '@breeze/shared';

// #3257 W04: PATCH /devices/:id validates a `customFields` payload against
// its definition too, sharing services/customFields/validateValueMap.ts with
// PATCH /devices/:id/custom-fields (customFieldValues.ts). Isolated from
// core.permissions.test.ts's larger gate suite so this wave's tests don't
// collide with unrelated work on that file.

// PATCH /devices/:id requests a dynamic-group re-evaluation after commit (#8832);
// the db mock has no runAfterDbContextCommit, so stub the producer.
vi.mock('../../jobs/deviceGroupJobs', () => ({ requestDeviceGroupReevaluationAfterCommit: vi.fn() }));

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    execute: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
}));

vi.mock('../../db/schema', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/schema')>();
  return { ...actual };
});

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: 'org-123',
      partnerId: null,
      accessibleOrgIds: ['org-123'],
      canAccessOrg: (orgId: string) => orgId === 'org-123',
      orgCondition: () => undefined,
      token: { mfa: false },
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    c.set('permissions', {
      permissions: [{ resource, action }],
      partnerId: null,
      orgId: 'org-123',
      roleId: 'role-123',
      scope: 'organization',
    });
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../../jobs/peripheralJobs', () => ({
  schedulePeripheralPolicyDevice: vi.fn().mockResolvedValue('job-id'),
}));

vi.mock('../../services/sentry', () => ({
  captureException: vi.fn(),
}));

vi.mock('../../services/remoteAccessPolicy', () => ({
  resolveRemoteAccessForDevice: vi.fn().mockResolvedValue({ policyId: null, settings: {} }),
}));

vi.mock('../../services/remoteAccessLauncher', () => ({
  resolveRemoteAccessLaunch: vi.fn().mockReturnValue({ launchUrl: null, skipReason: 'no_provider_configured' }),
}));

vi.mock('../agentWs', () => ({
  sendCommandToAgent: vi.fn(),
  isAgentConnected: vi.fn().mockReturnValue(false),
}));

vi.mock('../../services/commandQueue', () => ({
  CommandTypes: { SELF_UNINSTALL: 'self_uninstall' },
  queueCommandForExecution: vi.fn(),
}));

vi.mock('../agents/enrollment', () => ({
  getGlobalEnrollmentSecret: vi.fn().mockReturnValue(null),
}));

// The PATCH handler now runs every `customFields` map through
// validateCustomFieldMap, which calls loadVisibleCustomFieldDefinitions under
// a SYSTEM db context. Mocked at the module boundary (see
// customFieldValues.test.ts for the same pattern).
//
// #3257 W05: the actual value write is `persistDeviceCustomFieldValues`
// (upsert into `device_custom_field_values`), called BEFORE the `devices`
// UPDATE below and no longer folded into that UPDATE's `updates` set — mocked
// the same way.
vi.mock('../../services/customFields/queries', () => ({
  loadVisibleCustomFieldDefinitions: vi.fn(),
  persistDeviceCustomFieldValues: vi.fn(),
}));

import { coreRoutes } from './core';
import { db } from '../../db';
import { loadVisibleCustomFieldDefinitions, persistDeviceCustomFieldValues } from '../../services/customFields/queries';
import type { VisibleCustomFieldDefinition } from '../../services/customFields/queries';

const ORG_ID = 'org-123';
const DEVICE_ID = '11111111-1111-4111-8111-111111111111';

const ACCESSIBLE_DEVICE: Record<string, unknown> = {
  id: DEVICE_ID,
  orgId: ORG_ID,
  siteId: 'site-1',
  hostname: 'host-1',
  status: 'online' as const,
  customFields: null,
  managementPosture: null,
};

function rigDeviceLookup(device: unknown) {
  const limit = vi.fn().mockResolvedValue(device ? [device] : []);
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  vi.mocked(db.select).mockReturnValue({ from } as never);
}

function rigPlainUpdate(updatedRow: unknown) {
  const returning = vi.fn().mockResolvedValue([updatedRow]);
  const where = vi.fn().mockReturnValue({ returning });
  const set = vi.fn().mockReturnValue({ where });
  vi.mocked(db.update).mockReturnValue({ set } as never);
  return { set };
}

function mockVisibleDefinitions(defs: Array<Partial<VisibleCustomFieldDefinition> & { fieldKey: string }>) {
  const full: VisibleCustomFieldDefinition[] = defs.map((d) => ({
    id: d.id ?? `def-${d.fieldKey}`,
    fieldKey: d.fieldKey,
    name: d.name ?? d.fieldKey,
    type: d.type ?? 'text',
    options: d.options ?? null,
    deviceTypes: d.deviceTypes ?? null,
    required: d.required ?? false,
    scriptWrite: d.scriptWrite ?? false,
    orgId: d.orgId ?? ORG_ID,
    partnerId: d.partnerId ?? null,
  }));
  vi.mocked(loadVisibleCustomFieldDefinitions).mockResolvedValue(full);
}

describe('PATCH /devices/:id — custom field value validation (#3257 W04)', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/devices', coreRoutes);
    // Return value is never read by the handler (the devices UPDATE's own
    // RETURNING carries the trigger-rebuilt projection instead), but must
    // resolve rather than throw.
    vi.mocked(persistDeviceCustomFieldValues).mockResolvedValue([]);
  });

  it('rejects an invalid custom field on PATCH /devices/:id and writes nothing', async () => {
    mockVisibleDefinitions([{ fieldKey: 'purchase_date', type: 'date' }]);
    rigDeviceLookup(ACCESSIBLE_DEVICE);
    const updateSpy = rigPlainUpdate(ACCESSIBLE_DEVICE);

    const res = await app.request(`/devices/${DEVICE_ID}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ customFields: { purchase_date: 'never' } }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe(ERROR_CODES.INVALID_CUSTOM_FIELD_VALUE);
    expect(body.fields).toEqual([{ fieldKey: 'purchase_date', reason: 'invalid_date' }]);
    expect(updateSpy.set).not.toHaveBeenCalled();
    expect(vi.mocked(persistDeviceCustomFieldValues)).not.toHaveBeenCalled();
  });

  it('a stored value that breaks a newer rule may be sent back, a changed one may not', async () => {
    mockVisibleDefinitions([{ fieldKey: 'asset_tag', type: 'text', options: { minLength: 4 } }]);
    const device = { ...ACCESSIBLE_DEVICE, customFields: { asset_tag: 'OLD' } };
    const send = (asset_tag: string) => {
      rigDeviceLookup(device);
      rigPlainUpdate(device);
      return app.request(`/devices/${DEVICE_ID}`, {
        method: 'PATCH',
        headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify({ customFields: { asset_tag } }),
      });
    };
    expect((await send('OLD')).status).toBe(200);
    expect((await send('NEW')).status).toBe(400);
  });

  it('rejects the WHOLE PATCH — including a valid displayName — when customFields fails', async () => {
    // The 400 must fire before `updates` is even built, so a valid sibling
    // field in the same PATCH must not sneak through either.
    mockVisibleDefinitions([{ fieldKey: 'purchase_date', type: 'date' }]);
    rigDeviceLookup(ACCESSIBLE_DEVICE);
    const updateSpy = rigPlainUpdate(ACCESSIBLE_DEVICE);

    const res = await app.request(`/devices/${DEVICE_ID}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'renamed', customFields: { purchase_date: 'never' } }),
    });

    expect(res.status).toBe(400);
    expect(updateSpy.set).not.toHaveBeenCalled();
    expect(vi.mocked(persistDeviceCustomFieldValues)).not.toHaveBeenCalled();
  });

  it('is all-or-nothing on a MIXED valid+invalid customFields map', async () => {
    mockVisibleDefinitions([
      { fieldKey: 'rack_units', type: 'number' },
      { fieldKey: 'notes', type: 'text' },
    ]);
    rigDeviceLookup(ACCESSIBLE_DEVICE);
    const updateSpy = rigPlainUpdate(ACCESSIBLE_DEVICE);

    const res = await app.request(`/devices/${DEVICE_ID}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ customFields: { rack_units: 'abc', notes: 'a perfectly valid note' } }),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual([{ fieldKey: 'rack_units', reason: 'invalid_type' }]);
    expect(updateSpy.set).not.toHaveBeenCalled();
    expect(vi.mocked(persistDeviceCustomFieldValues)).not.toHaveBeenCalled();
  });

  it('rejects a value for a definition scoped to a device type the device is not', async () => {
    mockVisibleDefinitions([{ fieldKey: 'rustdesk_id', type: 'text', deviceTypes: ['windows'] }]);
    rigDeviceLookup({ ...ACCESSIBLE_DEVICE, osType: 'macos' });
    const updateSpy = rigPlainUpdate(ACCESSIBLE_DEVICE);

    const res = await app.request(`/devices/${DEVICE_ID}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ customFields: { rustdesk_id: 'abc123' } }),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual([{ fieldKey: 'rustdesk_id', reason: 'not_applicable_to_device' }]);
    expect(updateSpy.set).not.toHaveBeenCalled();
    expect(vi.mocked(persistDeviceCustomFieldValues)).not.toHaveBeenCalled();
  });

  it('rejects an unknown custom field key on PATCH /devices/:id', async () => {
    mockVisibleDefinitions([]);
    rigDeviceLookup(ACCESSIBLE_DEVICE);
    rigPlainUpdate(ACCESSIBLE_DEVICE);

    const res = await app.request(`/devices/${DEVICE_ID}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ customFields: { nope: 'x' } }),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).fields).toEqual([{ fieldKey: 'nope', reason: 'unknown_field' }]);
    expect(vi.mocked(persistDeviceCustomFieldValues)).not.toHaveBeenCalled();
  });

  it('accepts a valid custom field value, writes it via persistDeviceCustomFieldValues (not the devices UPDATE set), and does not put customFields in that set', async () => {
    // #3257 W05: `devices.custom_fields` is a trigger-maintained projection —
    // the PATCH handler must NOT put `customFields` in its own `updates`
    // object anymore. The coerced value is asserted on the
    // `persistDeviceCustomFieldValues` call instead of on the devices UPDATE's
    // `set()` argument (see queries.test.ts / customFieldValues.test.ts for
    // the same shift).
    mockVisibleDefinitions([{ fieldKey: 'rack_units', type: 'number' }]);
    rigDeviceLookup(ACCESSIBLE_DEVICE);
    let written: Record<string, unknown> | undefined;
    vi.mocked(db.update).mockReturnValue({
      set: (v: Record<string, unknown>) => {
        written = v;
        return { where: () => ({ returning: async () => [{ ...ACCESSIBLE_DEVICE, ...v }] }) };
      },
    } as never);

    const res = await app.request(`/devices/${DEVICE_ID}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ customFields: { rack_units: '4' } }),
    });

    expect(res.status).toBe(200);
    expect(written).not.toHaveProperty('customFields');
    expect(vi.mocked(persistDeviceCustomFieldValues)).toHaveBeenCalledWith(
      DEVICE_ID,
      ORG_ID,
      [{ definitionId: 'def-rack_units', fieldKey: 'rack_units', type: 'number', value: 4 }],
      'manual',
    );
  });

  it('does not touch definitions, validation, or the value writer when the PATCH has no customFields key', async () => {
    rigDeviceLookup(ACCESSIBLE_DEVICE);
    rigPlainUpdate({ ...ACCESSIBLE_DEVICE, displayName: 'renamed' });

    const res = await app.request(`/devices/${DEVICE_ID}`, {
      method: 'PATCH',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'renamed' }),
    });

    expect(res.status).toBe(200);
    expect(loadVisibleCustomFieldDefinitions).not.toHaveBeenCalled();
    expect(vi.mocked(persistDeviceCustomFieldValues)).not.toHaveBeenCalled();
  });
});
