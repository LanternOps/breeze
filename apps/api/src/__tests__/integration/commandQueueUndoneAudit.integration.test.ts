/**
 * The audit entry and the dispatch count of a command that is queued inside a
 * transaction with `auditAfterCommit`: they are written after the commit, and
 * only for a command that exists then. A savepoint that rolls back takes its
 * command with it, although the transaction around it commits.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/commandQueueUndoneAudit.integration.test.ts
 */
import './setup';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const counted = vi.hoisted(() => ({ types: [] as string[] }));
vi.mock('../../services/anomalyMetrics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/anomalyMetrics')>();
  return {
    ...actual,
    recordCommandDispatch: (...args: Parameters<typeof actual.recordCommandDispatch>) => {
      counted.types.push(args[0]);
      return actual.recordCommandDispatch(...args);
    },
  };
});

import { withDbTransaction, withSystemDbAccessContext } from '../../db';
import { auditLogs, deviceCommands } from '../../db/schema';
import { queueCommand } from '../../services/commandQueue';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
let deviceId: string;

beforeEach(async () => {
  counted.types = [];
  if (!process.env.DATABASE_URL) return;
  const orgId = (await createOrganization({ partnerId: (await createPartner()).id })).id;
  deviceId = (await createDevice({ orgId, siteId: (await createSite({ orgId })).id })).id;
});

/** Two audited types, so that the count says which command it was for. */
const queue = (type: 'software_install' | 'software_update') =>
  queueCommand(deviceId, type, {}, undefined, { auditAfterCommit: true });
const entries = async () => (await getTestDb().select({ action: auditLogs.action, details: auditLogs.details }).from(auditLogs)
  .where(eq(auditLogs.resourceId, deviceId))).map(({ action, details }) => ({ action, commandId: (details as { commandId: string }).commandId }));
const entryOf = (command: { id: string; type: string }) => ({ action: `agent.command.${command.type}`, commandId: command.id });
/** The commands that exist are the ones with one entry and one count each. */
async function expectWritten(commands: Array<{ id: string; type: string }>) {
  const wanted = commands.map(entryOf);
  await expect.poll(async () => (await entries()).filter((entry) => wanted.some((one) => one.commandId === entry.commandId)).length,
    { timeout: 5_000 }).toBe(wanted.length);
  // An entry for an undone command would have been started before the last one here.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const byId = (a: { commandId: string }, b: { commandId: string }) => a.commandId.localeCompare(b.commandId);
  expect((await entries()).sort(byId)).toEqual([...wanted].sort(byId));
  expect([...counted.types].sort()).toEqual(commands.map((command) => command.type).sort());
  expect((await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands)).map(({ id }) => id).sort())
    .toEqual(commands.map(({ id }) => id).sort());
}
const undone = (work: () => Promise<unknown>) =>
  expect(withDbTransaction(async () => { await work(); throw new Error('undone'); })).rejects.toThrow('undone');

describe('the audit entry and the count of a command', () => {
  runDb('none for a command in a savepoint that rolled back, one for its sibling', async () => {
    const kept = await withSystemDbAccessContext(async () => {
      await undone(() => queue('software_install'));
      return withDbTransaction(() => queue('software_update'));
    });
    await expectWritten([kept]);
  });

  runDb('none when a savepoint around the released one rolled back', async () => {
    const kept = await withSystemDbAccessContext(async () => {
      await undone(() => withDbTransaction(() => queue('software_install')));
      return queue('software_update');
    });
    await expectWritten([kept]);
  });

  runDb('one each in a released savepoint and in the transaction itself', async () => {
    const both = await withSystemDbAccessContext(async () => [
      await withDbTransaction(() => queue('software_install')), await queue('software_update'),
    ]);
    await expectWritten(both);
  });

  runDb('one without a transaction', async () => {
    await expectWritten([await queue('software_install')]);
  });
});
