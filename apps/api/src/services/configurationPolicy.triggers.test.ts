import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A config-policy automation item stores a trigger list (#13837, contract C9).
 * A save deletes and re-inserts the item's rows, and with them its trigger
 * rows; each trigger's key travels in the settings (`triggers[].id`), so the
 * re-inserted trigger row keeps it. In this release an item holds at most one
 * trigger, and the legacy single-trigger fields are still written from it
 * (the worker reads them until a later release).
 */

vi.mock('./automationReferenceAuthorization', () => ({
  AutomationReferenceAuthorizationError: class AutomationReferenceAuthorizationError extends Error {},
  resolveOwnedAutomationReferences: vi.fn(),
}));

vi.mock('./automationRuntime', () => ({
  normalizeAutomationActions: vi.fn((actions: unknown) => (Array.isArray(actions) ? actions : [])),
  resolveAutomationReferencesForOwner: vi.fn(),
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
  },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runAfterDbContextExit: vi.fn(),
}));

import { addFeatureLink, featureLinkSettingsWritable, listFeatureLinks, updateFeatureLink } from './configurationPolicy';
import { AutomationTriggerError } from './configPolicyAutomationTriggers';
import { configPolicyAutomations, configPolicyAutomationTriggers, configPolicyFeatureLinks } from '../db/schema';
import { db } from '../db';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ITEM = '11111111-1111-4111-8111-111111111111';
const T1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FOREIGN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

type Item = Record<string, unknown>;

function selectRows(rows: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => {
    const result: any = Promise.resolve(rows);
    result.limit = vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) }));
    result.orderBy = vi.fn(() => Promise.resolve(rows));
    return result;
  });
  return chain;
}

/** One live item as the update reads it: the item row joined to its trigger rows (none: all trigger fields null). */
type LiveJoinRow = {
  itemKey: string;
  name: string;
  triggerType: string;
  cronExpression: string | null;
  timezone: string | null;
  eventType: string | null;
  quietPeriodMinutes: number;
  triggerKey: string | null;
  triggerKind: string | null;
  triggerCron: string | null;
  triggerTimezone: string | null;
  triggerEventType: string | null;
  triggerSortOrder: number | null;
};

function liveSchedule(extra: Partial<LiveJoinRow> = {}): LiveJoinRow {
  return {
    itemKey: ITEM,
    name: 'Nightly',
    triggerType: 'schedule',
    cronExpression: '0 2 * * *',
    timezone: 'UTC',
    eventType: null,
    quietPeriodMinutes: 60,
    triggerKey: T1,
    triggerKind: 'schedule',
    triggerCron: '0 2 * * *',
    triggerTimezone: 'UTC',
    triggerEventType: null,
    triggerSortOrder: 0,
    ...extra,
  };
}

interface Captured {
  automationRows: Item[];
  triggerRows: Item[];
  linkInserts: Item[];
  linkSets: Item[];
}

function captureTx(storedLink?: Item, liveRows: LiveJoinRow[] = []) {
  const captured: Captured = { automationRows: [], triggerRows: [], linkInserts: [], linkSets: [] };
  const tx: any = {
    select: vi.fn((fields?: Record<string, unknown>) => {
      if (fields && 'orgId' in fields) return selectRows([{ orgId: 'org-1', partnerId: null }]);
      if (fields && 'itemKey' in fields) return selectRows(liveRows);
      return selectRows(storedLink ? [storedLink] : []);
    }),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((value: unknown) => {
        if (table === configPolicyFeatureLinks) {
          captured.linkInserts.push(value as Item);
          return { onConflictDoNothing: () => ({ returning: () => Promise.resolve([{ id: 'link-1', ...(value as Item) }]) }) };
        }
        if (table === configPolicyAutomations) {
          const rows = value as Item[];
          captured.automationRows.push(...rows);
          const inserted = rows.map((row, i) => ({ id: `automation-${captured.automationRows.length - rows.length + i}`, itemKey: row.itemKey }));
          return Object.assign(Promise.resolve([]), { returning: vi.fn(() => Promise.resolve(inserted)) });
        }
        if (table === configPolicyAutomationTriggers) captured.triggerRows.push(...(value as Item[]));
        return Promise.resolve([]);
      }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((value: Item) => {
        captured.linkSets.push(value);
        return { where: () => ({ returning: () => Promise.resolve([{ id: 'link-1', ...storedLink, ...value }]) }) };
      }),
    })),
    delete: vi.fn(() => ({ where: vi.fn(() => Promise.resolve([])) })),
  };
  vi.mocked(db.transaction).mockImplementation(async (fn: any) => fn(tx));
  return captured;
}

const storedAutomationLink = {
  id: 'link-1',
  configPolicyId: 'policy-1',
  featureType: 'automation',
  featurePolicyId: null,
  inlineSettings: { items: [] },
};

/** A notify-only automation: no script or command, so no code authority is needed. */
function item(name: string, extra: Item = {}): Item {
  return { name, actions: [{ type: 'create_alert', severity: 'low', title: name }], ...extra };
}

function savedItems(captured: Captured): Item[] {
  const value = captured.linkSets[0] ?? captured.linkInserts[0]!;
  return (value.inlineSettings as { items: Item[] }).items;
}

async function refusal(promise: Promise<unknown>): Promise<AutomationTriggerError> {
  const error = await promise.then(() => null, (err: unknown) => err);
  expect(error).toBeInstanceOf(AutomationTriggerError);
  return error as AutomationTriggerError;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('config-policy automation trigger list: save path', () => {
  it('a save re-inserts trigger rows with the same trigger_key', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM,
        triggers: [{ id: T1.toUpperCase(), kind: 'schedule', cron: '0 3 * * *', timezone: 'Europe/Berlin' }],
      })] },
    }, 'policy-1');

    expect(captured.triggerRows).toEqual([expect.objectContaining({
      automationId: 'automation-0',
      featureLinkId: 'link-1',
      triggerKey: T1,
      kind: 'schedule',
      cronExpression: '0 3 * * *',
      timezone: 'Europe/Berlin',
      eventType: null,
      sortOrder: 0,
    })]);
    // The legacy columns are written from the first trigger.
    expect(captured.automationRows[0]).toMatchObject({
      triggerType: 'schedule', cronExpression: '0 3 * * *', timezone: 'Europe/Berlin', eventType: null, quietPeriodMinutes: 60,
    });
    expect(savedItems(captured)[0]).toMatchObject({
      itemKey: ITEM,
      triggerType: 'schedule',
      cronExpression: '0 3 * * *',
      triggers: [{ id: T1, kind: 'schedule', cron: '0 3 * * *', timezone: 'Europe/Berlin' }],
    });
  });

  it('legacy single-trigger input maps to a one-item list and writes the legacy columns', async () => {
    const captured = captureTx();
    await addFeatureLink('policy-1', 'automation', null, {
      items: [
        item('Nightly', { triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'America/Chicago' }),
        // A stale cron on an event item (the editor keeps it) is not a trigger.
        item('Online', { triggerType: 'event', eventType: 'device.online', cronExpression: '0 */6 * * *' }),
      ],
    });

    const [nightly, online] = captured.triggerRows;
    expect(captured.triggerRows).toHaveLength(2);
    expect(nightly).toMatchObject({ automationId: 'automation-0', kind: 'schedule', cronExpression: '0 2 * * *', timezone: 'America/Chicago', eventType: null });
    expect(online).toMatchObject({ automationId: 'automation-1', kind: 'event', cronExpression: null, timezone: null, eventType: 'device.online' });
    expect(nightly!.triggerKey).toMatch(UUID);
    expect(online!.triggerKey).toMatch(UUID);
    // Legacy columns exactly as sent, as before.
    expect(captured.automationRows.map((r) => [r.triggerType, r.cronExpression, r.timezone, r.eventType])).toEqual([
      ['schedule', '0 2 * * *', 'America/Chicago', null],
      ['event', '0 */6 * * *', 'UTC', 'device.online'],
    ]);
    expect(savedItems(captured).map((i) => i.triggers)).toEqual([
      [{ id: nightly!.triggerKey, kind: 'schedule', cron: '0 2 * * *', timezone: 'America/Chicago' }],
      [{ id: online!.triggerKey, kind: 'event', eventType: 'device.online' }],
    ]);
  });

  it('a legacy edit of an existing item keeps its trigger key (an editor that sends the stale list back)', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule()]);
    // The current editor spreads the item it read (triggers included) and
    // edits only the legacy fields.
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM,
        triggerType: 'schedule',
        cronExpression: '0 5 * * *',
        timezone: 'UTC',
        triggers: [{ id: T1, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
      })] },
    }, 'policy-1');

    expect(captured.triggerRows).toEqual([expect.objectContaining({ triggerKey: T1, cronExpression: '0 5 * * *' })]);
    expect(captured.automationRows[0]).toMatchObject({ cronExpression: '0 5 * * *' });
    expect(savedItems(captured)[0]!.triggers).toEqual([{ id: T1, kind: 'schedule', cron: '0 5 * * *', timezone: 'UTC' }]);
  });

  it('a list edit with unchanged legacy fields writes the list and the legacy columns from it', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM,
        triggerType: 'schedule',
        cronExpression: '0 2 * * *',
        timezone: 'UTC',
        triggers: [{ id: T1, kind: 'event', eventType: 'device.enrolled' }],
      })] },
    }, 'policy-1');

    expect(captured.triggerRows).toEqual([expect.objectContaining({ triggerKey: T1, kind: 'event', eventType: 'device.enrolled' })]);
    expect(captured.automationRows[0]).toMatchObject({ triggerType: 'event', cronExpression: null, timezone: 'UTC', eventType: 'device.enrolled' });
  });

  it('a legacy-only edit (no triggers key, as an older client sends) keeps the trigger key; a kind change mints one', async () => {
    let captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', { itemKey: ITEM, triggerType: 'schedule', cronExpression: '0 5 * * *' })] },
    }, 'policy-1');
    expect(captured.triggerRows).toEqual([expect.objectContaining({ triggerKey: T1, kind: 'schedule', cronExpression: '0 5 * * *' })]);
    expect(savedItems(captured)[0]!.triggers).toEqual([{ id: T1, kind: 'schedule', cron: '0 5 * * *', timezone: 'UTC' }]);

    captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', { itemKey: ITEM, triggerType: 'event', eventType: 'device.online' })] },
    }, 'policy-1');
    expect(captured.triggerRows).toHaveLength(1);
    expect(captured.triggerRows[0]).toMatchObject({ kind: 'event', eventType: 'device.online' });
    expect(captured.triggerRows[0]!.triggerKey).toMatch(UUID);
    expect(captured.triggerRows[0]!.triggerKey).not.toBe(T1);
  });

  it('a legacy edit to manual leaves the item with no trigger row', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM, triggerType: 'manual',
        triggers: [{ id: T1, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
      })] },
    }, 'policy-1');
    expect(captured.triggerRows).toEqual([]);
    expect(captured.automationRows[0]).toMatchObject({ triggerType: 'manual' });
    expect(savedItems(captured)[0]!.triggers).toEqual([]);
  });

  it('an item sent back as read keeps its key and its legacy columns exactly as sent', async () => {
    const captured = captureTx(storedAutomationLink, [{
      ...liveSchedule(), triggerType: 'event', cronExpression: '0 */6 * * *', eventType: 'device.online',
      triggerKind: 'event', triggerCron: null, triggerTimezone: null, triggerEventType: 'device.online',
    }]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Online', {
        itemKey: ITEM, triggerType: 'event', eventType: 'device.online', cronExpression: '0 */6 * * *', timezone: 'UTC',
        triggers: [{ id: T1, kind: 'event', eventType: 'device.online' }],
      })] },
    }, 'policy-1');
    expect(captured.triggerRows).toEqual([expect.objectContaining({ triggerKey: T1, kind: 'event', eventType: 'device.online' })]);
    // The stale cron the editor keeps on an event item stays, as before.
    expect(captured.automationRows[0]).toMatchObject({ triggerType: 'event', cronExpression: '0 */6 * * *', eventType: 'device.online' });
  });

  it('a new item whose list and legacy fields disagree is refused with TRIGGER_CONFLICT', async () => {
    captureTx();
    const error = await refusal(addFeatureLink('policy-1', 'automation', null, {
      items: [item('Nightly', { triggerType: 'manual', triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }] })],
    }));
    expect(error.code).toBe('TRIGGER_CONFLICT');
  });

  it('a list and legacy fields that were both changed and disagree are refused with TRIGGER_CONFLICT', async () => {
    captureTx(storedAutomationLink, [liveSchedule()]);
    const error = await refusal(updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM,
        triggerType: 'schedule',
        cronExpression: '0 7 * * *',
        triggers: [{ id: T1, kind: 'schedule', cron: '0 8 * * *', timezone: 'UTC' }],
      })] },
    }, 'policy-1'));
    expect(error.code).toBe('TRIGGER_CONFLICT');
  });

  it('a two-trigger item saves both trigger rows (#13838: the worker runs every trigger)', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM,
        triggers: [
          { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
          { kind: 'event', eventType: 'device.online' },
        ],
      })] },
    }, 'policy-1');
    expect(captured.triggerRows.map((row) => row.kind)).toEqual(['schedule', 'event']);
  });

  it('a six-trigger item is refused with TRIGGER_LIMIT (at most 5)', async () => {
    captureTx(storedAutomationLink, [liveSchedule()]);
    const error = await refusal(updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM,
        triggers: [
            { kind: 'schedule', cron: '0 1 * * *', timezone: 'UTC' },
            { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
            { kind: 'schedule', cron: '0 3 * * *', timezone: 'UTC' },
            { kind: 'event', eventType: 'device.online' },
            { kind: 'event', eventType: 'device.offline' },
            { kind: 'event', eventType: 'alert.triggered' },
        ],
      })] },
    }, 'policy-1'));
    expect(error.code).toBe('TRIGGER_LIMIT');
  });

  it('an empty list writes trigger_type manual and no trigger row', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', { itemKey: ITEM, triggers: [] })] },
    }, 'policy-1');

    expect(captured.triggerRows).toEqual([]);
    expect(captured.automationRows[0]).toMatchObject({ triggerType: 'manual', cronExpression: null, eventType: null });
    expect(savedItems(captured)[0]).toMatchObject({ triggerType: 'manual', triggers: [] });
  });

  it('a trigger key the item does not own is replaced by a server key', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM,
        // FOREIGN is another item's trigger (or made up): never stored.
        triggers: [{ id: FOREIGN, kind: 'event', eventType: 'device.online' }],
      })] },
    }, 'policy-1');

    const [row] = captured.triggerRows;
    expect(row!.triggerKey).toMatch(UUID);
    expect(row!.triggerKey).not.toBe(FOREIGN);
    expect(row!.triggerKey).not.toBe(T1);
    expect(savedItems(captured)[0]!.triggers).toEqual([{ id: row!.triggerKey, kind: 'event', eventType: 'device.online' }]);
  });

  it('a new link never keeps a trigger key from the settings (create, copy, override)', async () => {
    const captured = captureTx();
    await addFeatureLink('policy-2', 'automation', null, {
      items: [item('Copied', { itemKey: ITEM, triggers: [{ id: T1, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }] })],
    });
    expect(captured.triggerRows[0]!.triggerKey).toMatch(UUID);
    expect(captured.triggerRows[0]!.triggerKey).not.toBe(T1);
  });

  it('an item sent without trigger ids keeps the key of an identical live trigger', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', { itemKey: ITEM, triggers: [{ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }] })] },
    }, 'policy-1');
    expect(captured.triggerRows[0]!.triggerKey).toBe(T1);
  });

  it('an item whose rows an older replica re-inserted without trigger rows keeps the item key as its trigger key', async () => {
    const captured = captureTx(storedAutomationLink, [liveSchedule({
      triggerKey: null, triggerKind: null, triggerCron: null, triggerTimezone: null, triggerSortOrder: null,
    })]);
    // The editor read the legacy trigger (keyed by the item key) and sends it back.
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', {
        itemKey: ITEM, triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC',
        triggers: [{ id: ITEM, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }],
      })] },
    }, 'policy-1');
    expect(captured.triggerRows[0]).toMatchObject({ triggerKey: ITEM, kind: 'schedule', cronExpression: '0 2 * * *' });
  });

  it('an authored list is checked like the route checks it: five fields, a catalogue event, no webhook', async () => {
    for (const trigger of [
      { kind: 'schedule', cron: '0 0 2 * * *', timezone: 'UTC' },
      { kind: 'event', eventType: 'patch.available' },
      { kind: 'webhook' },
    ]) {
      captureTx(storedAutomationLink, [liveSchedule()]);
      const error = await refusal(updateFeatureLink('link-1', {
        inlineSettings: { items: [item('Nightly', { itemKey: ITEM, triggers: [trigger] })] },
      }, 'policy-1'));
      expect(error.code).toBe('TRIGGER_INVALID');
    }
  });

  it('the quiet period is kept when not sent, stored when sent, and refused out of range', async () => {
    let captured = captureTx(storedAutomationLink, [liveSchedule({ quietPeriodMinutes: 15 })]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', { itemKey: ITEM, triggerType: 'schedule', cronExpression: '0 2 * * *' })] },
    }, 'policy-1');
    expect(captured.automationRows[0]).toMatchObject({ quietPeriodMinutes: 15 });
    expect(savedItems(captured)[0]).toMatchObject({ quietPeriodMinutes: 15 });

    captured = captureTx(storedAutomationLink, [liveSchedule()]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', { itemKey: ITEM, triggerType: 'manual', quietPeriodMinutes: 0 })] },
    }, 'policy-1');
    expect(captured.automationRows[0]).toMatchObject({ quietPeriodMinutes: 0 });

    captureTx(storedAutomationLink, [liveSchedule()]);
    const error = await refusal(updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Nightly', { itemKey: ITEM, quietPeriodMinutes: 1441 })] },
    }, 'policy-1'));
    expect(error.code).toBe('TRIGGER_INVALID');
  });
});

describe('config-policy automation: the time zone of a schedule is checked when it is saved', () => {
  const UNKNOWN_ZONE = 'Not/A_Zone';
  const T2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const schedule = (over: Item = {}) => ({ kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC', ...over });
  const badLive = () => [liveSchedule({ timezone: UNKNOWN_ZONE, triggerTimezone: UNKNOWN_ZONE })];
  const save = (over: Item, name = 'Nightly') => updateFeatureLink('link-1', {
    inlineSettings: { items: [item(name, over)] },
  }, 'policy-1');

  it('a new item with an unknown time zone is refused, in either form', async () => {
    const captured = captureTx();
    const byList = await refusal(addFeatureLink('policy-1', 'automation', null, {
      items: [item('Nightly', { triggers: [schedule(), schedule({ cron: '0 3 * * *', timezone: UNKNOWN_ZONE })] })],
    }));
    expect(byList).toMatchObject({ code: 'TRIGGER_INVALID' });
    expect(byList.message).toContain('triggers.1.timezone');
    const byFields = await refusal(addFeatureLink('policy-1', 'automation', null, {
      items: [item('Nightly', { triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: UNKNOWN_ZONE })],
    }));
    expect(byFields).toMatchObject({ code: 'TRIGGER_INVALID' });
    expect(byFields.message).toContain('timezone');
    expect(captured.linkInserts).toEqual([]);
  });

  it('an alias is saved as sent', async () => {
    const captured = captureTx();
    await addFeatureLink('policy-1', 'automation', null, { items: [item('Nightly', { triggers: [schedule({ timezone: 'US/Mountain' })] })] });
    expect(captured.triggerRows).toEqual([expect.objectContaining({ timezone: 'US/Mountain' })]);
  });

  it('an item sent back with its stored schedule is saved, whatever its time zone', async () => {
    const legacy = { triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: UNKNOWN_ZONE };
    const list = [schedule({ id: T1, timezone: UNKNOWN_ZONE })];
    for (const sent of [{ ...legacy, triggers: list }, { triggers: list }, legacy]) {
      const captured = captureTx(storedAutomationLink, badLive());
      await save({ itemKey: ITEM, ...sent, quietPeriodMinutes: 15 });
      expect(captured.triggerRows).toEqual([expect.objectContaining({ triggerKey: T1, timezone: UNKNOWN_ZONE })]);
    }
  });

  it('a second trigger may be added beside the stored one; its own time zone is checked', async () => {
    const stored = schedule({ id: T1, timezone: UNKNOWN_ZONE });
    const captured = captureTx(storedAutomationLink, badLive());
    await save({ itemKey: ITEM, triggers: [stored, schedule({ cron: '0 4 * * *' })] });
    expect(captured.triggerRows).toHaveLength(2);

    const refused = captureTx(storedAutomationLink, badLive());
    await refusal(save({ itemKey: ITEM, triggers: [stored, schedule({ id: T2, cron: '0 4 * * *', timezone: UNKNOWN_ZONE })] }));
    expect(refused.triggerRows).toEqual([]);
  });

  it('a changed schedule must name a known time zone', async () => {
    const captured = captureTx(storedAutomationLink, badLive());
    await refusal(save({ itemKey: ITEM, triggers: [schedule({ id: T1, cron: '0 5 * * *', timezone: UNKNOWN_ZONE })] }));
    await refusal(save({ itemKey: ITEM, triggerType: 'schedule', cronExpression: '0 5 * * *', timezone: UNKNOWN_ZONE }));
    expect(captured.linkSets).toEqual([]);
    await save({ itemKey: ITEM, triggers: [schedule({ id: T1, timezone: 'Europe/Paris' })] });
    expect(captured.triggerRows).toEqual([expect.objectContaining({ triggerKey: T1, timezone: 'Europe/Paris' })]);
  });

  it('turning on an item whose stored time zone is unknown is refused', async () => {
    const triggers = [schedule({ id: T1, timezone: UNKNOWN_ZONE })];
    const off = () => captureTx(storedAutomationLink, badLive().map((row) => ({ ...row, enabled: false })));
    let captured = off();
    const error = await refusal(save({ itemKey: ITEM, triggers, enabled: true }));
    expect(error).toMatchObject({ code: 'TRIGGER_INVALID' });
    expect(error.message).toContain('triggers.0.timezone');
    // An absent `enabled` is saved as on.
    await refusal(save({ itemKey: ITEM, triggers }));
    expect(captured.linkSets).toEqual([]);

    captured = off();
    await save({ itemKey: ITEM, triggers, enabled: false });
    await save({ itemKey: ITEM, triggers: [schedule({ id: T1 })], enabled: true });
    expect(captured.triggerRows).toHaveLength(2);

    captured = captureTx(storedAutomationLink, badLive().map((row) => ({ ...row, enabled: true })));
    await save({ itemKey: ITEM, triggers, enabled: true });
    expect(captured.triggerRows).toHaveLength(1);
  });

  it('settings a new link would refuse are not writable (a copy leaves them behind)', () => {
    expect(featureLinkSettingsWritable('automation', { items: [item('Nightly', { triggers: [schedule()] })] })).toBe(true);
    expect(featureLinkSettingsWritable('automation', { items: [item('Nightly', { triggers: [schedule({ timezone: UNKNOWN_ZONE })] })] })).toBe(false);
  });
});

describe('config-policy automation trigger list: read', () => {
  function mockRead(rows: { automations: Item[]; triggers: Item[] }) {
    let call = 0;
    vi.mocked(db.select).mockImplementation((() => {
      call += 1;
      if (call === 1) {
        const chain: any = {};
        chain.from = () => chain;
        chain.where = () => chain;
        chain.then = (yes: any, no: any) => Promise.resolve([storedAutomationLink]).then(yes, no);
        return chain;
      }
      return selectRows(call === 2 ? rows.automations : rows.triggers);
    }) as any);
  }

  it('returns each item\'s trigger list and quiet period; an item with no trigger rows reads as its legacy trigger', async () => {
    mockRead({
      automations: [
        { id: 'a-1', name: 'With row', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC', eventType: null, itemKey: ITEM, sortOrder: 0, actions: [], quietPeriodMinutes: 30 },
        { id: 'a-2', name: 'Legacy', enabled: true, triggerType: 'event', cronExpression: '0 */6 * * *', timezone: 'UTC', eventType: 'device.online', itemKey: FOREIGN, sortOrder: 1, actions: [], quietPeriodMinutes: 60 },
        { id: 'a-3', name: 'Manual', enabled: true, triggerType: 'manual', cronExpression: null, timezone: 'UTC', eventType: null, itemKey: T1, sortOrder: 2, actions: [], quietPeriodMinutes: 60 },
      ],
      triggers: [
        { automationId: 'a-1', triggerKey: T1, kind: 'schedule', cronExpression: '0 2 * * *', timezone: 'UTC', eventType: null, sortOrder: 0 },
      ],
    });

    const [loaded] = await listFeatureLinks('policy-1');
    const items = (loaded!.inlineSettings as { items: Item[] }).items;
    expect(items.map((i) => ({ name: i.name, quietPeriodMinutes: i.quietPeriodMinutes, triggers: i.triggers }))).toEqual([
      { name: 'With row', quietPeriodMinutes: 30, triggers: [{ id: T1, kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' }] },
      { name: 'Legacy', quietPeriodMinutes: 60, triggers: [{ id: FOREIGN, kind: 'event', eventType: 'device.online' }] },
      { name: 'Manual', quietPeriodMinutes: 60, triggers: [] },
    ]);
    // The legacy fields stay in the read, unchanged.
    expect(items[1]).toMatchObject({ triggerType: 'event', cronExpression: '0 */6 * * *', eventType: 'device.online' });
  });
});
