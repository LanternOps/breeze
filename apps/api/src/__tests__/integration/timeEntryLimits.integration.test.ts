/**
 * The limits on a time entry against real Postgres, as breeze_app: at most 24
 * hours for what is entered, no limit for what the clock says. An invoice bills
 * these minutes, so a mistyped year must not get in; and an entry that is
 * longer already (a timer nobody stopped) must never get stuck.
 */
import './setup';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../services/timeEntryEvents', () => ({ emitTimeEntryEvent: vi.fn().mockResolvedValue(undefined) }));

import { eq } from 'drizzle-orm';
import { updateTimeEntrySchema } from '@breeze/shared';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import { tickets, timeEntries } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { aiTools } from '../../services/aiTools';
import {
  approveTimeEntries, createTimeEntry, getRunningTimer, startTimer, stopTimer, updateTimeEntry, type TimeEntryActor,
} from '../../services/timeEntryService';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const HOUR = 3_600_000;
const hoursAgo = (h: number) => new Date(Date.now() - h * HOUR);
const testDb = () => getTestDb() as any;

async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const tech = await createUser({ partnerId: partner.id, orgId: null, email: `limits-${Math.random().toString(36).slice(2, 10)}@example.test` });
  const ctx: DbAccessContext = {
    scope: 'partner', orgId: null, accessibleOrgIds: [org.id], accessiblePartnerIds: [partner.id], userId: tech.id,
  };
  const actor: TimeEntryActor = {
    userId: tech.id, partnerId: partner.id, manageAll: false, manageBilling: true, accessibleOrgIds: [org.id],
  };
  const seed = async (startedAt: Date, endedAt: Date | null, more: Record<string, unknown> = {}): Promise<string> => {
    const [row] = await testDb().insert(timeEntries).values({
      partnerId: partner.id, userId: tech.id, startedAt, endedAt, isBillable: true,
      durationMinutes: endedAt && Math.round((endedAt.getTime() - startedAt.getTime()) / 60_000), ...more,
    }).returning();
    return row.id;
  };
  const row = async (id: string) => (await testDb().select().from(timeEntries).where(eq(timeEntries.id, id)))[0];
  /** What a phone does with a stop it could not deliver: the body goes through the route's validator. */
  const replayStop = (id: string, endedAt: Date) => withDbAccessContext(ctx, () =>
    updateTimeEntry(id, updateTimeEntrySchema.parse({ endedAt: endedAt.toISOString() }), actor));
  const rows = () => testDb().select().from(timeEntries).where(eq(timeEntries.userId, tech.id));
  return { partner, org, tech, ctx, actor, seed, row, rows, replayStop };
}

describe('a new entry', () => {
  it('holds 24 hours, one second more is refused and writes nothing', async () => {
    const f = await fixture();
    const startedAt = new Date('2026-06-11T09:00:00+02:00');
    const entry = await withDbAccessContext(f.ctx, () =>
      createTimeEntry({ startedAt, endedAt: new Date('2026-06-12T02:00:00-05:00') }, f.actor));
    expect(entry.durationMinutes).toBe(1440);
    await expect(withDbAccessContext(f.ctx, () =>
      createTimeEntry({ startedAt, endedAt: new Date('2026-06-12T02:00:01-05:00') }, f.actor)))
      .rejects.toMatchObject({ status: 400, code: 'TIME_ENTRY_TOO_LONG' });
    expect(await f.rows()).toHaveLength(1);
  });

  it('from the assistant has the same limits, and it gets the reason to pass on', async () => {
    const f = await fixture();
    const auth = {
      scope: 'partner', partnerId: f.partner.id, orgId: null, accessibleOrgIds: [f.org.id],
      user: { id: f.tech.id, name: 'Tech', email: 'tech@example.test', isPlatformAdmin: false },
      canAccessOrg: () => true, orgCondition: () => undefined,
    } as unknown as AuthContext;
    const log = async (startedAt: string, endedAt: string) => JSON.parse(await withDbAccessContext(f.ctx, () =>
      aiTools.get('manage_tickets')!.handler({ action: 'log_time_entry', startedAt, endedAt }, auth)));

    expect(await log('2016-06-11T09:00:00Z', '2026-06-11T10:00:00Z')).toEqual({ error: 'A time entry can be at most 24 hours long' });
    expect(await log('2999-06-11T09:00:00Z', '2999-06-11T10:00:00Z')).toEqual({ error: 'startedAt cannot be in the future' });
    expect(await log('this morning', '2026-06-11T10:00:00Z')).toEqual({ error: 'startedAt must be a valid date' });
    expect(await f.rows()).toHaveLength(0);
    expect(await log('2026-06-11T09:00:00Z', '2026-06-11T10:00:00Z')).not.toHaveProperty('error');
    expect(await f.rows()).toHaveLength(1);
  });
});

describe('a timer that ran for more than 24 hours', () => {
  it('stops, with the hours it ran', async () => {
    const f = await fixture();
    const id = await f.seed(hoursAgo(55), null);
    await withDbAccessContext(f.ctx, () => stopTimer({}, f.actor));
    expect((await f.row(id)).durationMinutes).toBe(3300);
  });

  it('is stopped by the start of a new timer', async () => {
    const f = await fixture();
    const old = await f.seed(hoursAgo(55), null);
    const next = await withDbAccessContext(f.ctx, () => startTimer({ description: 'next' }, f.actor));
    expect((await f.row(old)).durationMinutes).toBe(3300);
    expect((await withDbAccessContext(f.ctx, () => getRunningTimer(f.tech.id)))?.id).toBe(next.id);
  });

  it('takes the stop a phone sends hours later, for a start months ago', async () => {
    const f = await fixture();
    const startedAt = hoursAgo(2000);
    const id = await f.seed(startedAt, null);
    const endedAt = hoursAgo(30);
    await f.replayStop(id, endedAt);
    expect(await f.row(id)).toMatchObject({ endedAt, durationMinutes: 1970 * 60 });
  });

  it('takes the same stop again when the phone got no answer', async () => {
    const f = await fixture();
    const id = await f.seed(hoursAgo(55), null);
    const endedAt = hoursAgo(3);
    await f.replayStop(id, endedAt);
    await f.replayStop(id, endedAt);
    expect(await f.row(id)).toMatchObject({ endedAt, durationMinutes: 52 * 60 });
  });

  it('takes the phone\'s own time after the server recorded the stop, with clocks that differ', async () => {
    const f = await fixture();
    const id = await f.seed(hoursAgo(55), null);
    await withDbAccessContext(f.ctx, () => stopTimer({}, f.actor));
    const ahead = new Date(Date.now() + 2 * 60_000);
    await f.replayStop(id, ahead);
    expect((await f.row(id)).endedAt).toEqual(ahead);
  });

  it('refuses an end after now with 400 and stays as it is, so it can still be stopped', async () => {
    const f = await fixture();
    const id = await f.seed(hoursAgo(55), null);
    await expect(f.replayStop(id, hoursAgo(-10))).rejects.toMatchObject({
      status: 400, code: 'TIME_ENTRY_ONLY_SHORTER',
      message: 'This timer has run for more than 24 hours. Its end cannot be later than now',
    });
    expect((await f.row(id)).endedAt).toBeNull();
    await withDbAccessContext(f.ctx, () => stopTimer({}, f.actor));
    expect((await f.row(id)).endedAt).not.toBeNull();
  });
});

describe('an entry that is longer than 24 hours already', () => {
  it('keeps every other edit and its approval', async () => {
    const f = await fixture();
    const id = await f.seed(hoursAgo(100), hoursAgo(20));
    const [ticket] = await testDb().insert(tickets).values({
      orgId: f.org.id, partnerId: f.partner.id, ticketNumber: `LIM-${Math.random().toString(36).slice(2, 8)}`,
      subject: 'Server migration', source: 'manual', priority: 'normal',
    }).returning();
    const edit = (input: Parameters<typeof updateTimeEntry>[1]) =>
      withDbAccessContext(f.ctx, () => updateTimeEntry(id, input, f.actor));

    await edit({ description: 'left the timer on' });
    await edit({ ticketId: ticket.id });
    await edit({ billingStatus: 'no_charge' });
    const admin = { ...f.actor, manageAll: true };
    expect(await withDbAccessContext(f.ctx, () => approveTimeEntries([id], true, admin))).toMatchObject({ updated: 1 });
    expect(await f.row(id)).toMatchObject({
      description: 'left the timer on', ticketId: ticket.id, billingStatus: 'no_charge', isApproved: true, durationMinutes: 4800,
    });
  });

  it('can be corrected to less, and never grows', async () => {
    const f = await fixture();
    const startedAt = hoursAgo(100);
    const id = await f.seed(startedAt, hoursAgo(20));
    const edit = (input: Parameters<typeof updateTimeEntry>[1]) =>
      withDbAccessContext(f.ctx, () => updateTimeEntry(id, input, f.actor));

    await expect(edit({ endedAt: hoursAgo(10) })).rejects.toMatchObject({ status: 400, code: 'TIME_ENTRY_ONLY_SHORTER' });
    await edit({ endedAt: new Date(startedAt.getTime() + 30 * HOUR) });
    expect((await f.row(id)).durationMinutes).toBe(1800);
    await edit({ endedAt: new Date(startedAt.getTime() + 24 * HOUR) });
    expect((await f.row(id)).durationMinutes).toBe(1440);
    // Within the limit now, so the limit holds from here on.
    await expect(edit({ endedAt: new Date(startedAt.getTime() + 24 * HOUR + 1000) }))
      .rejects.toMatchObject({ status: 400, code: 'TIME_ENTRY_TOO_LONG' });
    expect((await f.row(id)).durationMinutes).toBe(1440);
  });
});
