import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { reserveUploadBudget } from '../../services/assistRequests/uploadBudget';

const MiB = 1024 * 1024;
const owners = ['A', 'B', 'C', 'D'];

function reserve(deviceId: string, owner: string, bytes = 1) {
  return reserveUploadBudget(deviceId, owner, randomUUID(), bytes);
}

describe('rolling Assist upload allowances', () => {
  it('admits twenty simultaneous files from one person across requests', async () => {
    const device = randomUUID();
    const results = await Promise.all(Array.from({ length: 21 }, () => reserve(device, 'A')));
    expect(results.filter(Boolean)).toHaveLength(20);
    expect(await reserve(device, 'B')).toBeTypeOf('function');
  });

  it('admits sixty simultaneous files across four people on a device', async () => {
    const device = randomUUID();
    const results = await Promise.all(Array.from({ length: 61 }, (_, i) => reserve(device, owners[i % 4]!)));
    expect(results.filter(Boolean)).toHaveLength(60);
    expect(await reserve(randomUUID(), 'A')).toBeTypeOf('function');
  });

  it('admits 150 MiB across four people, including uploads exactly at the allowance', async () => {
    const device = randomUUID();
    for (let i = 0; i < 15; i++) expect(await reserve(device, owners[i % 4]!, 10 * MiB)).toBeTypeOf('function');
    for (const person of owners) expect(await reserve(device, person)).toBeNull();
  });

  it('returns one file to both allowances when a reservation is refunded twice', async () => {
    const device = randomUUID();
    const refund = await reserve(device, 'A');
    expect(refund).toBeTypeOf('function');
    for (let i = 0; i < 19; i++) expect(await reserve(device, 'A')).toBeTypeOf('function');
    for (let i = 0; i < 40; i++) expect(await reserve(device, owners[1 + i % 3]!)).toBeTypeOf('function');
    expect(await reserve(device, 'D')).toBeNull();
    await Promise.all([refund!(), refund!()]);
    expect(await reserve(device, 'A')).toBeTypeOf('function');
    expect(await reserve(device, 'D')).toBeNull();
  });
});
