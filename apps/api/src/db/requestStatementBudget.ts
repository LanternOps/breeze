/**
 * The default per-statement limit of the user-facing request that started the
 * current async work, so database contexts the request opens for itself carry
 * it too.
 *
 * The user-facing auth middlewares enter it (with
 * `getDbRequestStatementTimeoutMs()` from `./requestStatementTimeout`) around
 * the authenticated part of the request, on both of their branches: the
 * request-long transaction and the routes that manage their own database
 * context. The two openers of a fresh transaction in `./index`
 * (`withDbAccessContext` and `withArchivedOrgReadContext`) read it when they
 * open a NEW non-system transaction and no explicit `statementTimeoutMs` was
 * passed, so a statement that runs or waits on a lock longer than the limit
 * is cancelled and the request stops holding a pooled connection.
 *
 * What does NOT carry it:
 * - device and helper check-ins (their middlewares never enter it) and
 *   background jobs (nothing enters it);
 * - system-scope transactions a request opens beside its own transaction
 *   without an explicit limit (the request-long transaction carries the limit
 *   explicitly, whatever its scope);
 * - work deferred with `runAfterDbContextExit` / `runAfterDbContextCommit`
 *   (`./index` exits the store when that work starts);
 * - work started through `runDetachedFromRequest`, such as the AI chat turn
 *   processor and its tool calls, which outlive the request that started them.
 *
 * `runOutsideDbContext` deliberately leaves the store as it is: it is used both
 * to escalate inside a request (which must keep the request's limit) and to
 * detach work; detaching work also needs `runDetachedFromRequest`.
 *
 * Dependency-light on purpose: it imports nothing from `./index` and is not
 * re-exported by it, because many test files replace `../db` wholesale while
 * running the real middlewares and services that use this module.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

interface RequestStatementBudget {
  readonly ms: number;
}

const requestStatementBudgetStorage = new AsyncLocalStorage<RequestStatementBudget>();

/**
 * Runs `fn` as part of a user-facing request whose default per-statement limit
 * is `ms` (`0` = off). Every fresh non-system transaction opened inside it,
 * however deeply, carries the limit unless the opener passes its own.
 */
export function runWithRequestStatementBudget<T>(ms: number, fn: () => T): T {
  return requestStatementBudgetStorage.run({ ms }, fn);
}

/** The current request's default per-statement limit in ms, or `undefined` outside a user-facing request. */
export function getRequestStatementBudgetMs(): number | undefined {
  return requestStatementBudgetStorage.getStore()?.ms;
}

/**
 * Runs `fn`, and everything it schedules (promises, timers, listeners), with no
 * request statement budget. For work started during a request that is
 * independent of its response and may outlive it.
 */
export function runDetachedFromRequest<T>(fn: () => T): T {
  return requestStatementBudgetStorage.exit(fn);
}
