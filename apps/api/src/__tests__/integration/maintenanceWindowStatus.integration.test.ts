/**
 * Nothing writes a standalone window's status when its time is over, so what
 * reads it decides: the lists, the calendar and `/active`, on real rows.
 */
import './setup';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import { maintenanceOccurrences, maintenanceWindows } from '../../db/schema';
import { maintenanceRoutes } from '../../routes/maintenance';
import { setupTestEnvironment, type TestEnvironment } from './db-utils';

const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.now() + hours * HOUR);

describe('the status of a standalone maintenance window', () => {
  const app = new Hono().route('/maintenance', maintenanceRoutes);
  let env: TestEnvironment;
  const ids: Record<string, string> = {};

  const get = async (path: string) => {
    const res = await app.request(`/maintenance${path}`, { headers: { Authorization: `Bearer ${env.token}` } });
    expect(res.status).toBe(200);
    return await res.json();
  };
  const names = (body: { data: Array<{ name?: string; window?: { name: string } }> }) =>
    body.data.map((row) => row.name ?? row.window!.name).sort();

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization' });
    const add = async (
      name: string,
      window: { start: number; end: number; status?: 'scheduled' | 'cancelled'; recurrence?: 'once' | 'daily' },
      occurrences: Array<{ start: number; end: number; status?: 'scheduled' | 'active' | 'cancelled' }>,
    ) => withSystemDbAccessContext(async () => {
      const [row] = await db.insert(maintenanceWindows).values({
        orgId: env.organization.id, name, startTime: at(window.start), endTime: at(window.end),
        recurrence: window.recurrence ?? 'once', targetType: 'all', status: window.status ?? 'scheduled',
      }).returning({ id: maintenanceWindows.id });
      ids[name] = row!.id;
      await db.insert(maintenanceOccurrences).values(occurrences.map((o) => ({
        windowId: row!.id, startTime: at(o.start), endTime: at(o.end), status: o.status ?? 'scheduled' as const,
      })));
    });
    await add('over', { start: -3, end: -2 }, [{ start: -3, end: -2 }]);
    await add('open', { start: -1, end: 1 }, [{ start: -1, end: 1 }]);
    await add('daily', { start: -25, end: -24, recurrence: 'daily' }, [{ start: -25, end: -24 }, { start: 23, end: 24 }]);
    await add('never-ended', { start: -3, end: -2 }, [{ start: -3, end: -2, status: 'active' }]);
    await add('cancelled', { start: -3, end: -2, status: 'cancelled' }, [{ start: -3, end: -2, status: 'cancelled' }]);
  });

  it('the list reads an ended window as completed, and its status filter says the same', async () => {
    const all = await get('/windows');
    expect(Object.fromEntries(all.data.map((w: { name: string; status: string }) => [w.name, w.status]))).toEqual({
      over: 'completed', open: 'scheduled', daily: 'scheduled', 'never-ended': 'completed', cancelled: 'cancelled',
    });
    expect(names(await get('/windows?status=scheduled'))).toEqual(['daily', 'open']);
    expect(names(await get('/windows?status=completed'))).toEqual(['never-ended', 'over']);
    expect(names(await get('/windows?status=cancelled'))).toEqual(['cancelled']);
    expect((await get(`/windows/${ids.over}`)).status).toBe('completed');
  });

  it('the calendar reads an ended occurrence as completed', async () => {
    expect(names(await get('/occurrences?status=scheduled'))).toEqual(['daily', 'open']);
    expect(names(await get('/occurrences?status=completed'))).toEqual(['daily', 'never-ended', 'over']);
    expect((await get(`/windows/${ids.daily}/occurrences`)).data.map((o: { status: string }) => o.status))
      .toEqual(['completed', 'scheduled']);
  });

  it('an occurrence that was started by hand is active only until its end', async () => {
    expect(names(await get('/active'))).toEqual(['open']);
  });
});
