/**
 * Bounded automatic statement preparation (#13913, feature #13883 W07).
 *
 * drizzle sends every unnamed query with `prepare: false`, so each
 * parameterised statement costs a Parse + Describe round trip and a fresh
 * plan. `patches/drizzle-orm@0.45.4.patch` lets the postgres-js session ask an
 * admission callback, at execution time, whether to send a query as a
 * server-prepared statement instead. This module is that callback.
 *
 * The rule: a SQL text is admitted once it has executed `minHits` times
 * (DB_AUTO_PREPARE_MIN_HITS, default 20), first come, until `maxStatements`
 * texts (DB_AUTO_PREPARE_MAX_STATEMENTS, default 120) have been admitted. An
 * admitted text is never un-admitted, so the number of named statements a
 * pooled connection can accumulate from this path is bounded by the cap.
 * postgres.js keys its statement cache by text AND parameter types, so one
 * admitted text can still own more than one statement per connection.
 *
 * The counting map stops adding keys at AUTO_PREPARE_CANDIDATE_CAP; an
 * admitted key leaves it, and once the statement cap is reached counting stops
 * and the map is dropped.
 *
 * Never admitted:
 *   - a zero-parameter statement: postgres.js sends those over the simple
 *     protocol, where a named statement does not exist;
 *   - anything executed before `startCounting()`. Boot runs migrations and
 *     seeds through the same pool, and those must not use up the cap;
 *   - a text executed inside `neverAutoPrepare(...)`. Its text is then denied
 *     for the life of the process, even where it was admitted earlier (that
 *     slot stays used). Use it where a generic plan cannot serve every bound
 *     value, e.g. a status that selects a partial index.
 *
 * DB_AUTO_PREPARE=off (the default) installs no callback, so drizzle's
 * behaviour is exactly the unpatched one. Environment is read once, at startup.
 *
 * Leaf module: no imports beyond node core, so `services/metricsRuntime.ts`
 * and the worker can read it without pulling in the db pool.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export type AutoPrepareMode = 'off' | 'on';

export interface AutoPrepareConfig {
  mode: AutoPrepareMode;
  minHits: number;
  maxStatements: number;
}

export const AUTO_PREPARE_DEFAULT_MIN_HITS = 20;
export const AUTO_PREPARE_DEFAULT_MAX_STATEMENTS = 120;
/** Distinct not-yet-admitted texts tracked at once. */
export const AUTO_PREPARE_CANDIDATE_CAP = 5_000;

type Warn = (message: string) => void;

function positiveInt(name: string, raw: string | undefined, fallback: number, warn: Warn): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (Number.isInteger(value) && value > 0) return value;
  warn(`[db-auto-prepare] ${name}=${JSON.stringify(raw)} is not a positive integer; using ${fallback}`);
  return fallback;
}

export function resolveAutoPrepareConfig(
  env: Record<string, string | undefined> = process.env,
  warn: Warn = (message) => console.warn(message),
): AutoPrepareConfig {
  const rawMode = (env.DB_AUTO_PREPARE ?? '').trim().toLowerCase();
  let mode: AutoPrepareMode = 'off';
  if (rawMode === 'on') mode = 'on';
  else if (rawMode !== '' && rawMode !== 'off') {
    warn(`[db-auto-prepare] DB_AUTO_PREPARE=${JSON.stringify(env.DB_AUTO_PREPARE)} is not off|on; using off`);
  }
  return {
    mode,
    minHits: positiveInt('DB_AUTO_PREPARE_MIN_HITS', env.DB_AUTO_PREPARE_MIN_HITS, AUTO_PREPARE_DEFAULT_MIN_HITS, warn),
    maxStatements: positiveInt(
      'DB_AUTO_PREPARE_MAX_STATEMENTS',
      env.DB_AUTO_PREPARE_MAX_STATEMENTS,
      AUTO_PREPARE_DEFAULT_MAX_STATEMENTS,
      warn,
    ),
  };
}

/**
 * 'never': neverAutoPrepare — no automatic preparation, and the text is denied.
 * 'uncounted': withoutAutoPrepareCounting — already-admitted texts still run
 * prepared, but nothing here counts toward (or wins) admission.
 */
const scopeStorage = new AsyncLocalStorage<'never' | 'uncounted'>();

/**
 * Runs `query` so that no statement it executes is automatically prepared, and
 * denies those SQL texts automatic preparation for the life of the process.
 * Accepts a drizzle builder (a lazy thenable) or a function returning one; the
 * builder must not have been awaited already.
 */
export function neverAutoPrepare<T>(query: PromiseLike<T> | (() => PromiseLike<T>)): Promise<T> {
  // A started Promise already ran (or is running) its query outside the scope:
  // accepting it would opt out nothing. A drizzle builder is a lazy thenable,
  // not a Promise; pass it, or a function that builds and returns it.
  if (query instanceof Promise) {
    return Promise.reject(new TypeError('neverAutoPrepare: pass a drizzle builder or a function, not a started Promise'));
  }
  return new Promise<T>((resolve, reject) => {
    scopeStorage.run('never', () => {
      try {
        const value: PromiseLike<T> | T = typeof query === 'function' ? query() : query;
        // `then` is called here, inside the scope: a drizzle builder executes
        // on `then`, and its execution inherits the opt-out from this frame.
        if (value !== null && typeof (value as PromiseLike<T>)?.then === 'function') {
          (value as PromiseLike<T>).then(resolve, reject);
        } else {
          resolve(value as T);
        }
      } catch (error) {
        reject(error);
      }
    });
  });
}

/**
 * Runs `fn` so that the statements it executes neither count toward admission
 * nor are admitted; texts admitted elsewhere still run prepared. For one-shot
 * boot work that loops one statement many times after counting has started
 * (the detached startup tasks in index.ts), which must not take slots from the
 * cap. A `neverAutoPrepare` scope inside or around it still wins.
 */
export function withoutAutoPrepareCounting<T>(fn: () => T): T {
  if (scopeStorage.getStore() === 'never') return fn();
  return scopeStorage.run('uncounted', fn);
}

export interface AutoPrepareSnapshot {
  counting: boolean;
  admitted: number;
  candidates: number;
  denied: number;
  maxStatements: number;
  statementCapReached: boolean;
  candidateCapReached: boolean;
  executionsTotal: number;
  preparedExecutionsTotal: number;
}

export interface AutoPrepareWindow {
  executions: number;
  preparedExecutions: number;
}

export interface AutoPrepareAdmission {
  readonly config: AutoPrepareConfig;
  /** What the drizzle driver receives: `undefined` when the flag is off. */
  readonly callback: ((query: string, params: unknown[]) => boolean) | undefined;
  admit(query: string, params: unknown[]): boolean;
  startCounting(): void;
  snapshot(): AutoPrepareSnapshot;
  /** Executions since the previous call (the log line's window). */
  takeWindow(): AutoPrepareWindow;
}

export function createAutoPrepareAdmission(config: AutoPrepareConfig): AutoPrepareAdmission {
  const { minHits, maxStatements } = config;
  let counting = false;
  let candidates: Map<string, number> | null = new Map();
  const admitted = new Set<string>();
  const denied = new Set<string>();
  let executionsTotal = 0;
  let preparedTotal = 0;
  let windowExecutions = 0;
  let windowPrepared = 0;

  function admit(query: string, params: unknown[]): boolean {
    executionsTotal += 1;
    windowExecutions += 1;
    if (!counting || params.length === 0) return false;
    const scope = scopeStorage.getStore();
    if (scope === 'never') {
      // Bounded like the counting map; a full deny set still refuses this
      // execution, it just stops remembering new texts.
      if (denied.size < AUTO_PREPARE_CANDIDATE_CAP) denied.add(query);
      return false;
    }
    if (denied.size > 0 && denied.has(query)) return false;
    if (admitted.has(query)) {
      preparedTotal += 1;
      windowPrepared += 1;
      return true;
    }
    if (candidates === null || scope === 'uncounted') return false; // cap reached, or boot work
    const hits = (candidates.get(query) ?? 0) + 1;
    if (hits < minHits) {
      if (hits > 1 || candidates.size < AUTO_PREPARE_CANDIDATE_CAP) candidates.set(query, hits);
      return false;
    }
    candidates.delete(query);
    admitted.add(query);
    if (admitted.size >= maxStatements) candidates = null;
    preparedTotal += 1;
    windowPrepared += 1;
    return true;
  }

  // What drizzle calls on every unnamed execution. A throw here would fail the
  // query it was asked about; degrade to unprepared instead (warned once).
  let callbackFaultReported = false;
  function safeAdmit(query: string, params: unknown[]): boolean {
    try {
      return admit(query, params);
    } catch (error) {
      if (!callbackFaultReported) {
        callbackFaultReported = true;
        console.error('[db-auto-prepare] admission callback threw; executing unprepared', error);
      }
      return false;
    }
  }

  return {
    config,
    callback: config.mode === 'on' ? safeAdmit : undefined,
    admit,
    startCounting() {
      counting = true;
    },
    snapshot() {
      return {
        counting,
        admitted: admitted.size,
        candidates: candidates?.size ?? 0,
        denied: denied.size,
        maxStatements,
        statementCapReached: admitted.size >= maxStatements,
        candidateCapReached: (candidates?.size ?? 0) >= AUTO_PREPARE_CANDIDATE_CAP,
        executionsTotal,
        preparedExecutionsTotal: preparedTotal,
      };
    },
    takeWindow() {
      const window = { executions: windowExecutions, preparedExecutions: windowPrepared };
      windowExecutions = 0;
      windowPrepared = 0;
      return window;
    },
  };
}

export function formatAutoPrepareLogLine(snapshot: AutoPrepareSnapshot, window: AutoPrepareWindow): string {
  return `[db-auto-prepare] ${JSON.stringify({
    admitted: snapshot.admitted,
    maxStatements: snapshot.maxStatements,
    candidates: snapshot.candidates,
    denied: snapshot.denied,
    statementCapReached: snapshot.statementCapReached,
    candidateCapReached: snapshot.candidateCapReached,
    executions: window.executions,
    preparedExecutions: window.preparedExecutions,
    preparedShare: window.executions === 0 ? 0 : Number((window.preparedExecutions / window.executions).toFixed(4)),
  })}`;
}

// ── Process-wide instance ───────────────────────────────────────────────────
// db/index.ts creates it once (and passes its callback to drizzle); the boot
// sequence calls startAutoPrepareCounting(); metrics read the snapshot.

let processAdmission: AutoPrepareAdmission | null = null;
let logTimer: ReturnType<typeof setInterval> | null = null;
export const AUTO_PREPARE_LOG_INTERVAL_MS = 60_000;

export function installProcessAutoPrepareAdmission(config: AutoPrepareConfig): AutoPrepareAdmission {
  processAdmission = createAutoPrepareAdmission(config);
  return processAdmission;
}

export function getProcessAutoPrepareAdmission(): AutoPrepareAdmission | null {
  return processAdmission;
}

/**
 * Called by the API and the worker once startup migrations and seeding are
 * done. A no-op when the flag is off. Starts the once-a-minute log line.
 */
export function startAutoPrepareCounting(log: (line: string) => void = (line) => console.log(line)): void {
  const admission = processAdmission;
  if (!admission || admission.callback === undefined) return;
  admission.startCounting();
  if (logTimer) return;
  admission.takeWindow();
  log(
    `[db-auto-prepare] counting started (minHits=${admission.config.minHits}, `
      + `maxStatements=${admission.config.maxStatements})`,
  );
  logTimer = setInterval(() => {
    log(formatAutoPrepareLogLine(admission.snapshot(), admission.takeWindow()));
  }, AUTO_PREPARE_LOG_INTERVAL_MS);
  logTimer.unref?.();
}

export function stopAutoPrepareLog(): void {
  if (logTimer) clearInterval(logTimer);
  logTimer = null;
}
