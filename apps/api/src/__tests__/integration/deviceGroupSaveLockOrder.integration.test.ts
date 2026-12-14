/**
 * Device group save path: a save that re-evaluates referencing groups and a
 * membership writer running at the same time both commit, against real
 * Postgres as `breeze_app`.
 *
 * A save locks the saved group and its referencing groups, then takes the
 * organization's membership export lock to evaluate them. A membership writer
 * (a pin, an add-members call) takes the export lock first and then inserts a
 * membership row, whose foreign key check needs a key-share lock on the group
 * row. The save's row locks must not block that key-share lock.
 *
 * The interleaving is scripted: the writer takes the export lock and waits;
 * the save then locks its rows and asks for the export lock; the writer goes
 * on to its insert. Several rounds per writer.
 */
import './setup';

import { describe, expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import { sites } from '../../db/schema';
import {
  HAS_DB, WEB_RULE, WINDOWS_RULE, call, confirmReview, groupRow, memberOf, members, seedDevice, setup, sorted, unique, type Fixture,
} from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

/** Scripts the order in which two requests take the membership export lock. */
const script = vi.hoisted(() => ({
  armed: false,
  calls: 0,
  writerHolds: () => {},
  releaseWriter: () => {},
}));

vi.mock('../../services/deviceGroupOwnership', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceGroupOwnership')>();
  return {
    ...actual,
    acquireMembershipExportOrgLock: async (...args: Parameters<typeof actual.acquireMembershipExportOrgLock>) => {
      if (!script.armed) return actual.acquireMembershipExportOrgLock(...args);
      script.calls += 1;
      if (script.calls === 1) {
        // The writer: hold the export lock until the save holds its row locks.
        await actual.acquireMembershipExportOrgLock(...args);
        const released = new Promise<void>((resolve) => { script.releaseWriter = resolve; });
        script.writerHolds();
        await released;
        return;
      }
      // The save, holding its row locks: let the writer go on, then wait here.
      script.armed = false;
      script.releaseWriter();
      return actual.acquireMembershipExportOrgLock(...args);
    },
  };
});

/** Runs `writer` and `save` with the scripted lock order; returns both responses. */
async function race(
  writer: () => Promise<{ status: number; body: any }>,
  save: () => Promise<{ status: number; body: any }>,
) {
  script.calls = 0;
  const holds = new Promise<void>((resolve) => { script.writerHolds = resolve; });
  script.armed = true;
  const writing = writer();
  await holds;
  const saving = save().finally(() => {
    // A save that never asks for the export lock must not leave the writer waiting.
    script.armed = false;
    script.releaseWriter();
  });
  const [written, saved] = await Promise.all([writing, saving]);
  // The interleaving happened: the save asked for the export lock while the
  // writer held it.
  expect(script.calls).toBe(2);
  return { written, saved };
}

function expectBothCommitted(written: { status: number; body: any }, saved: { status: number; body: any }) {
  expect(written.status, JSON.stringify(written.body)).toBeLessThan(300);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}

async function dynamicGroup(f: Fixture, rule: unknown): Promise<string> {
  const res = await call(f, 'POST', '/groups', { name: unique('g'), type: 'dynamic', filterConditions: rule });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

describe('device group save: concurrent membership writers', () => {
  runDb('a save of a referenced group and a pin on the referencing group both commit', async () => {
    const f = await setup();
    for (let round = 0; round < 3; round++) {
      const child = await dynamicGroup(f, WEB_RULE);
      const referencing = await dynamicGroup(f, memberOf(child));
      expect(await members(referencing)).not.toContain(f.db1);
      // The hostname rule is reviewed and the OS rule is not: both groups leave review.
      const confirmReviewChange = await confirmReview([child, referencing], 'exit');

      const { written, saved } = await race(
        () => call(f, 'POST', `/groups/${referencing}/devices/${f.db1}/pin`),
        () => call(f, 'PATCH', `/groups/${child}`, { filterConditions: WINDOWS_RULE, confirmReviewChange }),
      );
      expectBothCommitted(written, saved);
      expect((await groupRow(child))!.filterConditions).toEqual(WINDOWS_RULE);
      expect(await members(referencing)).toEqual(await members(child));
      expect(await members(referencing)).toContain(f.db1);
    }
  }, 120_000);

  runDb('a save of a referenced group and an add-members call on it both commit', async () => {
    const f = await setup();
    const otherSite = await withSystemDbAccessContext(async () => {
      const [row] = await db.insert(sites).values({ orgId: f.env.organization.id, name: unique('other site') })
        .returning({ id: sites.id });
      return row!.id;
    });
    for (let round = 0; round < 3; round++) {
      const created = await call(f, 'POST', '/groups', { name: unique('static'), type: 'static' });
      expect(created.status).toBe(201);
      const child = created.body.data.id as string;
      // A member in another site, so moving the group to the fixture's site
      // removes it: the save then takes the export lock while holding its rows.
      const elsewhere = await seedDevice(f.env.organization.id, otherSite, unique('far'));
      expect((await call(f, 'POST', `/groups/${child}/devices`, { deviceIds: [f.web1, elsewhere] })).status).toBeLessThan(300);
      const referencing = await dynamicGroup(f, memberOf(child));

      const { written, saved } = await race(
        () => call(f, 'POST', `/groups/${child}/devices`, { deviceIds: [f.db1] }),
        () => call(f, 'PATCH', `/groups/${child}`, { siteId: f.env.site.id }),
      );
      expectBothCommitted(written, saved);
      expect((await groupRow(child))!.siteId).toBe(f.env.site.id);
      expect(await members(child)).toEqual(sorted([f.web1, f.db1]));
      expect(await members(referencing)).toEqual(await members(child));
    }
  }, 120_000);
});
