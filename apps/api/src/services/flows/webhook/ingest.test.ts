import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';

/**
 * Tool Catalog W05 (#5220) Task A6 — the webhook ingress, end to end over
 * in-memory stand-ins: the delivery log (accepted rows unique per signature
 * digest and per delivery id, as the partial unique indexes are) and
 * createFlowRun (permanent per-dedupe-key runs; `onCreated` runs inside the
 * "transaction" and a throw rolls the run back). Real verification and
 * secret decryption. The real-DB run of the same path is
 * flowWebhooksRls.integration.test.ts.
 */

const h = vi.hoisted(() => {
  process.env.APP_ENCRYPTION_KEY = 'w5-webhook-ingest-test-key-material-0123456789';
  process.env.APP_ENCRYPTION_KEY_ID = 'w5ingest';
  return {
    flags: { flows: true },
    selects: [] as unknown[][],
    order: [] as string[],
    deliveries: [] as Array<Record<string, any>>,
    runs: new Map<string, string>(),
    createInputs: [] as Array<Record<string, any>>,
    nextCreate: null as null | ((i: Record<string, any>) => Promise<unknown>),
    rate: { allowed: true, deny: null as null | RegExp },
    rateKeys: [] as string[],
  };
});

vi.mock('../../../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/env')>()),
  flowsEnabled: () => h.flags.flows,
  flowWebhookRatePerMinute: () => 120,
}));
vi.mock('../../../db', () => {
  const chain = (): unknown => new Proxy(() => {}, {
    get(_t, prop) {
      if (prop === 'then') {
        h.order.push('db:select');
        const value = h.selects.shift() ?? [];
        return (res: (v: unknown) => void) => Promise.resolve(value).then(res);
      }
      return () => chain();
    },
  });
  return {
    db: { select: () => chain() },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
    getCurrentDbAccessContext: () => undefined,
  };
});
vi.mock('../../redis', () => ({ getRedis: () => null }));
vi.mock('../../rate-limit', () => ({
  rateLimiter: vi.fn(async (_redis: unknown, key: string) => {
    h.order.push(key.startsWith('flow-webhook-pre:') ? 'rate:pre' : 'rate:auth');
    h.rateKeys.push(key);
    const allowed = h.rate.allowed && !(h.rate.deny && h.rate.deny.test(key));
    return { allowed, remaining: 0, resetAt: new Date(Date.now() + 30_000) };
  }),
}));
vi.mock('../../tenantStatus', () => ({
  getActivePartner: vi.fn(async (id: string) => ({ id })),
  getActiveOrgTenant: vi.fn(async (orgId: string) => ({ orgId, partnerId: PARTNER })),
}));
vi.mock('./orgResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./orgResolver')>()),
  resolveWebhookOrg: vi.fn(),
}));
vi.mock('../../sentry', () => ({ captureException: vi.fn() }));
vi.mock('../triggerScope', () => ({
  buildTriggerScope: vi.fn(async (i: { kind: string; orgId: string; webhook?: { body: unknown } }) => ({
    kind: i.kind, orgId: i.orgId, firedAt: '2027-03-01T10:00:00.000Z', ...(i.webhook ? { body: i.webhook.body, webhook: { deliveryId: null, receivedAt: 'r' } } : {}),
  })),
}));
vi.mock('../runService', () => ({
  createFlowRun: vi.fn(async (i: Record<string, any>) => {
    h.createInputs.push(i);
    if (h.nextCreate) return h.nextCreate(i);
    const existing = h.runs.get(i.dedupeKey);
    if (existing) return { created: false, reason: 'duplicate', runId: existing, preApprovalsHonored: false };
    const runId = `run-${h.runs.size + 1}`;
    const snapshot = h.deliveries.length;
    try {
      await i.onCreated(runId);
    } catch (err) {
      h.deliveries.length = snapshot; // rolled back with the run
      throw err;
    }
    h.runs.set(i.dedupeKey, runId);
    return { created: true, runId, preApprovalsHonored: false };
  }),
}));
vi.mock('./deliveries', () => {
  const unique = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
  const accepted = () => h.deliveries.filter((d) => d.status === 'accepted');
  return {
    findAcceptedDelivery: vi.fn(async (k: { flowId: string; signatureDigest: string | null; deliveryId: string | null }) => {
      h.order.push('dedupe');
      const hit = accepted().find((d) => d.flowId === k.flowId
        && ((k.signatureDigest && d.signatureDigest === k.signatureDigest) || (k.deliveryId && d.deliveryId === k.deliveryId)));
      return hit ? { id: hit.id, runId: hit.runId } : null;
    }),
    bumpAcceptedDelivery: vi.fn(async (id: string) => {
      const d = h.deliveries.find((x) => x.id === id);
      if (d) d.attempts += 1;
    }),
    insertAcceptedDelivery: vi.fn(async (row: Record<string, any>) => {
      if (accepted().some((d) => d.flowId === row.flowId
        && ((row.signatureDigest && d.signatureDigest === row.signatureDigest) || (row.deliveryId && d.deliveryId === row.deliveryId)))) {
        throw unique;
      }
      const id = `d-${h.deliveries.length + 1}`;
      h.deliveries.push({ ...row, id, status: 'accepted', attempts: 1 });
      return id;
    }),
    recordNonAcceptedDelivery: vi.fn(async (row: Record<string, any>) => {
      const id = `d-${h.deliveries.length + 1}`;
      h.deliveries.push({ ...row, id, attempts: 1 });
      return id;
    }),
    markWebhookAuthFailure: vi.fn(async () => {}),
  };
});

import { getActiveOrgTenant, getActivePartner } from '../../tenantStatus';
import { resolveWebhookOrg } from './orgResolver';
import { markWebhookAuthFailure } from './deliveries';
import { encryptFlowWebhookSecret } from './secret';
import { captureException } from '../../sentry';
import { recordNonAcceptedDelivery } from './deliveries';
import { ingestFlowWebhook } from './ingest';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '22222222-2222-4222-8222-222222222222';
const FLOW = '33333333-3333-4333-8333-333333333333';
const SECRET = 'bwh_' + 's'.repeat(43);
const ROTATED = new Date('2027-03-01T09:00:00.000Z');

const doc = (trigger: Record<string, unknown> = { type: 'webhook', auth: 'hmac' }) => ({
  version: 1, name: 'Inbound', trigger, inputs: [{ name: 'ticket', type: 'string', required: false }],
  steps: [{ id: 's', tool: 'wait', input: { minutes: 1 }, approval: 'default', onFailure: 'stop', timeoutSec: 300 }],
});
function flowRow(over: Record<string, unknown> = {}) {
  return {
    id: FLOW, orgId: ORG, partnerId: null, status: 'enabled', enabledPublicationSeq: 2,
    webhookSecretEncrypted: encryptFlowWebhookSecret(FLOW, SECRET), webhookSecretRotatedAt: ROTATED, ...over,
  };
}
/** The ingress's two reads: the flow, then its live publication. */
function queueFlow(flow: unknown = flowRow(), definition: unknown = doc()) {
  h.selects.push(flow ? [flow] : [], definition ? [{ definition }] : []);
}

const BODY = '{"customer":{"id":"C-77"},"note":"hello"}';
function signed(body = BODY, extra: Record<string, string> = {}, ts = String(Math.floor(Date.now() / 1000))) {
  const sig = `sha256=${createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex')}`;
  return new Headers({ 'content-type': 'application/json', 'x-breeze-timestamp': ts, 'x-breeze-signature': sig, ...extra });
}
const CLIENT_IP = '198.51.100.7';
const ingest = (headers: Headers, rawBody = BODY, flowId = FLOW, clientIp = CLIENT_IP) =>
  ingestFlowWebhook({ flowId, rawBody, headers, receivedAt: new Date(), clientIp });

beforeEach(() => {
  h.flags.flows = true;
  h.selects.length = 0;
  h.order.length = 0;
  h.deliveries.length = 0;
  h.runs.clear();
  h.createInputs.length = 0;
  h.nextCreate = null;
  h.rate.allowed = true;
  h.rate.deny = null;
  h.rateKeys.length = 0;
  vi.mocked(markWebhookAuthFailure).mockClear();
  vi.mocked(captureException).mockClear();
  vi.mocked(getActivePartner).mockClear().mockImplementation(async (id: string) => ({ id }));
  vi.mocked(getActiveOrgTenant).mockClear().mockImplementation(async (orgId: string) => ({ orgId, partnerId: PARTNER }));
  vi.mocked(resolveWebhookOrg).mockReset().mockImplementation(async (flow) => (flow.orgId ? { ok: true, orgId: flow.orgId, value: null } : { ok: true, orgId: ORG, value: 'C-77' }));
});

describe('ingestFlowWebhook — gates', () => {
  it('flag off is 404', async () => {
    h.flags.flows = false;
    expect(await ingest(signed())).toMatchObject({ http: 404 });
    expect(h.order).toEqual([]);
  });

  it('a body over 262144 bytes is 413 even if the route-level limit was skipped', async () => {
    const big = JSON.stringify({ blob: 'x'.repeat(262_144) });
    expect(await ingest(signed(big), big)).toEqual({ http: 413, body: { error: 'payload_too_large' } });
    expect(h.order).toEqual([]);
  });

  it('a non-uuid flow id is 401', async () => {
    expect(await ingest(signed(), BODY, 'nope')).toMatchObject({ http: 401 });
    expect(h.order).toEqual([]);
  });

  it('rate limit is checked before the flow read', async () => {
    h.rate.allowed = false;
    const r = await ingest(signed());
    expect(r).toMatchObject({ http: 429, body: { status: 'refused', code: 'rate_limited' } });
    expect((r as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(0);
    expect(h.order).toEqual(['rate:pre']);
    // The pre-authentication bucket is per flow AND source, so one source cannot starve the sender.
    expect(h.rateKeys).toEqual([`flow-webhook-pre:${FLOW}:${CLIENT_IP}`]);
  });

  it('failed authentication never spends the authenticated per-flow budget (commit security review)', async () => {
    queueFlow();
    const headers = signed();
    headers.set('x-breeze-signature', 'sha256=' + '0'.repeat(64));
    expect(await ingest(headers)).toMatchObject({ http: 401 });
    expect(h.rateKeys.some((k) => k === `flow-webhook:${FLOW}`)).toBe(false);
    // An authenticated delivery is charged to the per-flow budget, after verification.
    queueFlow();
    expect(await ingest(signed())).toMatchObject({ http: 202 });
    expect(h.rateKeys).toContain(`flow-webhook:${FLOW}`);
    expect(h.order.indexOf('rate:auth')).toBeGreaterThan(h.order.indexOf('db:select'));
  });

  it('an authenticated sender over its per-flow budget is 429 with no row and no run', async () => {
    h.rate.deny = /^flow-webhook:/;
    queueFlow();
    expect(await ingest(signed())).toMatchObject({ http: 429, body: { status: 'refused', code: 'rate_limited' } });
    expect(h.createInputs).toHaveLength(0);
    expect(h.deliveries).toHaveLength(0);
  });

  it('unknown flow, disabled flow and draft-only webhook trigger all 401', async () => {
    queueFlow(null, null);
    const unknown = await ingest(signed());
    queueFlow(flowRow({ status: 'disabled', enabledPublicationSeq: null }), null);
    const disabled = await ingest(signed());
    // The draft says webhook, but the LIVE publication is a manual flow.
    queueFlow(flowRow(), doc({ type: 'manual' }));
    const draftOnly = await ingest(signed());
    for (const r of [unknown, disabled, draftOnly]) expect(r).toEqual({ http: 401, body: { error: 'Unauthorized' } });
    expect(markWebhookAuthFailure).not.toHaveBeenCalled();
    expect(h.deliveries).toHaveLength(0);
  });

  it('a secret that does not decrypt is 401 to the sender and reported (review: silent failure)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Ciphertext bound to ANOTHER flow's row: the AAD check throws.
    queueFlow(flowRow({ webhookSecretEncrypted: encryptFlowWebhookSecret('33333333-3333-4333-8333-444444444444', SECRET) }));
    expect(await ingest(signed())).toEqual({ http: 401, body: { error: 'Unauthorized' } });
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureException).mock.calls[0]![2]).toMatchObject({ flow_id: FLOW, flow_site: 'flows.webhook.decrypt' });
    expect(JSON.stringify(err.mock.calls)).not.toContain(SECRET);
    err.mockRestore();
  });

  it('an enabled flow whose live publication is missing or unreadable is 401 and reported', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    queueFlow(flowRow(), { version: 99 });
    expect(await ingest(signed())).toEqual({ http: 401, body: { error: 'Unauthorized' } });
    queueFlow(flowRow(), null);
    expect(await ingest(signed())).toEqual({ http: 401, body: { error: 'Unauthorized' } });
    expect(captureException).toHaveBeenCalledTimes(2);
    // A live publication that is simply not a webhook flow is not an error.
    queueFlow(flowRow(), doc({ type: 'manual' }));
    await ingest(signed());
    expect(captureException).toHaveBeenCalledTimes(2);
    err.mockRestore();
  });

  it('a flow without a secret is 401', async () => {
    queueFlow(flowRow({ webhookSecretEncrypted: null, webhookSecretRotatedAt: null }));
    expect(await ingest(signed())).toEqual({ http: 401, body: { error: 'Unauthorized' } });
  });

  it('bad signature 401 and marks the failure', async () => {
    queueFlow();
    const headers = signed();
    headers.set('x-breeze-signature', 'sha256=' + '0'.repeat(64));
    expect(await ingest(headers)).toEqual({ http: 401, body: { error: 'Unauthorized' } });
    expect(markWebhookAuthFailure).toHaveBeenCalledWith(FLOW, 'bad_signature');
    expect(h.deliveries).toHaveLength(0); // unauthenticated failures are never rows
  });

  it('suspended partner is 401 after a valid signature', async () => {
    queueFlow(flowRow({ orgId: null, partnerId: PARTNER }), doc({ type: 'webhook', auth: 'hmac', orgResolver: { path: 'body.customer.id', system: 'halo' } }));
    vi.mocked(getActivePartner).mockResolvedValueOnce(null);
    expect(await ingest(signed())).toEqual({ http: 401, body: { error: 'Unauthorized' } });
    expect(h.deliveries).toHaveLength(0);
    queueFlow();
    vi.mocked(getActiveOrgTenant).mockResolvedValueOnce(null);
    expect(await ingest(signed())).toEqual({ http: 401, body: { error: 'Unauthorized' } });
  });

  it('non-json body is 415 (after authentication)', async () => {
    queueFlow();
    const headers = signed();
    headers.set('content-type', 'text/plain');
    expect(await ingest(headers)).toMatchObject({ http: 415 });
    queueFlow();
    const unsigned = new Headers({ 'content-type': 'text/plain' });
    expect(await ingest(unsigned)).toMatchObject({ http: 401 });
  });

  it('json array body is invalid_body', async () => {
    queueFlow();
    const body = '[1,2]';
    const r = await ingest(signed(body), body);
    expect(r).toMatchObject({ http: 422, body: { status: 'invalid_body' } });
    expect(h.deliveries).toEqual([expect.objectContaining({ status: 'invalid_body', flowId: FLOW, orgId: ORG })]);
    queueFlow();
    const broken = '{"a":';
    expect(await ingest(signed(broken), broken)).toMatchObject({ http: 422, body: { status: 'invalid_body' } });
  });
});

describe('ingestFlowWebhook — runs and replay protection', () => {
  it('org flow run lands in its org, via webhook with the declared inputs null', async () => {
    queueFlow();
    const r = await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_1' }));
    expect(r).toMatchObject({ http: 202, body: { status: 'accepted', runId: 'run-1' } });
    const call = h.createInputs[0]!;
    expect(call).toMatchObject({
      triggerKind: 'webhook', flowId: FLOW, orgId: ORG, inputs: { ticket: null }, dedupeKey: 'webhook:evt_1',
      expectedPublicationSeq: 2, expectedSecretRotatedAt: ROTATED,
    });
    expect(call.scope.body).toEqual({ customer: { id: 'C-77' }, note: 'hello' });
    expect(h.deliveries).toEqual([expect.objectContaining({ status: 'accepted', runId: 'run-1', orgId: ORG, deliveryId: 'evt_1', authMode: 'hmac' })]);
    // Never a body on the delivery row: only its hash and size.
    expect(h.deliveries[0]).toMatchObject({ bodySha256: createHash('sha256').update(BODY).digest('hex'), bodyBytes: Buffer.byteLength(BODY) });
    expect(JSON.stringify(h.deliveries[0])).not.toContain('hello');
  });

  it('partner-wide flow runs in the resolved org', async () => {
    const resolver = { path: 'body.customer.id', system: 'halo' };
    queueFlow(flowRow({ orgId: null, partnerId: PARTNER }), doc({ type: 'webhook', auth: 'hmac', orgResolver: resolver }));
    const r = await ingest(signed());
    expect(r).toMatchObject({ http: 202 });
    expect(resolveWebhookOrg).toHaveBeenCalledWith({ orgId: null, partnerId: PARTNER }, resolver, { customer: { id: 'C-77' }, note: 'hello' });
    expect(h.createInputs[0]).toMatchObject({ orgId: ORG });
    expect(h.deliveries[0]).toMatchObject({ partnerId: PARTNER, orgId: ORG, resolverValue: 'C-77' });
  });

  it('an unresolved org is 422 org_unresolved with an org-less row and no run', async () => {
    queueFlow(flowRow({ orgId: null, partnerId: PARTNER }), doc({ type: 'webhook', auth: 'hmac', orgResolver: { path: 'body.customer.id', system: 'halo' } }));
    vi.mocked(resolveWebhookOrg).mockResolvedValueOnce({ ok: false, value: 'C-77' });
    const r = await ingest(signed());
    expect(r).toMatchObject({ http: 422, body: { status: 'org_unresolved' } });
    expect(h.createInputs).toHaveLength(0);
    expect(h.deliveries).toEqual([expect.objectContaining({ status: 'org_unresolved', orgId: null, partnerId: PARTNER, resolverValue: 'C-77' })]);
  });

  it('fifty replays create one run', async () => {
    const headers = signed();
    const results = [];
    for (let i = 0; i < 50; i++) {
      queueFlow();
      results.push(await ingest(headers));
    }
    expect(results[0]).toMatchObject({ http: 202, body: { runId: 'run-1' } });
    for (const r of results.slice(1)) expect(r).toEqual({ http: 200, body: { status: 'duplicate', runId: 'run-1' } });
    expect(h.runs.size).toBe(1);
    expect(h.deliveries.filter((d) => d.status === 'accepted')).toHaveLength(1);
    expect(h.deliveries[0]!.attempts).toBe(50);
  });

  it('replay with a new delivery id collides on the signature', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    queueFlow();
    expect(await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_1' }, ts))).toMatchObject({ http: 202 });
    queueFlow();
    // Same signed bytes, forged delivery id: the signature digest still collides.
    expect(await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_forged' }, ts))).toEqual({ http: 200, body: { status: 'duplicate', runId: 'run-1' } });
    expect(h.runs.size).toBe(1);
  });

  it('re-signed retry with the same delivery id is duplicate', async () => {
    queueFlow();
    expect(await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_9' }, String(Math.floor(Date.now() / 1000) - 5)))).toMatchObject({ http: 202 });
    queueFlow();
    expect(await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_9' }))).toEqual({ http: 200, body: { status: 'duplicate', runId: 'run-1' } });
    expect(h.runs.size).toBe(1);
  });

  it('a race lost at the accepted-row insert answers duplicate and keeps no second run', async () => {
    queueFlow();
    h.nextCreate = async (i) => {
      // Another delivery with the same signature committed between our pre-check and our insert.
      h.deliveries.push({ id: 'd-winner', flowId: FLOW, status: 'accepted', signatureDigest: null, deliveryId: 'evt_7', runId: 'run-w', attempts: 1 });
      h.selects.push([]); // (unused)
      await i.onCreated('run-loser');
      return { created: true, runId: 'run-loser', preApprovalsHonored: false };
    };
    const r = await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_7' }));
    expect(r).toEqual({ http: 200, body: { status: 'duplicate', runId: 'run-w' } });
  });

  it('accepted row and run commit together (fail the run insert ⇒ no row)', async () => {
    queueFlow();
    h.nextCreate = async () => { throw new Error('insert failed'); };
    await expect(ingest(signed())).rejects.toThrow('insert failed');
    expect(h.deliveries).toHaveLength(0);
  });

  it('webhook run never honours pre-approvals', async () => {
    queueFlow();
    await ingest(signed());
    // createFlowRun derives honoured=false for kind webhook; the ingress never passes the flag.
    expect(h.createInputs[0]).not.toHaveProperty('preApprovalsHonored');
    expect(h.createInputs[0]).not.toHaveProperty('triggeredVia');
  });

  it('refused delivery retried after the cap clears is accepted once', async () => {
    queueFlow();
    h.nextCreate = async () => ({ created: false, reason: 'flow_monthly_cap_reached' });
    const refused = await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_c' }));
    expect(refused).toMatchObject({ http: 429, body: { status: 'refused', code: 'flow_monthly_cap_reached' } });
    expect((refused as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(0);
    expect(h.deliveries).toEqual([expect.objectContaining({ status: 'refused', refusalCode: 'flow_monthly_cap_reached', orgId: ORG })]);
    h.nextCreate = null;
    queueFlow();
    expect(await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_c' }))).toMatchObject({ http: 202 });
    queueFlow();
    expect(await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_c' }))).toMatchObject({ http: 200, body: { status: 'duplicate' } });
    expect(h.runs.size).toBe(1);
  });

  it('a refused delivery whose log write fails still answers 429 (review: misleading status)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    queueFlow();
    h.nextCreate = async () => ({ created: false, reason: 'owner_monthly_cap_reached' });
    vi.mocked(recordNonAcceptedDelivery).mockRejectedValueOnce(new Error('insert failed'));
    const r = await ingest(signed());
    expect(r).toMatchObject({ http: 429, body: { status: 'refused', code: 'owner_monthly_cap_reached' } });
    expect(captureException).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('secret rotated or flow re-published between verify and insert refuses the delivery', async () => {
    queueFlow();
    h.nextCreate = async () => ({ created: false, reason: 'not_enabled' });
    expect(await ingest(signed())).toMatchObject({ http: 409, body: { status: 'refused', code: 'flow_changed' } });
    expect(h.deliveries).toHaveLength(0);
  });

  it('redacted envelope over the bound is 413 payload_too_large', async () => {
    // Under the 256 KB request bound, but redaction GROWS it ("x" ⇒ "[REDACTED]"
    // for every credential-named key), so the stored envelope is over it + 4 KB.
    const pairs: Record<string, string> = {};
    for (let k = 0; k < 15_000; k++) pairs[`token${k}`] = 'x';
    const big = JSON.stringify(pairs);
    expect(Buffer.byteLength(big)).toBeLessThanOrEqual(262_144);
    queueFlow();
    const r = await ingest(signed(big), big);
    expect(r).toMatchObject({ http: 413, body: { error: 'payload_too_large' } });
    expect(h.createInputs).toHaveLength(0);
    expect(h.deliveries).toEqual([expect.objectContaining({ status: 'refused', refusalCode: 'payload_too_large' })]);
  });

  it('token mode dedupes by delivery id only', async () => {
    queueFlow(flowRow(), doc({ type: 'webhook', auth: 'token' }));
    const headers = new Headers({ 'content-type': 'application/json', 'x-breeze-webhook-token': SECRET, 'x-breeze-delivery-id': 't-1' });
    expect(await ingest(headers)).toMatchObject({ http: 202 });
    expect(h.createInputs[0]).toMatchObject({ dedupeKey: 'webhook:t-1' });
    expect(h.deliveries[0]).toMatchObject({ authMode: 'token', signatureDigest: null });
    queueFlow(flowRow(), doc({ type: 'webhook', auth: 'token' }));
    expect(await ingest(headers)).toMatchObject({ http: 200, body: { status: 'duplicate' } });
  });

  it('two token deliveries without an id are two runs (commit security review)', async () => {
    const headers = () => new Headers({ 'content-type': 'application/json', 'x-breeze-webhook-token': SECRET });
    queueFlow(flowRow(), doc({ type: 'webhook', auth: 'token' }));
    expect(await ingest(headers())).toMatchObject({ http: 202 });
    queueFlow(flowRow(), doc({ type: 'webhook', auth: 'token' }));
    expect(await ingest(headers())).toMatchObject({ http: 202 });
    expect(h.runs.size).toBe(2);
    const keys = h.createInputs.map((c) => c.dedupeKey as string);
    expect(new Set(keys).size).toBe(2);
    for (const k of keys) expect(k).toMatch(/^webhook:nokey:[0-9a-f-]{36}$/);
  });

  it('an hmac delivery without an id dedupes on its signature digest', async () => {
    queueFlow();
    await ingest(signed());
    expect(h.createInputs[0]!.dedupeKey).toMatch(/^webhook:sig:[0-9a-f]{64}$/);
  });
});

/**
 * #5221 B6 (Decision 6) — the delivery's occurrence, as the legacy engine keys
 * it: createFlowRun claims both aliases in its transaction when the flow was
 * converted from a Job (a plain flow ignores it).
 */
describe('ingestFlowWebhook — occurrence claims for a converted flow (#5221 B6)', () => {
  it('an hmac delivery carries both aliases and the signed instant', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    queueFlow();
    await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_1' }, ts));
    const { occurrence, dedupeKey } = h.createInputs[0]!;
    expect(dedupeKey).toBe('webhook:evt_1');
    expect(occurrence).toEqual({ keys: [expect.stringMatching(/^webhook:sig:[0-9a-f]{64}$/), 'webhook:dlv:evt_1'], at: new Date(Number(ts) * 1000) });
    expect(occurrence.keys[0]).toBe(`webhook:sig:${h.deliveries[0]!.signatureDigest}`);
  });

  it('an hmac delivery without an id carries the signature alias only', async () => {
    queueFlow();
    await ingest(signed());
    expect(h.createInputs[0]!.occurrence.keys).toEqual([expect.stringMatching(/^webhook:sig:[0-9a-f]{64}$/)]);
  });

  it('a token delivery with an id carries its delivery alias, at its receipt', async () => {
    queueFlow(flowRow(), doc({ type: 'webhook', auth: 'token' }));
    const receivedAt = new Date('2027-03-01T10:00:00.000Z');
    await ingestFlowWebhook({
      flowId: FLOW, rawBody: BODY, receivedAt, clientIp: CLIENT_IP,
      headers: new Headers({ 'content-type': 'application/json', 'x-breeze-webhook-token': SECRET, 'x-breeze-delivery-id': 't-1' }),
    });
    expect(h.createInputs[0]!.occurrence).toEqual({ keys: ['webhook:dlv:t-1'], at: receivedAt });
  });

  it('a token delivery without an id carries no occurrence (unkeyable: every POST is its own run)', async () => {
    queueFlow(flowRow(), doc({ type: 'webhook', auth: 'token' }));
    await ingest(new Headers({ 'content-type': 'application/json', 'x-breeze-webhook-token': SECRET }));
    expect(h.createInputs[0]).not.toHaveProperty('occurrence');
  });

  it('an occurrence the legacy engine already admitted is a 200 duplicate naming the legacy run, with no accepted row', async () => {
    queueFlow();
    h.nextCreate = async () => ({ created: false, reason: 'occurrence_claimed', claimedBy: { engine: 'legacy', legacyRunId: 'legacy-run-1', flowRunId: null } });
    expect(await ingest(signed(BODY, { 'x-breeze-delivery-id': 'evt_1' }))).toEqual({ http: 200, body: { status: 'duplicate', legacyRunId: 'legacy-run-1' } });
    expect(h.deliveries).toEqual([]);
  });

  it('an occurrence another flow run claimed is a 200 duplicate of that run', async () => {
    queueFlow();
    h.nextCreate = async () => ({ created: false, reason: 'occurrence_claimed', claimedBy: { engine: 'flow', legacyRunId: null, flowRunId: 'flow-run-0' } });
    expect(await ingest(signed())).toEqual({ http: 200, body: { status: 'duplicate', runId: 'flow-run-0' } });
  });

  it('a claim that names no run is an error, never a silent accept', async () => {
    queueFlow();
    h.nextCreate = async () => ({ created: false, reason: 'occurrence_claimed', claimedBy: { engine: 'flow', legacyRunId: null, flowRunId: null } });
    await expect(ingest(signed())).rejects.toThrow(/names no run/);
  });
});

describe('ingestFlowWebhook — document v2 (#13824)', () => {
  const T = '11111111-1111-4111-8111-000000000001';
  const D1 = 'DDDDDDDD-0000-4000-8000-000000000001';
  const D2 = 'dddddddd-0000-4000-8000-000000000002';
  const { trigger: _v1, ...REST } = doc();
  const v2 = (webhook: Record<string, unknown> = {}) => ({
    ...REST, version: 2, quietPeriodMinutes: 60,
    triggers: [
      { id: '11111111-1111-4111-8111-000000000002', kind: 'schedule', cron: '0 6 * * *', timezone: 'UTC' },
      { id: T, kind: 'webhook', auth: 'hmac', ...webhook },
    ],
  });
  const scopeFor = async (body: unknown, webhook: Record<string, unknown> = { devicePath: 'body.devices' }) => {
    h.createInputs.length = 0;
    const raw = JSON.stringify(body);
    queueFlow(flowRow(), v2(webhook));
    expect(await ingest(signed(raw), raw)).toMatchObject({ http: 202 });
    return h.createInputs[0]!.scope;
  };

  it('a flow with a webhook among its triggers accepts a delivery and names the trigger', async () => {
    const scope = await scopeFor({ note: 'x' }, {});
    expect(scope.id).toBe(T);
    expect(scope.webhook).not.toHaveProperty('onlyDeviceIds');
  });

  it('a v2 flow without a webhook trigger answers as an unknown flow', async () => {
    queueFlow(flowRow(), { ...v2(), triggers: [v2().triggers[0]] });
    expect(await ingest(signed())).toMatchObject({ http: 401 });
  });

  it('the v1 scope names no trigger and no device list', async () => {
    queueFlow();
    expect(await ingest(signed())).toMatchObject({ http: 202 });
    expect(h.createInputs[0]!.scope).not.toHaveProperty('id');
    expect(h.createInputs[0]!.scope.webhook).not.toHaveProperty('onlyDeviceIds');
  });

  it.each([
    ['one id', D1, [D1.toLowerCase()]],
    ['a list', [D1, D2, D2], [D1.toLowerCase(), D2]],
    ['a list with values that are not ids', [D2, 'nope', 7, null], [D2]],
    ['an empty list', [], []],
    ['a value that is not an id', 'all', []],
    ['null', null, []],
    ['an object', { id: D1 }, []],
  ])('devicePath reads %s', async (_name, devices, expected) => {
    expect((await scopeFor({ devices })).webhook.onlyDeviceIds).toEqual(expected);
  });

  it('a delivery with nothing at devicePath is not narrowed', async () => {
    expect((await scopeFor({ note: 'x' })).webhook).not.toHaveProperty('onlyDeviceIds');
  });

  it('devicePath reads own properties only', async () => {
    expect((await scopeFor({ note: 'x' }, { devicePath: 'body.constructor' })).webhook).not.toHaveProperty('onlyDeviceIds');
  });
});
