import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS } from '@breeze/shared';

const h = vi.hoisted(() => ({
  steps: [] as string[],
  reads: [] as Array<Record<string, unknown>>,
  request: vi.fn(),
  readFactValues: vi.fn(),
}));
vi.mock('../../db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ for: async (strength: string) => { h.steps.push(`lock ${strength}`); return []; } }) }) }) },
}));
vi.mock('../../jobs/deviceGroupJobs', () => ({ requestDeviceGroupReevaluationAfterCommit: h.request }));
vi.mock('./changes', async (original) => ({ ...await original<typeof import('./changes')>(), readFactValues: h.readFactValues }));

import { securityStatusProjection } from '../deviceListQuery/projections/securityStatus';
import { SECURITY_FACT_NAMES, withSecurityFactChanges } from './securityChanges';

const DEVICE = '00000000-0000-4000-8000-000000000001';
const ORG = '00000000-0000-4000-8000-000000000002';
const KEYS = DEVICE_FACTS.security.fields.map((field) => field.key);

/** Facts of a device that reported, all with one value but `changes`. */
const facts = (changes: Record<string, unknown> = {}) =>
  ({ ...Object.fromEntries(KEYS.map((key) => [key, 'x'])), 'securityStatus.reported': true, 'securityStatus.recoveryKeyEscrowed': false, ...changes });

const write = async () => { h.steps.push('write'); return 'stored'; };

beforeEach(() => {
  vi.clearAllMocks();
  h.steps.length = 0;
  h.reads = [];
  h.readFactValues.mockImplementation(async () => { h.steps.push('read'); return h.reads.shift(); });
});

describe('withSecurityFactChanges', () => {
  it('the announced names are the shared security keys', async () => {
    h.reads = [{ ...Object.fromEntries(KEYS.map((key) => [key, null])), 'securityStatus.reported': false, 'securityStatus.recoveryKeyEscrowed': true }, facts()];
    await withSecurityFactChanges(DEVICE, ORG, write);

    expect(h.readFactValues).toHaveBeenCalledWith(securityStatusProjection, SECURITY_FACT_NAMES, DEVICE);
    expect(SECURITY_FACT_NAMES.map((name) => `securityStatus.${name}`)).toEqual(KEYS);
    expect(h.request).toHaveBeenCalledExactlyOnceWith({
      deviceId: DEVICE, orgId: ORG, eventType: 'device.updated', changedFields: KEYS, reason: 'security_status_change',
    });
  });

  it('locks the row, reads, writes and reads again, in that order', async () => {
    h.reads = [facts(), facts()];
    await withSecurityFactChanges(DEVICE, ORG, write);
    expect(h.steps).toEqual(['lock no key update', 'read', 'write', 'read']);
  });

  it('names only the changed fact and returns what the write returned', async () => {
    h.reads = [facts(), facts({ 'securityStatus.firewallEnabled': false })];
    await expect(withSecurityFactChanges(DEVICE, ORG, write)).resolves.toBe('stored');
    expect(h.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ changedFields: ['securityStatus.firewallEnabled'] }));
  });

  it('requests nothing when no fact changed, nor for a device that cannot be read', async () => {
    h.reads = [facts(), facts(), {}, {}];
    await expect(withSecurityFactChanges(DEVICE, ORG, write)).resolves.toBe('stored');
    await expect(withSecurityFactChanges(DEVICE, ORG, write)).resolves.toBe('stored');
    expect(h.request).not.toHaveBeenCalled();
  });

  it('a failed write is thrown on and announces nothing', async () => {
    h.reads = [facts()];
    await expect(withSecurityFactChanges(DEVICE, ORG, async () => { throw new Error('no'); })).rejects.toThrow('no');
    expect(h.request).not.toHaveBeenCalled();
  });
});
