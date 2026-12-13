import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  startPolicyPredicatePass,
  type PolicyPredicateNotice,
  type PolicyPredicatePassConfig,
  type PolicyPredicatePassConnection,
  type PolicyPredicatePassOptions,
} from './policyPredicatePass';

const URL = 'postgresql://owner@db.invalid:5432/breeze';
const ON: PolicyPredicatePassConfig = { enabled: true, autoMigrate: true, databaseUrl: URL };
const CALL_TEXT = 'CALL public.breeze_policy_predicates_converge(public.breeze_policy_predicate_canary_tables())';
// The remaining-policies read (the routines check also names the function, without this argument).
const REMAINING = 'breeze_policy_predicates_remaining(public.breeze_policy_predicate_canary_tables())';

type Row = Record<string, unknown>;

interface Fake {
  connect: NonNullable<PolicyPredicatePassOptions['connect']>;
  connects: number;
  texts: string[];
  calls: string[];
  cancels: number;
  ended: number;
  endTimeouts: number[];
  unlocks: number;
  callStarted: Promise<void>;
  answer(match: string, rows: Row[]): void;
  queryRejects(match: string, error: { code?: string; message: string }): void;
  noticesDuringCall(messages: string[]): void;
  callRejects(error: { code?: string; message: string }): void;
  callHangs(opts?: { cancelSettles?: boolean }): void;
  /** The first query containing match waits until release() (or end()). */
  queryHangs(match: string): { release(): void; reached: Promise<void> };
}

function makeFake(): Fake {
  const answers: Array<[string, Row[]]> = [];
  const rejections: Array<[string, { code?: string; message: string }]> = [];
  const hangs: Array<{ match: string; gate: Promise<void>; release(): void; reach(): void; used: boolean }> = [];
  const pendingQueries: Array<(e: unknown) => void> = [];
  let notices: string[] = [];
  let callMode: { kind: 'ok' } | { kind: 'reject'; error: { code?: string; message: string } } | { kind: 'hang'; cancelSettles: boolean } =
    { kind: 'ok' };
  let markCallStarted: () => void = () => {};
  const fake: Fake = {
    connects: 0,
    texts: [],
    calls: [],
    cancels: 0,
    ended: 0,
    endTimeouts: [],
    unlocks: 0,
    callStarted: new Promise<void>((resolve) => { markCallStarted = resolve; }),
    answer(match, rows) { answers.unshift([match, rows]); },
    queryRejects(match, error) { rejections.unshift([match, error]); },
    noticesDuringCall(messages) { notices = messages; },
    callRejects(error) { callMode = { kind: 'reject', error }; },
    callHangs(opts) { callMode = { kind: 'hang', cancelSettles: opts?.cancelSettles ?? false }; },
    queryHangs(match) {
      let release: () => void = () => {};
      let reach: () => void = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      const reached = new Promise<void>((r) => { reach = r; });
      hangs.push({ match, gate, release, reach, used: false });
      return { release, reached };
    },
    connect(_url: string, onNotice: (n: PolicyPredicateNotice) => void): PolicyPredicatePassConnection {
      fake.connects++;
      let rejectPending: ((e: unknown) => void) | null = null;
      return {
        async query<T extends object>(text: string): Promise<T[]> {
          fake.texts.push(text);
          if (text.includes('pg_advisory_unlock')) fake.unlocks++;
          const hang = hangs.find((h) => !h.used && text.includes(h.match));
          if (hang) {
            hang.used = true;
            hang.reach();
            await new Promise<void>((resolve, reject) => {
              pendingQueries.push(reject);
              void hang.gate.then(resolve);
            });
          }
          const rejection = rejections.find(([m]) => text.includes(m));
          if (rejection) throw Object.assign(new Error(rejection[1].message), { code: rejection[1].code });
          const found = answers.find(([m]) => text.includes(m));
          if (found) return found[1] as T[];
          return defaultAnswer(text) as T[];
        },
        call(text: string) {
          fake.texts.push(text);
          fake.calls.push(text);
          markCallStarted();
          const mode = callMode;
          let rejectCall: (e: unknown) => void = () => {};
          const result = new Promise<void>((resolve, reject) => {
            rejectCall = reject;
            if (mode.kind === 'ok') {
              for (const message of notices) onNotice({ message, code: '00000' });
              resolve();
            } else if (mode.kind === 'reject') {
              reject(Object.assign(new Error(mode.error.message), { code: mode.error.code }));
            }
          });
          rejectPending = rejectCall;
          return {
            result,
            cancel() {
              fake.cancels++;
              if (mode.kind === 'hang' && mode.cancelSettles) {
                rejectCall(Object.assign(new Error('canceling statement due to user request'), { code: '57014' }));
              }
            },
          };
        },
        async end(timeoutSeconds: number) {
          fake.ended++;
          fake.endTimeouts.push(timeoutSeconds);
          rejectPending?.(Object.assign(new Error('write CONNECTION_ENDED'), { code: 'CONNECTION_ENDED' }));
          rejectPending = null;
          for (const reject of pendingQueries.splice(0)) {
            reject(Object.assign(new Error('write CONNECTION_ENDED'), { code: 'CONNECTION_ENDED' }));
          }
        },
      };
    },
  };
  return fake;
}

function defaultAnswer(text: string): Row[] {
  if (text.includes('transaction_isolation')) return [{ ro: 'off', iso: 'read committed', pid: 7 }];
  if (text.includes('pg_try_advisory_lock')) return [{ locked: true }];
  if (text.includes('pg_locks')) return [{ pid: 7, holds: true }];
  if (text.includes('to_regprocedure')) return [{ converge: true, list: true, remaining: true }];
  if (text.includes('cardinality')) return [{ n: 31 }];
  if (text.includes(REMAINING)) return [{ n: 0 }];
  if (text.includes('pg_advisory_unlock')) return [{ unlocked: true }];
  return [];
}

function makeLogger() {
  const lines: string[] = [];
  return {
    lines,
    log: (line: string) => { lines.push(line); },
    warn: (line: string) => { lines.push(line); },
  };
}

let fake: Fake;
let logger: ReturnType<typeof makeLogger>;
let terminate: ReturnType<typeof vi.fn<(url: string, pid: number) => Promise<void>>>;

beforeEach(() => {
  fake = makeFake();
  logger = makeLogger();
  terminate = vi.fn(async () => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function start(overrides: Partial<PolicyPredicatePassOptions> = {}) {
  return startPolicyPredicatePass({
    role: 'all', config: ON, connect: fake.connect, terminate, logger, ...overrides,
  });
}
const run = (overrides: Partial<PolicyPredicatePassOptions> = {}) => start(overrides).done;

async function runWithEnv(env: Record<string, string>) {
  vi.stubEnv('DB_POLICY_STATEMENT_CONTEXT_DISABLED', '');
  vi.stubEnv('AUTO_MIGRATE', '');
  vi.stubEnv('DATABASE_URL', URL);
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return startPolicyPredicatePass({ role: 'all', connect: makeFake().connect, terminate, logger: makeLogger() }).done;
}

describe('startPolicyPredicatePass: before connecting', () => {
  it.each([
    ['disabled', { enabled: false }],
    ['auto_migrate_off', { autoMigrate: false }],
    ['no_database_url', { databaseUrl: undefined }],
  ] as const)('%s: never connects and logs one line', async (status, config) => {
    const h = start({ config: { ...ON, ...config } });
    expect(await h.done).toEqual({ status });
    expect(fake.connects).toBe(0);
    expect(logger.lines).toEqual([expect.stringMatching(new RegExp(`^\\[policy-predicates\\] ${status} \\{`))]);
  });

  it('reads DB_POLICY_STATEMENT_CONTEXT_DISABLED and AUTO_MIGRATE from the environment', async () => {
    for (const v of ['1', 'true', ' YES ', 'on']) {
      expect((await runWithEnv({ DB_POLICY_STATEMENT_CONTEXT_DISABLED: v })).status).toBe('disabled');
    }
    for (const v of ['', '0', 'false']) {
      expect((await runWithEnv({ DB_POLICY_STATEMENT_CONTEXT_DISABLED: v })).status).not.toBe('disabled');
    }
    expect((await runWithEnv({ AUTO_MIGRATE: 'false' })).status).toBe('auto_migrate_off');
    expect((await runWithEnv({ AUTO_MIGRATE: 'FALSE' })).status).not.toBe('auto_migrate_off');
    expect((await runWithEnv({ DATABASE_URL: '' })).status).toBe('no_database_url');
  });

  it('the auto_migrate_off line points at the manual command in the upgrade notes', async () => {
    await run({ config: { ...ON, autoMigrate: false } });
    expect(logger.lines[0]).toMatch(/upgrades/);
  });

  it('never runs in the worker role', async () => {
    expect((await run({ role: 'worker' })).status).toBe('worker_role');
    expect(fake.connects).toBe(0);
  });

  it('stop() before the task connects: nothing connects', async () => {
    const h = start();
    const stopped = h.stop();
    expect(await h.done).toEqual({ status: 'stopped_before_start' });
    await stopped;
    expect(fake.connects).toBe(0);
  });
});

describe('startPolicyPredicatePass: session checks', () => {
  it('another holder of the lock: no CALL, connection closed', async () => {
    fake.answer('pg_try_advisory_lock', [{ locked: false }]);
    expect((await run()).status).toBe('locked_elsewhere');
    expect(fake.calls).toEqual([]);
    expect(fake.unlocks).toBe(0);
    expect(fake.ended).toBe(1);
  });

  it('not read committed: no lock, no CALL', async () => {
    fake.answer('transaction_isolation', [{ ro: 'off', iso: 'repeatable read', pid: 7 }]);
    expect(await run()).toEqual({ status: 'not_read_committed', isolation: 'repeatable read' });
    expect(fake.texts.some((t) => t.includes('advisory_lock'))).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  it('read-only database: no lock, no CALL', async () => {
    fake.answer('transaction_isolation', [{ ro: 'on', iso: 'read committed', pid: 7 }]);
    expect((await run()).status).toBe('read_only');
    expect(fake.texts.some((t) => t.includes('advisory_lock'))).toBe(false);
    expect(fake.calls).toEqual([]);
  });

  it('a pooled endpoint (backend changes or lock not visible): unlocks, no CALL', async () => {
    fake.answer('pg_locks', [{ pid: 8, holds: true }]);
    expect((await run()).status).toBe('not_session_affine');
    expect(fake.calls).toEqual([]);
    expect(fake.unlocks).toBe(1);

    fake = makeFake();
    fake.answer('pg_locks', [{ pid: 7, holds: false }]);
    expect((await run()).status).toBe('not_session_affine');
    expect(fake.calls).toEqual([]);
    expect(fake.unlocks).toBe(1);
  });

  it('routines missing because migrations are behind: one warn line, no CALL', async () => {
    fake.answer('to_regprocedure', [{ converge: true, list: false, remaining: true }]);
    expect(await run()).toEqual({ status: 'routines_missing', missing: ['public.breeze_policy_predicate_canary_tables()'] });
    expect(fake.calls).toEqual([]);
    expect(logger.lines).toEqual([expect.stringMatching(/^\[policy-predicates\] routines_missing \{/)]);
  });

  it('an empty list: refuses to call', async () => {
    fake.answer('cardinality', [{ n: 0 }]);
    expect((await run()).status).toBe('empty_list');
    expect(fake.calls).toEqual([]);
    expect(fake.unlocks).toBe(1);
  });
});

describe('startPolicyPredicatePass: the CALL', () => {
  it('sends exactly the canary CALL, after statement_timeout 0, and never a NULL list', async () => {
    await run();
    expect(fake.calls).toEqual([CALL_TEXT]);
    expect(fake.texts.indexOf('SET statement_timeout = 0')).toBeGreaterThanOrEqual(0);
    expect(fake.texts.indexOf('SET statement_timeout = 0')).toBeLessThan(fake.texts.indexOf(CALL_TEXT));
    expect(fake.texts.join('\n')).not.toMatch(/converge\(\s*NULL/i);
  });

  it('the session checks run in order: session, lock, affinity, routines, list, CALL, remaining, unlock', async () => {
    await run();
    const order = ['transaction_isolation', 'pg_try_advisory_lock', 'pg_locks', 'to_regprocedure', 'cardinality',
      'SET statement_timeout = 0', 'SET client_min_messages = notice', CALL_TEXT, REMAINING, 'pg_advisory_unlock'];
    const at = order.map((m) => fake.texts.findIndex((t) => t.includes(m)));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('maps notices to table lines and one summary', async () => {
    fake.noticesDuringCall([
      'breeze_policy_predicates_converge: skipped public.devices (SQLSTATE 55P03: canceling statement due to lock timeout); a later pass retries it',
      'breeze_policy_predicates_converge: 30 tables converted, 1 tables skipped, 1 tables remaining',
    ]);
    fake.answer(REMAINING, [{ n: 4 }]);
    expect(await run()).toMatchObject({
      status: 'completed', listed: 31, converted: 30, skipped: 1, remainingTables: 1, remainingPolicies: 4,
      sqlstates: { '55P03': 1 }, cancelled: false,
    });
    expect(logger.lines).toEqual([
      expect.stringMatching(/^\[policy-predicates\] table \{.*"table":"public.devices".*"sqlstate":"55P03"/),
      expect.stringMatching(/^\[policy-predicates\] summary \{/),
    ]);
    const summary = JSON.parse(logger.lines[1]!.replace(/^\[policy-predicates\] summary /, ''));
    expect(summary).toMatchObject({
      scope: 'listed', listed: 31, converted: 30, skipped: 1, remainingTables: 1, remainingPolicies: 4,
      sqlstates: { '55P03': 1 }, cancelled: false,
    });
    expect(typeof summary.durationMs).toBe('number');
  });

  it('maps every notice format the procedure emits', async () => {
    fake.noticesDuringCall([
      'breeze_policy_predicates_converge: skipped public.metric_rollups_2026_12; no policy on it can be changed',
      'breeze_policy_predicates_converge: skipped public."Odd; name"; the rewriter changed no policy',
      'breeze_policy_predicates_converge: skipped 912345 (SQLSTATE 42P01: relation with OID 912345 does not exist); a later pass retries it',
      'breeze_policy_predicates_converge: could not record the skip of public.audit_logs in the ledger (SQLSTATE 57014: canceling statement due to user request)',
      'breeze_policy_predicates_converge: stopped; the next table could not be read (SQLSTATE XX000: cache lookup failed)',
      'something else entirely',
      'breeze_policy_predicates_converge: 2 tables converted, 3 tables skipped; the tables remaining could not be read (SQLSTATE 57014: canceling statement due to user request)',
    ]);
    const o = await run();
    expect(o).toMatchObject({ status: 'completed', converted: 2, skipped: 3, remainingTables: null });
    expect(o).toMatchObject({ sqlstates: { '42P01': 1, '57014': 2, XX000: 1 } });
    const events = logger.lines.map((l) => {
      const m = /^\[policy-predicates\] (\S+) (\{.*\})$/.exec(l);
      expect(m).not.toBeNull();
      return { event: m![1], ...JSON.parse(m![2]!) };
    });
    expect(events.slice(0, 6)).toEqual([
      { event: 'table', table: 'public.metric_rollups_2026_12', outcome: 'nothing_to_change' },
      { event: 'table', table: 'public."Odd; name"', outcome: 'unchanged' },
      { event: 'table', table: '912345', outcome: 'skipped', sqlstate: '42P01', message: 'relation with OID 912345 does not exist' },
      { event: 'ledger_write_failed', table: 'public.audit_logs', sqlstate: '57014', message: 'canceling statement due to user request' },
      { event: 'stopped', sqlstate: 'XX000', message: 'cache lookup failed' },
      { event: 'notice', message: 'something else entirely' },
    ]);
    expect(events[6]).toMatchObject({ event: 'summary', remainingTables: null });
    expect(events).toHaveLength(7);
  });

  it('the isolation notice from the procedure gives not_read_committed', async () => {
    fake.noticesDuringCall(['breeze_policy_predicates_converge must run in a read committed session; no table was converted']);
    expect(await run()).toEqual({ status: 'not_read_committed', isolation: 'read committed' });
  });

  it('a failed read of the remaining policies is reported as unknown', async () => {
    fake.noticesDuringCall(['breeze_policy_predicates_converge: 1 tables converted, 0 tables skipped, 0 tables remaining']);
    fake.queryRejects(REMAINING, { code: '57P01', message: 'terminating connection' });
    expect(await run()).toMatchObject({ status: 'completed', converted: 1, remainingPolicies: null });
  });

  it('a CALL that raises is caught and logged; done resolves; lock released; connection closed', async () => {
    fake.callRejects({ code: '57014', message: 'canceling statement due to user request' });
    expect(await run()).toMatchObject({ status: 'failed', stage: 'call', sqlstate: '57014' });
    expect(fake.unlocks).toBe(1);
    expect(fake.ended).toBe(1);
    expect(logger.lines).toEqual([expect.stringMatching(/^\[policy-predicates\] failed \{.*"stage":"call".*"sqlstate":"57014"/)]);
  });
});

describe('startPolicyPredicatePass: never rejects', () => {
  it('a connect failure never rejects done', async () => {
    const h = start({ connect: () => { throw new Error('bad url'); } });
    expect(await h.done).toMatchObject({ status: 'failed', stage: 'connect', message: 'bad url' });
  });

  it('a session query failure never rejects done and closes the connection', async () => {
    fake.queryRejects('transaction_isolation', { code: '08006', message: 'connection failure' });
    expect(await run()).toMatchObject({ status: 'failed', stage: 'session', sqlstate: '08006' });
    expect(fake.ended).toBe(1);
  });

  it('a throwing logger never rejects done', async () => {
    const throwing = { log: () => { throw new Error('log'); }, warn: () => { throw new Error('warn'); } };
    expect((await run({ logger: throwing })).status).toBe('completed');
    expect((await run({ logger: throwing, config: { ...ON, enabled: false } })).status).toBe('disabled');
  });

  it('a throwing role lookup or config read never rejects done', async () => {
    const h = startPolicyPredicatePass({
      connect: fake.connect, logger,
      get role(): never { throw new Error('role'); },
    } as PolicyPredicatePassOptions);
    expect(await h.done).toMatchObject({ status: 'failed', stage: 'config' });
  });

  it('the connection is closed on every path', async () => {
    const setups: Array<(f: Fake) => void> = [
      () => {},
      (f) => f.answer('pg_try_advisory_lock', [{ locked: false }]),
      (f) => f.answer('transaction_isolation', [{ ro: 'off', iso: 'serializable', pid: 7 }]),
      (f) => f.answer('transaction_isolation', [{ ro: 'on', iso: 'read committed', pid: 7 }]),
      (f) => f.answer('pg_locks', [{ pid: 9, holds: true }]),
      (f) => f.answer('to_regprocedure', [{ converge: false, list: true, remaining: true }]),
      (f) => f.answer('cardinality', [{ n: 0 }]),
      (f) => f.callRejects({ code: 'XX000', message: 'boom' }),
      (f) => f.queryRejects('pg_try_advisory_lock', { code: '57P01', message: 'gone' }),
    ];
    for (const setup of setups) {
      fake = makeFake();
      setup(fake);
      await run();
      expect(fake.connects).toBe(1);
      expect(fake.ended).toBe(1);
    }
  });
});

describe('startPolicyPredicatePass: watchdog and stop', () => {
  it('the watchdog cancels a CALL that outlives it', async () => {
    fake.callHangs({ cancelSettles: true });
    const o = await run({ watchdogMs: 50, stopWaitMs: 1_000 });
    expect(fake.cancels).toBe(1);
    expect(o).toMatchObject({ status: 'failed', stage: 'call', sqlstate: '57014' });
    expect(terminate).not.toHaveBeenCalled();
  });

  it('the watchdog terminates the backend when the cancel does not settle the CALL', async () => {
    fake.callHangs();
    const o = await run({ watchdogMs: 20, stopWaitMs: 20 });
    expect(fake.cancels).toBe(1);
    expect(terminate).toHaveBeenCalledWith(URL, 7);
    expect(o.status).toBe('failed');
    expect(fake.ended).toBeGreaterThan(0);
  });

  it('a CALL that completes after a cancel is a completed pass marked cancelled', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const base = fake.connect;
    const h = start({
      watchdogMs: 60_000,
      connect: (url, onNotice) => {
        const c = base(url, onNotice);
        return {
          ...c,
          call: (text: string) => {
            const inner = c.call(text);
            return {
              result: gate.then(() => {
                onNotice({ message: 'breeze_policy_predicates_converge: 3 tables converted, 1 tables skipped, 1 tables remaining' });
              }),
              cancel: () => { inner.cancel(); release(); },
            };
          },
        };
      },
    });
    await fake.callStarted;
    await h.stop();
    expect(await h.done).toMatchObject({ status: 'completed', converted: 3, cancelled: true });
    expect(terminate).not.toHaveBeenCalled();
  });

  it('stop() during a CALL cancels, waits, then terminates and closes', async () => {
    fake.callHangs();
    const h = start({ stopWaitMs: 20 });
    await fake.callStarted;
    await h.stop();
    expect(fake.cancels).toBe(1);
    expect(terminate).toHaveBeenCalledWith(URL, 7);
    expect(fake.ended).toBeGreaterThan(0);
    expect((await h.done).status).toBe('failed');
  });

  it('stop() is idempotent and never rejects, even when terminate throws', async () => {
    fake.callHangs();
    terminate.mockRejectedValue(new Error('no route'));
    const h = start({ stopWaitMs: 20 });
    await fake.callStarted;
    await Promise.all([h.stop(), h.stop()]);
    await h.stop();
    expect(fake.cancels).toBe(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect((await h.done).status).toBe('failed');
  });

  it('stop() while a session check waits: closes the connection, no CALL', async () => {
    const hang = fake.queryHangs('cardinality');
    const h = start({ stopWaitMs: 20 });
    await hang.reached;
    await h.stop();
    expect(fake.ended).toBeGreaterThan(0);
    expect(fake.calls).toEqual([]);
    expect((await h.done).status).toBe('failed');
    expect(terminate).not.toHaveBeenCalled();
  });

  it('stop() just before the CALL is sent: no CALL', async () => {
    const hang = fake.queryHangs('SET client_min_messages');
    const h = start({ stopWaitMs: 1_000 });
    await hang.reached;
    const stopped = h.stop();
    hang.release();
    expect(await h.done).toEqual({ status: 'stopped_before_start' });
    await stopped;
    expect(fake.calls).toEqual([]);
    expect(fake.unlocks).toBe(1);
  });

  it('a terminate that never answers does not hold up stop() or done', async () => {
    fake.callHangs();
    terminate.mockImplementation(() => new Promise<void>(() => {}));
    const h = start({ stopWaitMs: 20 });
    await fake.callStarted;
    const t0 = Date.now();
    await h.stop();
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect((await h.done).status).toBe('failed');
  });

  it('the watchdog path is bounded when terminate never answers', async () => {
    fake.callHangs();
    terminate.mockImplementation(() => new Promise<void>(() => {}));
    const t0 = Date.now();
    expect((await run({ watchdogMs: 20, stopWaitMs: 20 })).status).toBe('failed');
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('stop() after the pass finished does nothing', async () => {
    const h = start();
    await h.done;
    await h.stop();
    expect(fake.cancels).toBe(0);
    expect(terminate).not.toHaveBeenCalled();
  });
});
