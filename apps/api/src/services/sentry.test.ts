import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Context } from 'hono';

// Mock the Sentry SDK so we can observe how initSentry/captureException/flushSentry
// drive it without making real network calls.
const initMock = vi.fn();
const captureMock = vi.fn();
const flushMock = vi.fn().mockResolvedValue(true);
const setTagMock = vi.fn();
const setUserMock = vi.fn();
const moduleSetTagMock = vi.fn();
const captureMessageMock = vi.fn();
const setLevelMock = vi.fn();
const setExtrasMock = vi.fn();
const setContextMock = vi.fn();
const setFingerprintMock = vi.fn();
const withScopeMock = vi.fn((cb: (scope: unknown) => void) =>
  cb({
    setTag: setTagMock,
    setContext: setContextMock,
    setLevel: setLevelMock,
    setExtras: setExtrasMock,
    setFingerprint: setFingerprintMock,
  }),
);

vi.mock('@sentry/node', () => ({
  init: (...args: unknown[]) => initMock(...args),
  captureException: (...args: unknown[]) => captureMock(...args),
  captureMessage: (...args: unknown[]) => captureMessageMock(...args),
  flush: (...args: unknown[]) => flushMock(...args),
  withScope: (cb: (scope: unknown) => void) => withScopeMock(cb),
  setUser: (...args: unknown[]) => setUserMock(...args),
  setTag: (...args: unknown[]) => moduleSetTagMock(...args),
}));

const ORIGINAL_ENV = { ...process.env };

describe('sentry service', () => {
  beforeEach(() => {
    vi.resetModules();
    initMock.mockClear();
    captureMock.mockClear();
    flushMock.mockClear();
    setTagMock.mockClear();
    withScopeMock.mockClear();
    captureMessageMock.mockClear();
    setLevelMock.mockClear();
    setExtrasMock.mockClear();
    setContextMock.mockClear();
    setFingerprintMock.mockClear();
    process.env = { ...ORIGINAL_ENV };
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('tags the release with the running API version, not a stale SENTRY_RELEASE env', async () => {
    // The droplets carry a stale SENTRY_RELEASE (e.g. 0.64.1) that nobody updates
    // on deploy. The release Sentry sees must instead follow the deployed version
    // (APP_VERSION -> API_VERSION -> BREEZE_VERSION) so issues are tagged correctly.
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    process.env.SENTRY_RELEASE = '0.64.1';
    process.env.APP_VERSION = '9.9.9-test';

    const { initSentry } = await import('./sentry');
    initSentry();

    expect(initMock).toHaveBeenCalledTimes(1);
    const initArg = initMock.mock.calls[0]![0] as { release?: string; dsn?: string };
    expect(initArg.release).toBe('9.9.9-test');
    expect(initArg.release).not.toBe('0.64.1');
  });

  it('captureMessage drops arbitrary extras and non-allowlisted tags', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureMessage } = await import('./sentry');
    initSentry();

    captureMessage('held a pooled connection', {
      eventCode: 'db_context_held_too_long',
      level: 'warning',
      tags: { dbContextLabel: 'agentWs.heartbeat' },
    });

    expect(captureMessageMock).toHaveBeenCalledWith('held a pooled connection');
    expect(setTagMock).not.toHaveBeenCalledWith('dbContextLabel', expect.anything());
    expect(setLevelMock).toHaveBeenCalledWith('warning');
    expect(setExtrasMock).not.toHaveBeenCalled();
  });

  it('captureMessage groups under a fixed fingerprint when one is given, and sets none otherwise', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureMessage } = await import('./sentry');
    initSentry();

    captureMessage('portal directory run held', { eventCode: 'portal_directory_held', fingerprint: ['portal_directory_held'] });
    expect(setFingerprintMock).toHaveBeenCalledWith(['portal_directory_held']);
    setFingerprintMock.mockClear();

    captureMessage('held a pooled connection', { eventCode: 'db_context_held_too_long' });
    expect(setFingerprintMock).not.toHaveBeenCalled();
  });

  it('captureMessage retains only bounded allowlisted tags', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureMessage } = await import('./sentry');
    initSentry();

    captureMessage('database warning', {
      eventCode: 'db_contextless_write',
      level: 'warning',
      tags: {
      pg_code: '42501',
      org_id: '00000000-0000-4000-8000-000000000001',
      // #3517: without these the body-limit 413 event arrives contentless —
      // scrubEvent strips message/logentry/extra, so the rule label IS the event.
      body_limit_rule: 'image-upload',
      body_limit_max_size: '5308416',
      path: '/quotes/raw-capability',
      route_template: '/quotes/:token',
      partner_id: 'x'.repeat(129),
      },
    });

    expect(setTagMock).toHaveBeenCalledWith('pg_code', '42501');
    expect(setTagMock).toHaveBeenCalledWith(
      'org_id',
      '00000000-0000-4000-8000-000000000001',
    );
    expect(setTagMock).toHaveBeenCalledWith('body_limit_rule', 'image-upload');
    expect(setTagMock).toHaveBeenCalledWith('body_limit_max_size', '5308416');
    expect(setTagMock).not.toHaveBeenCalledWith('path', expect.anything());
    expect(setTagMock).not.toHaveBeenCalledWith('route_template', expect.anything());
    expect(setTagMock).not.toHaveBeenCalledWith('partner_id', expect.anything());
  });

  // BREEZE-X: the CAS 0-row warning is only self-diagnosing if these two reach
  // Sentry. They are gated TWICE — setCallerTags here, pickAllowedTags in the
  // beforeSend scrubber (see the scrubEvent suite below) — and passing one gate
  // while being dropped by the other is a silent failure.
  it('captureMessage keeps the BREEZE-X cas_label and prior_status tags', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureMessage } = await import('./sentry');
    initSentry();

    captureMessage('Expected-rows write affected 0 rows', {
      eventCode: 'db_write_expecting_rows_zero',
      level: 'warning',
      tags: {
        cas_label: 'device_commands.ws_result_terminal_cas',
        prior_status: 'failed:server-timeout',
      },
    });

    expect(setTagMock).toHaveBeenCalledWith(
      'cas_label',
      'device_commands.ws_result_terminal_cas',
    );
    expect(setTagMock).toHaveBeenCalledWith('prior_status', 'failed:server-timeout');
  });

  // #4137: `dispatch-backup` is a one-shot, so a refused re-delivery drops a
  // whole backup run on purpose. scrubEvent redacts the exception value, so
  // this tag is the only thing that distinguishes that deliberate drop from any
  // other backup-worker crash. Gated TWICE, like the pairs above.
  it('captureException keeps the #4137 backup_dispatch_issue tag', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    captureException(new Error('Refusing to re-dispatch backup job'), undefined, {
      backup_dispatch_issue: 'redelivery-refused',
    });

    expect(setTagMock).toHaveBeenCalledWith('backup_dispatch_issue', 'redelivery-refused');
  });

  it('preserves the Assist revision phase and device UUID through capture and scrubbing', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException, scrubEvent } = await import('./sentry');
    initSentry();

    const tags = { phase: 'assist_revisions', deviceId: '22222222-2222-4222-8222-222222222222' };
    const context = { ...tags, ownerKey: 'win:personal', revision: 'private-revision' };
    captureException(new Error('Assist revisions lookup failed'), undefined, context);
    expect(setTagMock).toHaveBeenCalledWith('phase', tags.phase);
    expect(setTagMock).toHaveBeenCalledWith('deviceId', tags.deviceId);
    expect(setTagMock).not.toHaveBeenCalledWith('ownerKey', context.ownerKey);
    expect(setTagMock).not.toHaveBeenCalledWith('revision', context.revision);
    expect(scrubEvent({ tags: context }).tags).toEqual(tags);
    expect(scrubEvent({ tags: { ...context, deviceId: context.ownerKey } }).tags).toEqual({ phase: tags.phase });
  });

  // AI chargeback (#7608): a failed or expired monthly close is only
  // recoverable if the operator can find the org and the month.
  it('captureException and captureMessage keep the AI chargeback org_id + ai_charge_period_start tags', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException, captureMessage } = await import('./sentry');
    initSentry();

    captureException(new Error('close failed'), undefined, { org_id: 'org-1', ai_charge_period_start: '2026-11-01' });
    expect(setTagMock).toHaveBeenCalledWith('org_id', 'org-1');
    expect(setTagMock).toHaveBeenCalledWith('ai_charge_period_start', '2026-11-01');

    setTagMock.mockClear();
    captureMessage('AI chargeback: usage expired', {
      eventCode: 'ai_chargeback_usage_expired', tags: { org_id: 'org-1', ai_charge_period_start: '2026-11-01' },
    });
    expect(setTagMock).toHaveBeenCalledWith('ai_charge_period_start', '2026-11-01');
    expect(setTagMock).toHaveBeenCalledWith('event_code', 'ai_chargeback_usage_expired');
  });

  // #3022: a CONNECT_TIMEOUT already arrives tagged `pg_code:CONNECT_TIMEOUT`,
  // but that bucket mixes two unrelated failures — a handshake that really
  // failed, and a main thread too busy to run the socket callbacks. These tags
  // split it. Like the BREEZE-X pair above they are gated TWICE (setTag here,
  // pickAllowedTags in the beforeSend scrubber), so both gates are asserted.
  it('captureException tags a Postgres CONNECT_TIMEOUT with its likely cause', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException, setConnectTimeoutClassifier } = await import('./sentry');
    const { diagnoseConnectTimeout } = await import('./postgresConnectTimeout');
    initSentry();
    setConnectTimeoutClassifier(diagnoseConnectTimeout);

    captureException(Object.assign(new Error('write CONNECT_TIMEOUT db:5432'), {
      code: 'CONNECT_TIMEOUT',
    }));

    expect(setTagMock).toHaveBeenCalledWith('pg_code', 'CONNECT_TIMEOUT');
    // Assert the VALUES, not just that some string arrived. No monitor is
    // started in this suite, so the honest verdict is 'unknown' — and
    // `expect.any(String)` would pass just as happily on a regression that
    // reported a confident 'connectivity' with no evidence behind it.
    expect(setTagMock).toHaveBeenCalledWith('connect_timeout_cause', 'unknown');
    expect(setTagMock).toHaveBeenCalledWith('event_loop_lag_bucket', 'unknown');
    setConnectTimeoutClassifier(null);
  });

  // #7600 W02: a bursty call site (the ledger shadow listener) groups its
  // events under one fixed, bounded fingerprint instead of per-message.
  it('captureException applies an explicit fingerprint, and sets none by default', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    captureException(new Error('shadow failed'), undefined, undefined, { fingerprint: ['ai_invocation_shadow', '42501'] });
    expect(setFingerprintMock).toHaveBeenCalledWith(['ai_invocation_shadow', '42501']);
    setFingerprintMock.mockClear();
    captureException(new Error('other'));
    expect(setFingerprintMock).not.toHaveBeenCalled();
  });

  it('captureException leaves non-timeout errors untagged by the #3022 classifier', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException, setConnectTimeoutClassifier } = await import('./sentry');
    const { diagnoseConnectTimeout } = await import('./postgresConnectTimeout');
    initSentry();
    setConnectTimeoutClassifier(diagnoseConnectTimeout);

    captureException(Object.assign(new Error('duplicate key'), { code: '23505' }));

    expect(setTagMock).toHaveBeenCalledWith('pg_code', '23505');
    expect(setTagMock).not.toHaveBeenCalledWith('connect_timeout_cause', expect.anything());
    expect(setTagMock).not.toHaveBeenCalledWith('event_loop_lag_bucket', expect.anything());
    setConnectTimeoutClassifier(null);
  });

  it('captureException omits the #3022 tags when no classifier is registered', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    // The classifier is injected at boot (index.ts). Until then the tags are
    // omitted rather than guessed — an unwired process must not claim a cause.
    captureException(Object.assign(new Error('write CONNECT_TIMEOUT db:5432'), {
      code: 'CONNECT_TIMEOUT',
    }));

    expect(setTagMock).toHaveBeenCalledWith('pg_code', 'CONNECT_TIMEOUT');
    expect(setTagMock).not.toHaveBeenCalledWith('connect_timeout_cause', expect.anything());
  });

  // BREEZE-18: this used to assert that a bare captureMessage set NO tags —
  // which was exactly the defect. `scrubEvent` deletes message/logentry/extra,
  // so a tagless event ships completely empty and Sentry folds every one of
  // them into a single 11k-occurrence issue. The required `eventCode` is now
  // applied by captureMessage itself, so the floor is one tag, never zero.
  it('captureMessage always tags event_code even when the caller passes nothing else', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureMessage } = await import('./sentry');
    initSentry();

    captureMessage('plain warning', { eventCode: 'db_contextless_write' });

    expect(captureMessageMock).toHaveBeenCalledWith('plain warning');
    expect(setTagMock).toHaveBeenCalledWith('event_code', 'db_contextless_write');
    expect(setTagMock).toHaveBeenCalledTimes(1);
    expect(setLevelMock).toHaveBeenCalledWith('warning');
  });

  it('captureMessage will not let a caller tag bag override the call site event code', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureMessage } = await import('./sentry');
    initSentry();

    captureMessage('plain warning', {
      eventCode: 'db_contextless_write',
      // A caller could plausibly reach for the tag name directly; the call
      // site's own code has to win, or two conditions merge back into one
      // untriageable bucket.
      tags: { event_code: 'something_else' },
    });

    expect(setTagMock).toHaveBeenLastCalledWith('event_code', 'db_contextless_write');
  });

  it('captureMessage degrades an unregistered event code to a named sentinel', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureMessage } = await import('./sentry');
    initSentry();

    // Reachable from compiled JS, an `any`-typed test double or an ee/
    // extension, none of which tsc checked. A bogus value must not become an
    // unbounded tag — but it must still leave the event groupable.
    captureMessage('plain warning', {
      eventCode: 'totally-made-up' as never,
    });

    expect(setTagMock).toHaveBeenCalledWith('event_code', 'unregistered_event_code');
  });

  it('does not initialize the SDK when no DSN is configured', async () => {
    delete process.env.SENTRY_DSN;
    const { initSentry, isSentryEnabled } = await import('./sentry');
    initSentry();
    expect(initMock).not.toHaveBeenCalled();
    expect(isSentryEnabled()).toBe(false);
  });

  it('captureException is a no-op until initSentry has run', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');

    captureException(new Error('before init'));
    expect(captureMock).not.toHaveBeenCalled();
    // The tag logic lives inside withScope, past the init guard — it must not
    // run (against an undefined scope) before initSentry.
    expect(setTagMock).not.toHaveBeenCalled();

    initSentry();
    captureException(new Error('after init'));
    expect(captureMock).toHaveBeenCalledTimes(1);
  });

  it('tags an RLS-deny (SQLSTATE 42501) error with pg_code + rls_deny so cross-tenant spikes are filterable', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    const denial = Object.assign(new Error('permission denied for table devices'), {
      code: '42501',
    });
    captureException(denial);

    expect(setTagMock).toHaveBeenCalledWith('pg_code', '42501');
    expect(setTagMock).toHaveBeenCalledWith('rls_deny', true);
    expect(captureMock).toHaveBeenCalledTimes(1);
  });

  it('unwraps the Drizzle .cause chain to find the SQLSTATE', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    // DrizzleQueryError shape: top-level code undefined, real SQLSTATE on .cause.
    const wrapped = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('permission denied'), { code: '42501' }),
    });
    captureException(wrapped);

    expect(setTagMock).toHaveBeenCalledWith('pg_code', '42501');
    expect(setTagMock).toHaveBeenCalledWith('rls_deny', true);
  });

  it('tags a non-RLS Postgres error with pg_code only (no rls_deny)', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    const conflict = Object.assign(new Error('duplicate key'), { code: '23505' });
    captureException(conflict);

    expect(setTagMock).toHaveBeenCalledWith('pg_code', '23505');
    expect(setTagMock).not.toHaveBeenCalledWith('rls_deny', expect.anything());
    // Tagging must never gate the capture itself.
    expect(captureMock).toHaveBeenCalledTimes(1);
  });

  it('leaves a plain non-Postgres error untagged', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    captureException(new Error('something unrelated'));

    expect(setTagMock).not.toHaveBeenCalledWith('pg_code', expect.anything());
    expect(setTagMock).not.toHaveBeenCalledWith('rls_deny', expect.anything());
    expect(captureMock).toHaveBeenCalledTimes(1);
  });

  it('captureException retains a matched template without reading the raw path', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    const c = {
      req: {
        method: 'GET',
        routePath: '/public/quotes/:token',
        get path() {
          throw new Error('raw path must not be read');
        },
        get url() {
          throw new Error('raw URL must not be read');
        },
      },
    } as unknown as Context;

    expect(() => captureException(new Error('failed'), c)).not.toThrow();
    expect(setTagMock).toHaveBeenCalledWith('method', 'GET');
    expect(setTagMock).toHaveBeenCalledWith(
      'route_template',
      '/public/quotes/:token',
    );
    expect(setTagMock).not.toHaveBeenCalledWith('path', expect.anything());
    expect(setContextMock).not.toHaveBeenCalled();
  });

  it('captureException labels wildcard and unavailable route matches as unmatched', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry, captureException } = await import('./sentry');
    initSentry();

    const c = {
      req: { method: 'GET', routePath: '*' },
    } as unknown as Context;
    captureException(new Error('failed'), c);

    expect(setTagMock).toHaveBeenCalledWith('route_template', 'unmatched');
  });
});

describe('setSentryRequestContext', () => {
  beforeEach(() => {
    vi.resetModules();
    setUserMock.mockClear();
    moduleSetTagMock.mockClear();
    process.env = { ...ORIGINAL_ENV };
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('is a no-op when Sentry is not initialized', async () => {
    // Ensure no DSN so initSentry does NOT mark initialized.
    delete process.env.SENTRY_DSN;
    const { setSentryRequestContext } = await import('./sentry');
    setSentryRequestContext({ userId: 'u-1', scope: 'organization', orgId: 'o-1', partnerId: 'p-1' });
    expect(setUserMock).not.toHaveBeenCalled();
    expect(moduleSetTagMock).not.toHaveBeenCalled();
  });

  it('sets user id + tenant tags when initialized', async () => {
    process.env.SENTRY_DSN = 'https://example@o0.ingest.sentry.io/0';
    const { initSentry, setSentryRequestContext } = await import('./sentry');
    initSentry();
    setSentryRequestContext({ userId: 'u-1', scope: 'organization', orgId: 'o-1', partnerId: 'p-1' });
    expect(setUserMock).toHaveBeenCalledWith({ id: 'u-1' });
    expect(moduleSetTagMock).toHaveBeenCalledWith('user_id', 'u-1');
    expect(moduleSetTagMock).toHaveBeenCalledWith('scope', 'organization');
    expect(moduleSetTagMock).toHaveBeenCalledWith('org_id', 'o-1');
    expect(moduleSetTagMock).toHaveBeenCalledWith('partner_id', 'p-1');
  });

  it('maps null orgId and partnerId to "none"', async () => {
    process.env.SENTRY_DSN = 'https://example@o0.ingest.sentry.io/0';
    const { initSentry, setSentryRequestContext } = await import('./sentry');
    initSentry();
    setSentryRequestContext({ userId: 'u-2', scope: 'system', orgId: null, partnerId: null });
    expect(moduleSetTagMock).toHaveBeenCalledWith('org_id', 'none');
    expect(moduleSetTagMock).toHaveBeenCalledWith('partner_id', 'none');
  });
});

describe('scrubEvent', () => {
  it('rebuilds request and telemetry surfaces from allowlisted fields only', async () => {
    const { scrubEvent } = await import('./sentry');
    const out = scrubEvent({
      release: '1.2.3',
      request: {
        method: 'POST',
        url: '/public/quotes/raw-capability',
        path: '/public/quotes/raw-capability',
        query_string: 'token=raw-capability',
        headers: {
          Authorization: 'Bearer raw-capability',
          COOKIE: 'session=raw-capability',
          'user-agent': 'sdk',
        },
        data: { token: 'raw-capability' },
        cookies: { session: 'raw-capability' },
        env: { REMOTE_ADDR: 'raw-capability' },
      },
      transaction: '/public/quotes/raw-capability',
      message: 'raw-capability',
      logentry: { message: 'raw-capability', params: ['raw-capability'] },
      breadcrumbs: [{ message: 'raw-capability', data: { path: 'raw-capability' } }],
      contexts: { trace: { op: 'raw-capability' } },
      extra: {
        password: 'raw-capability',
        harmless: { nested: ['raw-capability'] },
      },
      tags: {
        method: 'POST',
        route_template: '/public/quotes/:token',
        pg_code: '42501',
        rls_deny: true,
        user_id: 'u-1',
        scope: 'organization',
        org_id: 'o-1',
        partner_id: 'p-1',
        cas_label: 'device_commands.ws_result_terminal_cas',
        prior_status: 'failed:server-timeout',
        connect_timeout_cause: 'event-loop-starvation',
        event_loop_lag_bucket: 'over-10s',
        db_pool_health_verdict: 'pool-degraded',
        event_code: 'db_write_expecting_rows_zero',
        binary_component: 'agent',
        release_asset_name: 'breeze-agent-darwin-arm64',
        manifest_refusal_reason: 'not-distributable',
        release_sync_failure_reason: 'ssrf-blocked',
        release_sync_context: 'stale-volume-fallback',
        backup_dispatch_issue: 'redelivery-refused',
        backup_job_id: '11111111-1111-4111-8111-111111111111',
        command_dispatch_refusal: 'trust_denied',
        worker: 'patchScheduler',
        worker_failure_reason: 'desktop_stop_pending',
        command_result_phase: 'cis_result',
        patch_reconcile_stage: 'enqueue_failed',
        patch_reconcile_repeat: '2-4',
        patch_scheduler_stage: 'closest_wins_resolve_failed',
        update_ring_stage: 'device_count_failed',
        jobId: 'bull-job-918273',
        path: '/public/quotes/raw-capability',
        arbitrary: 'raw-capability',
      },
      exception: {
        values: [{
          type: 'TypeError',
          value: 'raw-capability',
          mechanism: { type: 'raw-capability', data: { token: 'raw-capability' } },
          stacktrace: {
            frames: [{
              function: 'handleQuote',
              module: 'quotesPublic',
              lineno: 42,
              colno: 7,
              in_app: true,
              filename: '/srv/raw-capability.ts',
              abs_path: '/srv/raw-capability.ts',
              context_line: 'throw new Error("raw-capability")',
              pre_context: ['raw-capability'],
              post_context: ['raw-capability'],
              vars: { token: 'raw-capability' },
            }],
          },
        }],
      },
    } as any);

    expect(out.release).toBe('1.2.3');
    expect(out.request).toEqual({ method: 'POST' });
    expect(out.transaction).toBeUndefined();
    expect(out.message).toBeUndefined();
    expect(out.logentry).toBeUndefined();
    expect(out.breadcrumbs).toBeUndefined();
    expect(out.contexts).toBeUndefined();
    expect(out.extra).toBeUndefined();
    expect(out.tags).toEqual({
      method: 'POST',
      route_template: '/public/quotes/:token',
      pg_code: '42501',
      rls_deny: true,
      user_id: 'u-1',
      scope: 'organization',
      org_id: 'o-1',
      partner_id: 'p-1',
      // BREEZE-X: must survive the scrubber too, not just setCallerTags.
      cas_label: 'device_commands.ws_result_terminal_cas',
      prior_status: 'failed:server-timeout',
      // #3022: same double gate — a CONNECT_TIMEOUT tagged in captureException
      // but dropped here would leave the starvation-vs-connectivity split
      // invisible in Sentry, which is the entire point of adding it.
      connect_timeout_cause: 'event-loop-starvation',
      event_loop_lag_bucket: 'over-10s',
      // #3214: scrubEvent deletes message/logentry/extra from every event, so
      // this tag is the ONLY part of a pool-health capture that reaches Sentry —
      // and it is the field that decides whether the operator restarts the API.
      // Dropped here, the watchdog's alerts arrive as contentless blanks.
      db_pool_health_verdict: 'pool-degraded',
      // BREEZE-18: the tag that makes a captureMessage event groupable at all.
      // captureMessage sets it on every call, so if the scrubber dropped it
      // here EVERY message event would go back to arriving contentless — the
      // 11,466-occurrence single-issue bucket this whole mechanism removes.
      event_code: 'db_write_expecting_rows_zero',
      // BREEZE-1Z: the three tags that make a refused release artifact
      // identifiable. Without them the operator cannot tell the intended
      // unsigned-darwin refusal from a real trust regression.
      binary_component: 'agent',
      release_asset_name: 'breeze-agent-darwin-arm64',
      manifest_refusal_reason: 'not-distributable',
      // #4262: binarySync's SSRF-guard refusals fail OPEN by design, so the
      // Sentry event is the only durable record that one happened. Dropped
      // here, the capture arrives as a contentless blank and an operator
      // cannot tell a guard refusal from an ordinary GitHub outage.
      release_sync_failure_reason: 'ssrf-blocked',
      release_sync_context: 'stale-volume-fallback',
      // #4137: dispatch-backup is at-most-once, so a refused re-delivery
      // deliberately drops a backup run. scrubEvent rewrites the exception
      // value to '[redacted]' — dropped here too, the capture arrives
      // contentless and an operator cannot tell a deliberate at-most-once drop
      // from an ordinary backup-worker crash.
      backup_dispatch_issue: 'redelivery-refused',
      backup_job_id: '11111111-1111-4111-8111-111111111111',
      // #8022/BREEZE-45: the maintenance-reboot sweep's refused-dispatch
      // warning. Dropped here, every refusal arrives as the same contentless
      // event and the reason a device is never rebooted is unrecoverable.
      command_dispatch_refusal: 'trust_denied',
      // #1379/BREEZE-9: attachWorkerObservability sets this on every worker,
      // and the allowlist introduced two days later (a50769487) has discarded
      // it ever since, which is why ~12k held-context events carry an empty
      // `worker`. Dropped here, no worker-attributed triage is possible.
      worker: 'patchScheduler',
      // #3912's tags. Inert until that PR lands, but asserted now so a future
      // edit to ALLOWED_TAG_NAMES cannot quietly un-allowlist them.
      worker_failure_reason: 'desktop_stop_pending',
      command_result_phase: 'cis_result',
      patch_reconcile_stage: 'enqueue_failed',
      patch_reconcile_repeat: '2-4',
      // #9632: closest-wins scheduling failures and the ring-count failure.
      // Dropped here, they arrive contentless and indistinguishable.
      patch_scheduler_stage: 'closest_wins_resolve_failed',
      update_ring_stage: 'device_count_failed',
      // NB: `jobId` was in the input bag and is deliberately absent here — a
      // BullMQ per-job counter is unbounded by construction, so allowlisting it
      // would inflate Sentry's tag index without making anything triageable.
    });
    expect(out.exception).toEqual({
      values: [{
        type: 'TypeError',
        value: '[redacted]',
        stacktrace: {
          frames: [{
            function: 'handleQuote',
            module: 'quotesPublic',
            lineno: 42,
            colno: 7,
            in_app: true,
          }],
        },
      }],
    });
    expect(JSON.stringify(out)).not.toContain('raw-capability');
  });

  it('does not throw on events missing request/headers/extra', async () => {
    const { scrubEvent } = await import('./sentry');
    expect(() => scrubEvent({} as any)).not.toThrow();
    expect(() => scrubEvent({ request: {} } as any)).not.toThrow();
    expect(() => scrubEvent({ request: { headers: {} } } as any)).not.toThrow();
  });

  // W08 (#8147): the scrubber validates a caller-supplied route_template by
  // building a request-less context. A non-template value must be dropped —
  // never thrown out of beforeSend (an error reporter must not crash).
  it.each(['*', '/quotes?token=raw', 'not-a-route', '/quotes/%3Atoken'])(
    'drops an unsafe route_template tag %j without throwing',
    async (routeTemplate) => {
      const { scrubEvent } = await import('./sentry');
      let out: Record<string, any> | undefined;
      expect(() => {
        out = scrubEvent({ tags: { route_template: routeTemplate, pg_code: '42501' } });
      }).not.toThrow();
      expect(out?.tags).toEqual({ pg_code: '42501' });
    },
  );

  it('keeps the fixed tunnel-host route_template tag (#8158)', async () => {
    const { scrubEvent } = await import('./sentry');
    const out = scrubEvent({ tags: { route_template: 'tunnel-host', pg_code: '42501' } }) as Record<string, any>;
    expect(out?.tags).toEqual({ route_template: 'tunnel-host', pg_code: '42501' });
  });
});

describe('scrubTransactionEvent (#3077)', () => {
  beforeEach(() => {
    vi.resetModules();
    initMock.mockClear();
    process.env = { ...ORIGINAL_ENV };
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  // A transaction event as `requestDataIntegration()` builds it: the SDK copies
  // the request header bag verbatim onto EVERY event type, and only applies its
  // own SENSITIVE_KEY_SNIPPETS deny list on the span-attribute path — so the
  // event body is where a live `brz_` credential rides out.
  const transactionEvent = () => ({
    type: 'transaction',
    release: '1.2.3',
    transaction: 'GET /api/devices/:id',
    request: {
      method: 'GET',
      url: 'https://example.test/api/devices/1?token=raw-capability',
      query_string: 'token=raw-capability',
      headers: {
        'X-API-Key': 'brz_raw-capability',
        Authorization: 'Bearer raw-capability',
        COOKIE: 'session=raw-capability',
        'user-agent': 'sdk',
      },
      data: { token: 'raw-capability' },
      cookies: { session: 'raw-capability' },
    },
    contexts: {
      trace: { trace_id: 'abc123', span_id: 'def456', op: 'http.server' },
      runtime: { name: 'node', version: 'raw-capability' },
      os: { name: 'raw-capability' },
    },
    breadcrumbs: [{ message: 'raw-capability' }],
    extra: { apiKey: 'brz_raw-capability' },
    tags: { method: 'GET', org_id: 'o-1', arbitrary: 'raw-capability' },
    spans: [{ span_id: 'def456', op: 'db.query' }],
  });

  it('strips the api key (and every other header) from a sampled transaction', async () => {
    const { scrubTransactionEvent } = await import('./sentry');
    const out = scrubTransactionEvent(transactionEvent() as any);

    expect(out.request).toEqual({ method: 'GET' });
    expect(out.extra).toBeUndefined();
    expect(out.breadcrumbs).toBeUndefined();
    expect(out.tags).toEqual({ method: 'GET', org_id: 'o-1' });
    expect(JSON.stringify(out)).not.toContain('raw-capability');
    expect(JSON.stringify(out)).not.toContain('brz_');
  });

  it('keeps contexts.trace so the transaction stays a valid event', async () => {
    // Reusing scrubEvent here would delete `contexts` outright and silently
    // disable tracing rather than secure it — a transaction event without
    // contexts.trace is rejected.
    const { scrubTransactionEvent } = await import('./sentry');
    const out = scrubTransactionEvent(transactionEvent() as any);

    expect(out.contexts).toEqual({
      trace: { trace_id: 'abc123', span_id: 'def456', op: 'http.server' },
    });
    expect(out.transaction).toBe('GET /api/devices/:id');
    expect(out.spans).toEqual([{ span_id: 'def456', op: 'db.query' }]);
  });

  it('does not throw on sparse or trace-less events', async () => {
    const { scrubTransactionEvent } = await import('./sentry');
    expect(() => scrubTransactionEvent({} as any)).not.toThrow();
    expect(() => scrubTransactionEvent({ request: {} } as any)).not.toThrow();
    expect(scrubTransactionEvent({ contexts: {} } as any).contexts).toBeUndefined();
  });

  it('is wired as beforeSendTransaction, which beforeSend never covers', async () => {
    process.env.SENTRY_DSN = 'https://abc@o1.ingest.us.sentry.io/2';
    const { initSentry } = await import('./sentry');
    initSentry();

    const initArg = initMock.mock.calls[0]![0] as {
      beforeSend?: (e: unknown) => unknown;
      beforeSendTransaction?: (e: unknown) => unknown;
    };
    expect(typeof initArg.beforeSend).toBe('function');
    expect(typeof initArg.beforeSendTransaction).toBe('function');

    const scrubbed = initArg.beforeSendTransaction!(transactionEvent() as any) as any;
    expect(scrubbed.request).toEqual({ method: 'GET' });
    expect(JSON.stringify(scrubbed)).not.toContain('brz_');
  });
});

describe('initSentry trace sampling', () => {
  beforeEach(() => {
    vi.resetModules();
    initMock.mockClear();
    process.env = { ...ORIGINAL_ENV, SENTRY_DSN: 'https://abc@o1.ingest.us.sentry.io/2' };
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  /** The rate for a span, with the SDK's inheritOrSampleWith contract for `parentRate`. */
  async function sampleRate(name: string, envRate: string | undefined, parentRate?: number) {
    if (envRate === undefined) delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    else process.env.SENTRY_TRACES_SAMPLE_RATE = envRate;
    const { initSentry } = await import('./sentry');
    initSentry();
    const { tracesSampler } = initMock.mock.calls[0]![0] as {
      tracesSampler: (context: unknown) => number;
    };
    return tracesSampler({ name, inheritOrSampleWith: (rate: number) => parentRate ?? rate });
  }

  it('never samples an agent heartbeat, even at rate 1', async () => {
    expect(await sampleRate('POST /api/v1/agents/dev-123/heartbeat', '1')).toBe(0);
  });

  it.each([
    'GET /api/v1/devices',
    'GET /api/v1/agents/dev-123/heartbeat',
    'POST /api/v1/agents/dev-123/heartbeat/extra',
    'POST /api/v1/agents/dev-123/nested/heartbeat',
    'POST /api/v1/agents/heartbeat',
    'POST /api/v1/ext/acme/api/v1/agents/dev-123/heartbeat',
  ])('uses the configured rate for %s', async (name) => {
    expect(await sampleRate(name, '0.25')).toBe(0.25);
  });

  it('inherits a sampled parent', async () => {
    expect(await sampleRate('GET /api/v1/devices', '0.25', 1)).toBe(1);
  });

  it.each([undefined, '', '0'])('keeps tracing off for rate %s', async (envRate) => {
    expect(await sampleRate('GET /api/v1/devices', envRate)).toBe(0);
  });
});

describe('sentry bootstrap wiring (index.ts)', () => {
  const indexSource = readFileSync(
    fileURLToPath(new URL('../index.ts', import.meta.url)),
    'utf-8',
  );

  it('actually calls initSentry() during startup', () => {
    // Regression guard: initSentry was defined but never invoked, so every
    // captureException across the codebase silently no-op'd in production.
    expect(indexSource).toMatch(/initSentry\s*\(/);
  });

  it('flushes Sentry on shutdown so buffered events are not lost', () => {
    expect(indexSource).toMatch(/flushSentry\s*\(/);
  });
});

// #4828: every `captureException(err, undefined, { ...tags })` call in the
// accounting sync path was passing camelCase tag keys (`invoiceId`,
// `mappingId`, `partnerId`, `remoteEntityId`) and an unallowlisted `service`
// key — none of which `pickAllowedTags` forwards, so `scrubEvent` strips
// `message`/`extra`/`logentry` and the event arrives at Sentry with NO usable
// content at all. A source-grep contract test (rather than a unit test on one
// call site) so a future call site added to either file with a NEW,
// not-yet-allowlisted tag key fails CI immediately instead of shipping another
// silent drop.
describe('accounting captureException tags stay allowlisted (#4828)', () => {
  const sentrySource = readFileSync(
    fileURLToPath(new URL('./sentry.ts', import.meta.url)),
    'utf-8',
  );
  const allowlistMatch = sentrySource.match(
    /const ALLOWED_TAG_NAMES = new Set\(\[([\s\S]*?)\]\);/,
  );
  if (!allowlistMatch?.[1]) {
    throw new Error('Could not locate ALLOWED_TAG_NAMES in sentry.ts — has it been renamed?');
  }
  const allowlistBody: string = allowlistMatch[1];
  const allowedTagNames = new Set(
    [...allowlistBody.matchAll(/'([a-zA-Z0-9_]+)'/g)].map((m) => m[1]!),
  );

  // Every `captureException(<err expr>, undefined, { <tags> })` call's tags
  // object, in source-code order. Anchored on the literal `undefined,` second
  // argument (every tag-bearing call in both files uses this exact calling
  // convention) rather than lazily hunting for the first `{` after
  // `captureException(` — an earlier version of this matcher did that and was
  // fooled by `markInvoiceMappingError`/`markMappingError`'s error-message
  // template literal (`` `... (id=${mappingId})` ``), whose `${...}`
  // interpolation is itself a `{`/`}` pair: it matched THAT as the "tags
  // object" (capturing only the bare word `mappingId`) and then skipped clean
  // over the real tags object entirely — a call site could have shipped an
  // unallowlisted key there and this test would never have seen it. Assumes
  // (true of both files today) the tags object contains no nested `{`/`}` and
  // the call contains no `;` before its closing `)` — a call that grows
  // either would need a smarter matcher here.
  function extractCaptureExceptionTagCalls(source: string): string[][] {
    const calls: string[][] = [];
    for (const call of source.matchAll(/captureException\([^;]*?undefined,\s*\{([^}]*)\}\s*,?\s*\)/gs)) {
      const tagsBody = call[1] ?? '';
      const keys = [...tagsBody.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map((m) => m[1]!);
      calls.push(keys);
    }
    return calls;
  }

  it.each([
    // The second number is how many `captureException(` calls in that file
    // pass a tags object at all (i.e. exclude tag-less calls like
    // `captureException(err)`) — asserted below so a future regex blind spot
    // like the one this test guards against (see the comment above) fails
    // LOUDLY as a count mismatch, instead of silently extracting zero keys
    // for a skipped call and passing anyway.
    // 8 -> 10: the two SyncToken-re-read fixes later in this branch each added a
    // tag-bearing capture without bumping the pin, which is exactly the count
    // mismatch this number exists to force.
    // 10 -> 12: Xero W04 refinement 22 void-recovery persist added its own
    // zero-row and catch captureException calls (same tag shape as the
    // existing SyncToken persist).
    ['../routes/pax8Orders.ts', 1],
    ['pax8OrderObservability.ts', 1],
    ['pax8OrderSubmitRepository.ts', 1],
    ['aiToolsPax8Orders.ts', 1],
    ['accounting/accountingInvoicePush.ts', 12],
    ['accounting/accountingMappingService.ts', 5],
    // Phase D2. Paths are resolved against THIS file's directory (services/),
    // so the two worker files reach out of it.
    // 12 -> 14: Xero W05 — the create-side `remote_ambiguous` refusal capture and
    // `markPaymentRefusedIfStillOwed`'s own best-effort catch.
    ['accounting/accountingPaymentPush.ts', 14], // +2 noteRecordFailed (give-up alarm, own catch), +1 the org-scope outbox skip
    // #6082: the sync-mapping terminal-failure path (`AccountingMappingError`)
    // added a third tag-bearing capture (`accounting_entity_id`).
    // #15344: +1, the owed-invoice sweep reports what it gave up (`accounting_mapping_id`).
    ['../jobs/accountingSyncWorker.ts', 4],
    // Xero W02: sweep pass 3 (reap stale pending_tenant rows) added a sixth
    // tag-bearing capture (`accounting_reconcile_phase: 'sweep.reapPendingTenants'`).
    // Xero W05a: sweep pass 1's owed-delete check (webhook budget deferral
    // exemption) is isolated with its own tag-bearing capture
    // (`accounting_reconcile_phase: 'sweep.owedDelete'`) — seventh.
    // #15344: +1, sweep pass 2b (`accounting_reconcile_phase: 'sweep.owedInvoices'`).
    ['../jobs/accountingReconcileWorker.ts', 8],
    // #5126: the same #4828/Phase D2 defect in the pull-back path — every
    // captureException in accountingPaymentPull.ts tagged camelCase keys
    // (action, resourceId, remotePaymentId, invoiceId) with no allowlisted
    // equivalent, silently dropped by buildSafeTags/pickAllowedTags.
    ['accounting/accountingPaymentPull.ts', 3],
    // #5193: the same #4828/Phase D2 defect in two more accounting files
    // found during #5192's review — every captureException in
    // accountingConnectionService.ts and quickbooksProvider.ts tagged
    // camelCase keys (module, op, connectionId, entity, skippedDays) with no
    // allowlisted equivalent, silently dropped by buildSafeTags/pickAllowedTags.
    // 2 -> 3: #15344 reports owed invoice voids next to owed payment deletes, with the same tags.
    ['accounting/accountingConnectionService.ts', 3],
    ['accounting/quickbooksProvider.ts', 3],
  ] as const)('every captureException tag key in %s is in ALLOWED_TAG_NAMES', (relativePath, expectedTagBearingCalls) => {
    const source = readFileSync(
      fileURLToPath(new URL(`./${relativePath}`, import.meta.url)),
      'utf-8',
    );
    const calls = extractCaptureExceptionTagCalls(source);
    expect(calls.length).toBe(expectedTagBearingCalls);
    const tagKeys = calls.flat();
    // Guards the guard: if the file's captureException calls stop passing a
    // tags object entirely (e.g. a refactor), this test would vacuously pass
    // with zero assertions below — fail loudly instead.
    expect(tagKeys.length).toBeGreaterThan(0);
    for (const key of tagKeys) {
      expect(allowedTagNames.has(key), `tag "${key}" in ${relativePath} is not in sentry.ts ALLOWED_TAG_NAMES — it will be silently dropped`).toBe(true);
    }
  });
});

// Sourced-alert diagnostics must survive the outbound scrubber.
it('retains local alert owner identity in Sentry tags', async () => {
  const { scrubEvent } = await import('./sentry');
  const tags = { ownerKind: 'backup_workload', ownerRef: '11111111-1111-4111-8111-111111111111' };
  expect(scrubEvent({ tags: { ...tags } }).tags).toEqual(tags);
});
