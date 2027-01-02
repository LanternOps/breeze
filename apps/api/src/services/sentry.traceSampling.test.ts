/**
 * Runs the real @sentry/node SDK against a real HTTP server, because the
 * heartbeat rule depends on the span name the SDK gives the sampler. The
 * transport is replaced in memory, so nothing is sent.
 */
import { createAdaptorServer } from '@hono/node-server';
import * as Sentry from '@sentry/node';
import { Hono } from 'hono';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { CORE_AGENT_MOUNT_SEGMENTS } from '../middleware/agentCorePath';
import { captureException, initSentry } from './sentry';

const AGENTS_PATH = `/${CORE_AGENT_MOUNT_SEGMENTS.join('/')}`;
const transactions: string[] = [];
let errors = 0;
let baseUrl = '';

const app = new Hono();
app.post(`${AGENTS_PATH}/:id/heartbeat`, (c) => {
  if (c.req.query('fail')) captureException(new Error('heartbeat failed'), c);
  return c.json({});
});
app.put(`${AGENTS_PATH}/:id/inventory`, (c) => c.json({}));
const server = createAdaptorServer({ fetch: app.fetch });

beforeAll(async () => {
  vi.stubEnv('SENTRY_DSN', 'https://key@sentry.example.invalid/1');
  vi.stubEnv('SENTRY_TRACES_SAMPLE_RATE', '1');
  initSentry();
  vi.spyOn(Sentry.getClient()!.getTransport()!, 'send').mockImplementation(async (envelope) => {
    for (const [header, payload] of envelope[1]) {
      if (header.type === 'transaction') transactions.push((payload as Sentry.Event).transaction!);
      if (header.type === 'event') errors += 1;
    }
    return {};
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${AGENTS_PATH}`;
});

beforeEach(() => {
  transactions.length = 0;
  errors = 0;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await Sentry.close(500);
  vi.unstubAllEnvs();
});

/** Sends the requests, then one traced request that marks the end of the batch. */
async function transactionsFor(...requests: [method: string, path: string, headers?: Record<string, string>][]) {
  for (const [method, path, headers] of [...requests, ['PUT', '/last/inventory'] as const]) {
    await (await fetch(`${baseUrl}${path}`, { method, headers })).text();
  }
  await vi.waitFor(async () => {
    await Sentry.flush(1000);
    expect(transactions).toContain(`PUT ${AGENTS_PATH}/last/inventory`);
  });
  return transactions.filter((name) => !name.includes('/last/'));
}

it('sends no transaction for a heartbeat, but still reports its errors', async () => {
  expect(await transactionsFor(['POST', '/dev-1/heartbeat'], ['POST', '/dev-1/heartbeat?fail=1'])).toEqual([]);
  expect(errors).toBe(1);
});

it('sends a transaction for another agent route', async () => {
  expect(await transactionsFor(['PUT', '/dev-1/inventory'])).toEqual([`PUT ${AGENTS_PATH}/dev-1/inventory`]);
});

it('inherits the sampling decision of a remote parent', async () => {
  const trace = `${'a'.repeat(32)}-${'b'.repeat(16)}`;
  expect(
    await transactionsFor(
      ['PUT', '/sampled/inventory', { 'sentry-trace': `${trace}-1` }],
      ['PUT', '/unsampled/inventory', { 'sentry-trace': `${trace}-0` }],
    ),
  ).toEqual([`PUT ${AGENTS_PATH}/sampled/inventory`]);
});
