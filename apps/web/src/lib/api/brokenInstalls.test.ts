import { expect, it, vi } from 'vitest';
import { isSessionEnded } from '../httpError';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));
import { listBrokenInstalls } from './brokenInstalls';

it.each([[401, true], [403, false], [500, false]])('a refused read (%i) keeps its status, so an ended session is told apart', async (status, ended) => {
  fetchWithAuth.mockResolvedValue(new Response('{}', { status }));
  const err = await listBrokenInstalls('d1').catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  expect(isSessionEnded(err)).toBe(ended);
});
