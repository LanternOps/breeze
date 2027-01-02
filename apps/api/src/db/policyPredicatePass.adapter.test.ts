/**
 * The default postgres.js connection of the start-up policy pass, with the
 * driver mocked: the session settings travel in the startup packet; once the
 * driver reports the session closed, nothing more is sent on it, because
 * postgres.js would silently open a new session that does not hold the
 * advisory lock; and a failed pass reaches the error tracker.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Opened {
  options: Record<string, unknown>;
  texts: string[];
  values?: unknown[];
}

const driver = vi.hoisted(() => ({
  opened: [] as Opened[],
  closeAfter: null as string | null,
  terminateHangs: false,
}));

const tracker = vi.hoisted(() => ({ captured: [] as unknown[][] }));
vi.mock('../services/sentry', () => ({
  captureException: (...args: unknown[]) => { tracker.captured.push(args); },
}));

const SESSION = {
  ro: 'off', iso: 'read committed', pid: 7, statement_timeout: '0', client_min_messages: 'notice',
  app: 'breeze-policy-predicates', db: 'breeze', backend_start: '1765600000123456', marker: 'on',
};

vi.mock('postgres', () => {
  const answer = (text: string): Array<Record<string, unknown>> => {
    if (text.includes('transaction_isolation')) return [SESSION];
    if (text.includes('pg_try_advisory_lock')) return [{ locked: true }];
    if (text.includes('pg_locks')) return [{ pid: 7, holds: true }];
    if (text.includes('to_regprocedure')) return [{ converge: true, list: true, remaining: true }];
    if (text.includes('cardinality')) return [{ n: 3 }];
    if (text.includes('breeze_policy_predicates_remaining(public.')) return [{ n: 0 }];
    return [];
  };
  const postgres = (_url: string, options: Record<string, unknown>) => {
    const opened: Opened = { options, texts: [] };
    driver.opened.push(opened);
    const run = (text: string) => {
      opened.texts.push(text);
      const rows = answer(text);
      if (driver.closeAfter !== null && text.includes(driver.closeAfter)) {
        // The socket closes right after this reply.
        queueMicrotask(() => (options.onclose as (id: number) => void)?.(1));
      }
      return rows;
    };
    const pending = (text: string) => {
      const p = new Promise((resolve) => setTimeout(() => resolve(run(text)), 0));
      return Object.assign(p, { cancel: () => Promise.resolve() });
    };
    const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('?');
      opened.texts.push(text);
      opened.values = values;
      return driver.terminateHangs ? new Promise(() => {}) : Promise.resolve([]);
    };
    return Object.assign(sql, {
      unsafe: (text: string) => pending(text),
      end: async () => {},
    });
  };
  return { default: postgres };
});

const { startPolicyPredicatePass } = await import('./policyPredicatePass');

const silent = { log: () => {}, warn: () => {} };
const config = { enabled: true, autoMigrate: true, databaseUrl: 'postgresql://owner@db.invalid/breeze' };

beforeEach(() => {
  driver.opened = [];
  driver.closeAfter = null;
  driver.terminateHangs = false;
  tracker.captured = [];
});

describe('start-up policy pass: default connection', () => {
  it('opens one dedicated, session-affine connection with notices on', async () => {
    expect((await startPolicyPredicatePass({ role: 'all', config, logger: silent }).done).status).toBe('completed');
    expect(driver.opened).toHaveLength(1);
    expect(driver.opened[0]!.options).toMatchObject({
      max: 1, max_lifetime: 0, idle_timeout: 0, connect_timeout: 10, prepare: false,
    });
    expect(typeof driver.opened[0]!.options.onnotice).toBe('function');
    expect(typeof driver.opened[0]!.options.onclose).toBe('function');
  });

  it('sends its session settings as startup parameters, each a non-empty string, and never SETs them', async () => {
    expect((await startPolicyPredicatePass({ role: 'all', config, logger: silent }).done).status).toBe('completed');
    const connection = driver.opened[0]!.options.connection as Record<string, unknown>;
    expect(connection).toEqual({
      application_name: 'breeze-policy-predicates',
      statement_timeout: '0',
      client_min_messages: 'notice',
      tcp_keepalives_idle: '30',
      tcp_keepalives_interval: '10',
      tcp_keepalives_count: '3',
      client_connection_check_interval: '5s',
      // A marker no pooler tracks: the session check sees it only on a backend that got this startup packet.
      'breeze_policy_pass.session': 'on',
    });
    // postgres.js leaves falsy values out of the startup packet, so 0 must be the string '0'.
    for (const value of Object.values(connection)) {
      expect(typeof value).toBe('string');
      expect(value).not.toBe('');
    }
    expect(driver.opened[0]!.texts.filter((t) => /^\s*(SET|RESET)\b/i.test(t))).toEqual([]);
  });

  it('a session that closes after the lock: no SET, no CALL, no unlock on a new session', async () => {
    driver.closeAfter = 'pg_try_advisory_lock';
    const o = await startPolicyPredicatePass({ role: 'all', config, logger: silent }).done;
    expect(o).toMatchObject({ status: 'failed', stage: 'affinity' });
    const texts = driver.opened[0]!.texts;
    expect(texts.at(-1)).toContain('pg_try_advisory_lock');
    expect(texts.some((t) => t.startsWith('SET ') || t.startsWith('CALL ') || t.includes('advisory_unlock'))).toBe(false);
  });

  it('a session that closes just before the CALL: no CALL', async () => {
    // The list read is the last statement before the CALL.
    driver.closeAfter = 'cardinality';
    const o = await startPolicyPredicatePass({ role: 'all', config, logger: silent }).done;
    expect(o).toMatchObject({ status: 'failed', stage: 'call' });
    expect(driver.opened[0]!.texts.some((t) => t.startsWith('CALL '))).toBe(false);
  });

  it('the terminate connection is short-lived and bounded on the server', async () => {
    driver.terminateHangs = true;
    let hang: () => void = () => {};
    // A CALL that never settles: the stop path must reach the terminate step.
    const h = startPolicyPredicatePass({
      role: 'all', config, logger: silent, stopWaitMs: 20,
      connect: (url, onNotice) => ({
        query: async (text: string) => {
          if (text.includes('transaction_isolation')) return [SESSION] as never;
          if (text.includes('pg_try_advisory_lock')) return [{ locked: true }] as never;
          if (text.includes('pg_locks')) return [{ pid: 7, holds: true }] as never;
          if (text.includes('to_regprocedure')) return [{ converge: true, list: true, remaining: true }] as never;
          if (text.includes('cardinality')) return [{ n: 3 }] as never;
          return [] as never;
        },
        call: () => ({ result: new Promise<void>((_r, reject) => { hang = () => reject(new Error('ended')); }), cancel: () => {} }),
        end: async () => { hang(); },
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    await h.stop();
    expect(Date.now() - t0).toBeLessThan(1_000);
    const terminator = driver.opened.find((o) => o.texts.some((t) => t.includes('pg_terminate_backend')));
    expect(terminator).toBeDefined();
    expect(terminator!.options).toMatchObject({
      max: 1, connect_timeout: 2, connection: { application_name: 'breeze-policy-predicates-stop', statement_timeout: 2000 },
    });
    // The backend is identified by pid, start time and database, never by a name the URL can override.
    const text = terminator!.texts.join(' ');
    expect(text).toMatch(/pid = \?/);
    expect(text).toMatch(/backend_start/);
    expect(text).toMatch(/datname = \?/);
    expect(text).not.toMatch(/application_name/);
    expect(terminator!.values).toEqual([7, '1765600000123456', 'breeze']);
  });

  it('a failed pass reports once to the error tracker: stage and SQLSTATE, no driver message', async () => {
    driver.closeAfter = 'pg_try_advisory_lock';
    const o = await startPolicyPredicatePass({ role: 'all', config, logger: silent }).done;
    expect(o).toMatchObject({ status: 'failed', stage: 'affinity', sqlstate: '08006' });
    expect(tracker.captured).toHaveLength(1);
    const [error, context, tags, options] = tracker.captured[0]!;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('start-up policy pass failed at stage affinity');
    expect((error as Error & { code?: string }).code).toBe('08006');
    expect((error as Error).message).not.toContain('db.invalid');
    expect(context).toBeUndefined();
    expect(tags).toEqual({ policy_pass_stage: 'affinity' });
    expect(options).toEqual({ fingerprint: ['policy-predicate-pass', 'affinity', '08006'] });
  });

  it('a pass that completes reports nothing to the error tracker', async () => {
    expect((await startPolicyPredicatePass({ role: 'all', config, logger: silent }).done).status).toBe('completed');
    expect(tracker.captured).toEqual([]);
  });

  it('the stage tag survives the error tracker scrubber', async () => {
    const actual = await vi.importActual<typeof import('../services/sentry')>('../services/sentry');
    const event = actual.scrubEvent({ tags: { policy_pass_stage: 'call', unlisted: 'x' } });
    expect(event.tags).toEqual({ policy_pass_stage: 'call' });
  });
});
