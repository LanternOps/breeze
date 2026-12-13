/**
 * The default postgres.js connection of the start-up policy pass, with the
 * driver mocked: once the driver reports the session closed, nothing more is
 * sent on it, because postgres.js would silently open a new session that does
 * not hold the advisory lock.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Opened {
  options: Record<string, unknown>;
  texts: string[];
}

const driver = vi.hoisted(() => ({
  opened: [] as Opened[],
  closeAfter: null as string | null,
  terminateHangs: false,
}));

vi.mock('postgres', () => {
  const answer = (text: string): Array<Record<string, unknown>> => {
    if (text.includes('transaction_isolation')) return [{ ro: 'off', iso: 'read committed', pid: 7 }];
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
    const sql = (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      opened.texts.push(text);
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
});

describe('start-up policy pass: default connection', () => {
  it('opens one dedicated, session-affine connection with notices on', async () => {
    expect((await startPolicyPredicatePass({ role: 'all', config, logger: silent }).done).status).toBe('completed');
    expect(driver.opened).toHaveLength(1);
    expect(driver.opened[0]!.options).toMatchObject({
      max: 1, max_lifetime: 0, idle_timeout: 0, connect_timeout: 10, prepare: false,
      connection: { application_name: 'breeze-policy-predicates' },
    });
    expect(typeof driver.opened[0]!.options.onnotice).toBe('function');
    expect(typeof driver.opened[0]!.options.onclose).toBe('function');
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
    driver.closeAfter = 'SET statement_timeout = 0';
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
          if (text.includes('transaction_isolation')) return [{ ro: 'off', iso: 'read committed', pid: 7 }] as never;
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
    expect(terminator!.texts.join(' ')).toMatch(/application_name = \?/);
  });
});
