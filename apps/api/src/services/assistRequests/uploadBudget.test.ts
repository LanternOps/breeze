import { afterEach, expect, it, vi } from 'vitest';
import { getRedis } from '../redis';
import { reserveUploadBudget } from './uploadBudget';

vi.mock('../redis', () => ({ getRedis: vi.fn() }));

afterEach(() => { vi.restoreAllMocks(); });

it('requires an available shared store to reserve upload capacity', async () => {
  vi.mocked(getRedis).mockReturnValue(null);
  await expect(reserveUploadBudget('device', 'owner', 'id', 32)).rejects.toThrow('Upload allowance storage is unavailable');
});

it('preserves an unavailable store error as the cause', async () => {
  const cause = new Error('Connection interrupted');
  vi.mocked(getRedis).mockImplementationOnce(() => { throw cause; });
  await expect(reserveUploadBudget('device', 'owner', 'id', 32)).rejects.toMatchObject({ cause });
});
