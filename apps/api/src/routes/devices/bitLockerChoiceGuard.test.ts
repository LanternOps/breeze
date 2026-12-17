import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { refuseBitLockerChoiceMisuse } from './bitLockerChoiceGuard';

const appFor = (mode: 'restart-route' | 'refuse-all') => {
  const app = new Hono();
  app.post('/x', refuseBitLockerChoiceMisuse(mode), (c) => c.json({ reached: true }));
  return app;
};
const post = (app: Hono, body: string) =>
  app.request('/x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });

describe('refuseBitLockerChoiceMisuse restart-route', () => {
  const app = appFor('restart-route');
  it.each([
    [{ type: 'reboot', bitLockerChoice: 'none' }],
    [{ type: 'reboot' }],
    [{ type: 'reboot', payload: { delay: 5 } }],
    [{ type: 'reboot', payload: 'x' }],
  ])('lets %j through', async (body) => {
    const res = await post(app, JSON.stringify(body));
    expect(res.status).toBe(200);
  });
  it.each([
    [{ type: 'reboot', bitlockerChoice: 'none' }],
    [{ type: 'reboot', bitLocker: 'none' }],
    [{ type: 'reboot', BitLockerChoice: 'none' }],
    [{ type: 'reboot', BITLOCKERCHOICE: 'none' }],
    [{ type: 'reboot', bit_locker_choice: 'none' }],
    [{ type: 'reboot', 'bit-locker': 'none' }],
    [{ type: 'reboot', 'Bit Locker Choice': 'none' }],
    [{ type: 'reboot', payload: { bit_locker_choice: 'none' } }],
    [{ type: 'reboot', payload: { bitLockerChoice: 'none' } }],
    [{ type: 'reboot', payload: { bitlockerchoice: 'none' } }],
  ])('refuses %j with 400', async (body) => {
    const res = await post(app, JSON.stringify(body));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('bitLockerChoice');
  });
  it('tolerates an unparseable or non-object body', async () => {
    expect((await post(app, '{nope')).status).toBe(200);
    expect((await post(app, '[1]')).status).toBe(200);
    expect((await post(app, 'null')).status).toBe(200);
  });
});

describe('refuseBitLockerChoiceMisuse refuse-all', () => {
  const app = appFor('refuse-all');
  it.each([
    [{ action: 'restart' }],
    [{ action: 'restart', payload: { delay: 1 } }],
  ])('lets %j through', async (body) => {
    expect((await post(app, JSON.stringify(body))).status).toBe(200);
  });
  it.each([
    [{ bitLockerChoice: 'none' }],
    [{ bitlocker: 'x' }],
    [{ bit_locker_choice: 'none' }],
    [{ payload: { 'bit-locker': 'none' } }],
    [{ payload: { BitLockerChoice: 'none' } }],
    [{ payload: { bitLocker: 'none' } }],
  ])('refuses %j and points at the console route', async (body) => {
    const res = await post(app, JSON.stringify(body));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('POST /devices/:id/commands');
  });
  it('tolerates an unparseable body', async () => {
    expect((await post(app, '{nope')).status).toBe(200);
  });
});
