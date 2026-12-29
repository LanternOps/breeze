/**
 * Which requests agent admission accounts for: only agent-shaped requests on
 * an app host. A request without a well-formed agent bearer header, or one for
 * the tunnel host, is not agent traffic and never takes admission capacity.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { TunnelOriginConfig } from '../config/tunnelOrigin';
import { ADMISSION_DEFAULTS, type AdmissionConfig } from '../services/admission/admissionConfig';
import type { AdmissionSignals } from '../services/admission/admissionSignals';
import { AdmissionRuntime, type AdmissionDecision, type AdmissionGate } from '../services/admission/admissionRuntime';
import type { ClassifiedRequest } from '../services/admission/agentRouteClasses';
import { SetupSlots } from '../services/admission/wsUpgradeGate';
import { agentAdmission } from './agentAdmission';

const AGENT = 'a'.repeat(64);
const AGENT_BEARER = `Bearer brz_${'0123456789abcdef'.repeat(4)}`;
const TUNNEL: TunnelOriginConfig = {
  scheme: 'https',
  suffix: 'tunnel.example.test',
  port: '',
  frameAncestor: 'https://app.example.test',
};

const quiet: AdmissionSignals = {
  lagMs: 20, lagFresh: true, peakLagMs: 25, dbWaitMs: 2, oldestDbWaitMs: 0, msSinceLastDbTimeout: null, eluRatio: 0.3,
  pool: { available: true, inUse: 1, waiting: 0, effectivePermits: 30, oldestWaitMs: 0, grantWaitP95Ms: 2, dbTimeoutsTotal: 0 },
};

function runtime(over: Partial<AdmissionConfig> = {}): AdmissionRuntime {
  return new AdmissionRuntime({ ...ADMISSION_DEFAULTS, mode: 'enforce', ...over }, {
    sampler: { sample: () => quiet },
    now: () => 0,
    random: () => 0,
    log: () => {},
  });
}

function recordingGate(decide: (req: ClassifiedRequest) => AdmissionDecision = () => ({ action: 'admit' })) {
  const seen: ClassifiedRequest[] = [];
  const gate: AdmissionGate = { mode: 'enforce', decide: (req) => { seen.push(req); return decide(req); } };
  return { gate, seen };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('agent admission scope: bearer shape', () => {
  it('a bulk request with no well-formed agent bearer header takes no bulk slot', async () => {
    const rt = runtime({ bulkMaxInFlight: 1 });
    const hold = deferred();
    const app = new Hono();
    app.use('*', agentAdmission(() => rt));
    app.put('/api/v1/agents/:id/software', async (c) => {
      if (c.req.header('x-hold')) await hold.promise;
      return c.text('through', 200);
    });

    // A real agent upload holds the only bulk slot.
    const held = app.request(`/api/v1/agents/${AGENT}/software`, {
      method: 'PUT', headers: { authorization: AGENT_BEARER, 'x-hold': '1' },
    });
    await new Promise((r) => setImmediate(r));

    // Each of these is refused by agent auth before any credential lookup.
    for (const authorization of [undefined, '', 'Bearer abc', 'bearer brz_x', `Basic ${AGENT_BEARER.slice(7)}`, `Bearer  ${AGENT_BEARER.slice(7)}`]) {
      const headers: Record<string, string> = authorization ? { authorization } : {};
      const res = await app.request(`/api/v1/agents/${AGENT}/software`, { method: 'PUT', headers });
      expect(res.status, String(authorization)).toBe(200);
    }

    // Anything agent auth would look up is still accounted, whatever the token length:
    // the honest path, and a malformed brz_ token that still costs a lookup.
    for (const authorization of [AGENT_BEARER, 'Bearer brz_', 'Bearer brz_short', `${AGENT_BEARER} extra`]) {
      const refused = await app.request(`/api/v1/agents/${AGENT}/software`, { method: 'PUT', headers: { authorization } });
      expect(refused.status, authorization).toBe(503);
    }

    hold.resolve();
    expect((await held).status).toBe(200);
  });

  it('a WS upgrade with no well-formed agent bearer header never consults the gate', async () => {
    const { gate, seen } = recordingGate();
    const app = new Hono();
    app.use('*', agentAdmission(() => gate));
    app.get('/api/v1/agent-ws/:id/ws', (c) => c.json({ error: 'Unauthorized' }, 401));

    await app.request(`/api/v1/agent-ws/${AGENT}/ws`, { headers: { upgrade: 'websocket' } });
    await app.request(`/api/v1/agent-ws/${AGENT}/ws`, { headers: { upgrade: 'websocket', authorization: 'Bearer nope' } });
    expect(seen).toEqual([]);

    await app.request(`/api/v1/agent-ws/${AGENT}/ws`, { headers: { upgrade: 'websocket', authorization: AGENT_BEARER } });
    expect(seen.map((r) => r.cls)).toEqual(['ws_upgrade']);
  });
});

describe('agent admission scope: authentication failure', () => {
  it('a request that fails authentication after admission frees its bulk slot by the time it is answered', async () => {
    const rt = runtime({ bulkMaxInFlight: 1 });
    const app = new Hono();
    app.use('*', agentAdmission(() => rt));
    app.put('/api/v1/agents/:id/software', async (c) => {
      await new Promise((r) => setImmediate(r)); // the credential lookup
      if (c.req.header('authorization') !== AGENT_BEARER) throw new HTTPException(401, { message: 'Unauthorized' });
      return c.text('through', 200);
    });
    app.onError((err, c) => (err instanceof HTTPException ? err.getResponse() : c.text('error', 500)));

    const forged = `Bearer brz_${'f'.repeat(64)}`;
    expect((await app.request(`/api/v1/agents/${AGENT}/software`, { method: 'PUT', headers: { authorization: forged } })).status).toBe(401);
    expect((await app.request(`/api/v1/agents/${AGENT}/software`, { method: 'PUT', headers: { authorization: forged } })).status).toBe(401);
    // Neither refused request still holds the only slot.
    expect((await app.request(`/api/v1/agents/${AGENT}/software`, { method: 'PUT', headers: { authorization: AGENT_BEARER } })).status).toBe(200);
  });
});

describe('agent admission scope: tunnel host', () => {
  function app(gate: AdmissionGate) {
    const a = new Hono();
    a.use('*', agentAdmission(() => gate, () => TUNNEL));
    a.all('*', (c) => c.text('through', 200));
    return a;
  }

  it('a tunnel-host request on an agent-shaped path is not counted by admission', async () => {
    const { gate, seen } = recordingGate(() => ({ action: 'shed', reason: 'level', retryAfterSec: 120 }));
    const a = app(gate);
    const tunnelHeaders = { host: 'f47ac10b-58cc-4372-a567-0e02b2c3d479.tunnel.example.test', 'x-breeze-tunnel-site': '1', authorization: AGENT_BEARER };

    expect((await a.request(`/api/v1/agents/${AGENT}/software`, { method: 'PUT', headers: tunnelHeaders })).status).toBe(200);
    expect((await a.request(`/api/v1/agent-ws/${AGENT}/ws`, { headers: { ...tunnelHeaders, upgrade: 'websocket' } })).status).toBe(200);
    // A tunnel-domain host without the assertion is refused by the classifier, never by admission.
    expect((await a.request(`/api/v1/agents/${AGENT}/software`, {
      method: 'PUT', headers: { host: 'x.tunnel.example.test', authorization: AGENT_BEARER },
    })).status).toBe(200);
    expect(seen).toEqual([]);
  });

  it('an app-host agent request is still counted while the tunnel host is configured', async () => {
    const { gate, seen } = recordingGate(() => ({ action: 'shed', reason: 'level', retryAfterSec: 120 }));
    const res = await app(gate).request(`/api/v1/agents/${AGENT}/software`, {
      method: 'PUT', headers: { host: 'app.example.test', authorization: AGENT_BEARER },
    });
    expect(res.status).toBe(503);
    expect(seen).toHaveLength(1);
  });
});

describe('agent admission scope: upgrade that never opens', () => {
  afterEach(() => vi.useRealTimers());

  function upgradeApp(slots: SetupSlots) {
    const a = new Hono();
    a.use('*', agentAdmission(() => ({
      mode: 'enforce',
      decide: () => {
        const slot = slots.tryAcquire();
        return slot ? { action: 'admit', wsSlot: slot } : { action: 'shed', reason: 'ws_setups', retryAfterSec: 5 };
      },
    })));
    // @hono/node-ws answers an accepted upgrade with a plain 200 before any socket opens.
    a.get('/api/v1/agent-ws/:id/ws', () => new Response());
    return a;
  }

  it('releases the setup slot when the upgrade socket closes without opening', async () => {
    vi.useFakeTimers();
    const slots = new SetupSlots(1);
    const socket = Object.assign(new EventEmitter(), { destroyed: false });
    const res = await upgradeApp(slots).request(
      `/api/v1/agent-ws/${AGENT}/ws`,
      { headers: { upgrade: 'websocket', authorization: AGENT_BEARER } },
      { incoming: { upgrade: true, socket } },
    );
    expect(res.status).toBe(200);
    expect(slots.inFlight).toBe(1);

    socket.destroyed = true;
    socket.emit('close');
    expect(slots.inFlight).toBe(0);
  });

  it('releases the setup slot at once when the socket is already gone at the answer', async () => {
    const slots = new SetupSlots(1);
    const socket = Object.assign(new EventEmitter(), { destroyed: true });
    await upgradeApp(slots).request(
      `/api/v1/agent-ws/${AGENT}/ws`,
      { headers: { upgrade: 'websocket', authorization: AGENT_BEARER } },
      { incoming: { upgrade: true, socket } },
    );
    expect(slots.inFlight).toBe(0);
  });

  it('a later close after the slot was already returned frees nothing twice', async () => {
    const slots = new SetupSlots(2);
    const socket = Object.assign(new EventEmitter(), { destroyed: false });
    let handed: { release(): void } | undefined;
    const a = new Hono();
    a.use('*', agentAdmission(() => ({ mode: 'enforce', decide: () => ({ action: 'admit', wsSlot: slots.tryAcquire()! }) })));
    a.get('/api/v1/agent-ws/:id/ws', (c) => { handed = c.get('admissionWsSetupSlot'); return new Response(); });

    await a.request(`/api/v1/agent-ws/${AGENT}/ws`, { headers: { upgrade: 'websocket', authorization: AGENT_BEARER } }, { incoming: { upgrade: true, socket } });
    const other = slots.tryAcquire();
    expect(slots.inFlight).toBe(2);
    handed!.release(); // onOpen finished
    expect(slots.inFlight).toBe(1);
    expect(socket.listenerCount('close')).toBe(0);
    socket.emit('close');
    expect(slots.inFlight).toBe(1);
    other!.release();
  });

  it('a request served as plain HTTP returns its slot with the answer and adds no close listener', async () => {
    const slots = new SetupSlots(1);
    const socket = Object.assign(new EventEmitter(), { destroyed: false });
    const res = await upgradeApp(slots).request(
      `/api/v1/agent-ws/${AGENT}/ws`,
      { headers: { upgrade: 'websocket', authorization: AGENT_BEARER } },
      { incoming: { upgrade: false, socket } },
    );
    expect(res.status).toBe(200);
    expect(slots.inFlight).toBe(0);
    expect(socket.listenerCount('close')).toBe(0);
  });
});
