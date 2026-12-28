import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  devices: vi.fn(), row: vi.fn(), captured: vi.fn(), rowArg: vi.fn((): string | null => null),
  deviceArgs: { execute_command: ['deviceId'], manage_alerts: ['deviceId'] } as Record<string, string[]>,
}));
vi.mock('./sentry', () => ({ captureException: h.captured }));
vi.mock('./actionIntents/intentDeviceTarget', () => ({ resolveIntentDeviceTarget: h.devices, deviceArgsFor: async (tool: string) => h.deviceArgs[tool] ?? [] }));
vi.mock('./actionIntents/intentRowTarget', () => ({ resolveIntentRowTarget: h.row, intentRowArgument: h.rowArg }));
vi.mock('./actionIntents/aiDesignIntentTarget', () => ({ AI_DESIGN_INTENT_TOOLS: new Set(), resolveAiDesignIntentTarget: vi.fn() }));

import { aiSessionRecordOwner, resolveAiRecordOwner } from './aiRecordOwner';

const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b1';
const X = '00000000-0000-4000-8000-0000000000f9';
const P = '00000000-0000-4000-8000-0000000000c1';
const PARTNER = { orgId: null, partnerId: P };

const auth = (overrides: Record<string, unknown> = {}) => ({
  scope: 'partner', orgId: null, partnerId: P, accessibleOrgIds: [A, B], canAccessOrg: (id: string) => [A, B].includes(id), ...overrides,
}) as never;
const owner = (toolName: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}, as = auth()) =>
  resolveAiRecordOwner({ auth: as, toolName, input, ...extra });

beforeEach(() => {
  h.devices.mockReset().mockResolvedValue(null);
  h.row.mockReset().mockResolvedValue(null);
  h.rowArg.mockReset().mockReturnValue(null);
  h.captured.mockReset();
});

describe('aiSessionRecordOwner', () => {
  it('an organization login and a session bound to one org keep their org', () => {
    expect(aiSessionRecordOwner(auth({ scope: 'organization', orgId: A }))).toEqual({ orgId: A });
    expect(aiSessionRecordOwner(auth({ orgId: B, accessibleOrgIds: [B] }))).toEqual({ orgId: B });
  });

  it('a caller that reaches several orgs is the partner\'s, and so is one that merely sits in an org', () => {
    expect(aiSessionRecordOwner(auth())).toEqual(PARTNER);
    expect(aiSessionRecordOwner(auth({ orgId: A }))).toEqual(PARTNER);
    expect(aiSessionRecordOwner(auth({ accessibleOrgIds: null, scope: 'system', partnerId: null }))).toEqual({ orgId: null, partnerId: null });
  });
});

describe('resolveAiRecordOwner', () => {
  it('an organization login never reads a target', async () => {
    expect(await owner('get_invoice', { id: X }, {}, auth({ scope: 'organization', orgId: A }))).toEqual({ orgId: A });
    expect(h.devices).not.toHaveBeenCalled();
  });

  it('the org of a released approval wins: its row may be gone by now', async () => {
    expect(await owner('manage_invoices', { action: 'void' }, { provenOrgId: B })).toEqual({ orgId: B });
  });

  it('devices of one org in reach decide; several, foreign or unknown ones do not', async () => {
    h.devices.mockResolvedValue({ kind: 'one', orgId: B });
    expect(await owner('execute_command', { deviceId: X })).toEqual({ orgId: B });
    expect(await owner('execute_command', { deviceId: X, orgId: B.toUpperCase() })).toEqual({ orgId: B });
    for (const target of [{ kind: 'one', orgId: X }, { kind: 'many', orgIds: [A, B] }, { kind: 'unknown', orgIds: [B] }, { kind: 'unreadable' }]) {
      h.devices.mockResolvedValue(target);
      expect(await owner('execute_command', { orgId: B }), JSON.stringify(target)).toEqual(PARTNER);
    }
  });

  it('a device does not speak for another object, nor against the org the call names', async () => {
    h.devices.mockResolvedValue({ kind: 'one', orgId: A });
    expect(await owner('manage_alerts', { action: 'resolve', alertId: X, deviceId: X, resolutionNote: 'n' })).toEqual(PARTNER);
    expect(await owner('execute_command', { deviceId: X, orgId: B })).toEqual(PARTNER);
    h.rowArg.mockReturnValue('incidentId');
    h.row.mockResolvedValue({ orgId: B, partnerId: null });
    expect(await owner('execute_command', { deviceId: X, incidentId: X })).toEqual(PARTNER);
    h.devices.mockResolvedValue({ kind: 'one', orgId: B });
    expect(await owner('execute_command', { deviceId: X, incidentId: X })).toEqual({ orgId: B });
  });

  it('a row decides when it is in reach, and only the row it looked up', async () => {
    h.rowArg.mockReturnValue('invoiceId');
    h.row.mockResolvedValue({ orgId: B, partnerId: null });
    expect(await owner('manage_invoices', { action: 'void', invoiceId: X, orgId: A })).toEqual({ orgId: B });
    expect(await owner('manage_invoices', { action: 'void', invoiceId: X, paymentId: X })).toEqual(PARTNER);
    expect(await owner('manage_invoices', { action: 'void', invoiceId: [X] })).toEqual({ orgId: B });
    expect(await owner('manage_invoices', { action: 'void', invoiceId: [X, A] })).toEqual(PARTNER);
    h.row.mockResolvedValue({ orgId: X, partnerId: null });
    expect(await owner('manage_invoices', { action: 'void', invoiceId: X })).toEqual(PARTNER);
    h.row.mockResolvedValue({ orgId: null, partnerId: P });
    expect(await owner('manage_invoices', { action: 'void', invoiceId: X })).toEqual(PARTNER);
  });

  it('an org argument decides alone, never beside another id at any depth, and only in reach', async () => {
    expect(await owner('query_devices', { orgId: B, limit: 5, filter: { osType: 'windows' }, tags: ['x'] })).toEqual({ orgId: B });
    expect(await owner('get_network_changes', { org_id: B })).toEqual({ orgId: B });
    expect(await owner('query_devices', { orgId: X })).toEqual(PARTNER);
    for (const input of [
      { id: X }, { quoteId: 'Q-7' }, { ticket_id: X }, { invoiceIds: ['Q-7'] }, { handle: 'h' }, { subject: { kind: 'quote', id: 'Q-7' } },
      { filter: { groupId: 'g' } }, { targetGroups: [X] }, { params: { deep: [{ ref: X }] } }, { orgId: B, org_id: A },
    ]) {
      expect(await owner('some_read', { orgId: B, ...input }), JSON.stringify(input)).toEqual(PARTNER);
    }
    expect(await owner('some_read', { orgId: B, quoteId: undefined, filter: { groupId: null } })).toEqual({ orgId: B });
  });

  it('leftover ids are settled without a read', async () => {
    await owner('get_quote', { quoteId: X });
    expect(h.devices).not.toHaveBeenCalled();
    expect(h.row).not.toHaveBeenCalled();
  });

  it('an org argument that is not the target still contradicts a device elsewhere', async () => {
    h.deviceArgs.manage_tickets = ['deviceId'];
    h.devices.mockResolvedValue({ kind: 'one', orgId: B });
    const create = { action: 'create', deviceId: X, subject: 's' };
    expect(await owner('manage_tickets', { ...create, orgId: A })).toEqual(PARTNER);
    expect(await owner('manage_tickets', { ...create, orgId: B })).toEqual({ orgId: B });
    expect(await owner('manage_tickets', create)).toEqual({ orgId: B });
  });

  it('a device org the caller already looked up is not read again, and follows the same rules', async () => {
    expect(await owner('execute_command', { deviceId: X }, { deviceOrgId: B })).toEqual({ orgId: B });
    expect(await owner('execute_command', { deviceId: X, orgId: A }, { deviceOrgId: B })).toEqual(PARTNER);
    expect(await owner('execute_command', { deviceId: X, scriptId: X }, { deviceOrgId: B })).toEqual(PARTNER);
    expect(h.devices).not.toHaveBeenCalled();
  });

  it('an org argument that is not the target does not decide', async () => {
    expect(await owner('send_endpoint_message', { orgId: B })).toEqual(PARTNER);
  });

  it('an external tool\'s arguments are its vendor\'s and name no organization; the one it ran in decides', async () => {
    for (const input of [{ org_id: B }, { orgId: B }, { query: 'x' }]) {
      expect(await owner('hudu__get_asset', input), JSON.stringify(input)).toEqual(PARTNER);
      expect(await owner('hudu__get_asset', input, { provenOrgId: A }), JSON.stringify(input)).toEqual({ orgId: A });
    }
    expect(await owner('hudu__get_asset', { org_id: B }, {}, auth({ scope: 'organization', orgId: A }))).toEqual({ orgId: A });
  });

  it('a flow takes its organization from orgId; an org_id beside it is an input of the flow', async () => {
    expect(await owner('flow__onboard', { orgId: B })).toEqual({ orgId: B });
    expect(await owner('flow__onboard', { org_id: B })).toEqual(PARTNER);
    expect(await owner('flow__onboard', { orgId: B, org_id: A })).toEqual(PARTNER);
  });

  it('an id alone is not proof', async () => {
    expect(await owner('get_quote', { id: X })).toEqual(PARTNER);
    expect(await owner('manage_tickets', { action: 'update_fields', ticketId: X, subject: 'x' })).toEqual(PARTNER);
  });

  it('a failed read keeps the record with the partner and is reported', async () => {
    h.devices.mockRejectedValue(new Error('connection reset'));
    expect(await owner('execute_command', { orgId: B })).toEqual(PARTNER);
    expect(h.captured).toHaveBeenCalledOnce();
  });
});
