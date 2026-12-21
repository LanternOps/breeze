import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Every config-policy automation item has a stable `itemKey` (uuid). A save
 * deletes and re-inserts the link's live config_policy_automations rows, so
 * the key travels in the settings: the normalizer gives every item one, the
 * JSON mirror and the re-inserted row carry the same key, and a read returns
 * it. A new link (a create, a copy into another policy, a child's override)
 * gets fresh keys: its items have no run history of their own yet.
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

import { addFeatureLink, listFeatureLinks, updateFeatureLink } from './configurationPolicy';
import { configPolicyAutomations, configPolicyFeatureLinks } from '../db/schema';
import { db } from '../db';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const K1 = '11111111-1111-4111-8111-111111111111';
const K2 = '22222222-2222-4222-8222-222222222222';

type Item = Record<string, unknown>;

/** A select chain whose `where` is awaitable and also offers `limit(…).for(…)` and `orderBy`. */
function selectRows(rows: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.innerJoin = vi.fn(() => chain);
  // The update's live-item read joins each item to its trigger rows (#13837).
  chain.leftJoin = vi.fn(() => chain);
  chain.where = vi.fn(() => {
    const result: any = Promise.resolve(rows);
    result.limit = vi.fn(() => Object.assign(Promise.resolve(rows), { for: vi.fn(() => Promise.resolve(rows)) }));
    result.orderBy = vi.fn(() => Promise.resolve(rows));
    return result;
  });
  return chain;
}

interface Captured {
  linkInserts: Item[];
  automationRows: Item[];
  linkSets: Item[];
  automationDeletes: number;
}

function captureTx(storedLink?: Item, liveRows: Item[] = []) {
  const captured: Captured = { linkInserts: [], automationRows: [], linkSets: [], automationDeletes: 0 };
  const tx: any = {
    select: vi.fn((fields?: Record<string, unknown>) => {
      // authorizeConfigPolicyAutomationSettings reads the policy owner.
      if (fields && 'orgId' in fields) return selectRows([{ orgId: 'org-1', partnerId: null }]);
      // The update reads the link's live items' keys before it rewrites them.
      if (fields && 'itemKey' in fields) return selectRows(liveRows);
      return selectRows(storedLink ? [storedLink] : []);
    }),
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((value: unknown) => {
        if (table === configPolicyFeatureLinks) {
          captured.linkInserts.push(value as Item);
          return { onConflictDoNothing: () => ({ returning: () => Promise.resolve([{ id: 'link-1', ...(value as Item) }]) }) };
        }
        if (table === configPolicyAutomations) captured.automationRows.push(...(value as Item[]));
        return Promise.resolve([]);
      }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((value: Item) => {
        captured.linkSets.push(value);
        return { where: () => ({ returning: () => Promise.resolve([{ id: 'link-1', ...storedLink, ...value }]) }) };
      }),
    })),
    delete: vi.fn((table: unknown) => ({
      where: vi.fn(() => {
        if (table === configPolicyAutomations) captured.automationDeletes += 1;
        return Promise.resolve([]);
      }),
    })),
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
  return {
    name,
    triggerType: 'manual',
    actions: [{ type: 'create_alert', severity: 'low', title: name }],
    ...extra,
  };
}

function mirrorItems(value: Item): Item[] {
  return ((value.inlineSettings as { items: Item[] }).items);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('config-policy automation item key', () => {
  it('a new item gets an itemKey', async () => {
    const captured = captureTx();
    await addFeatureLink('policy-1', 'automation', null, { items: [item('Nightly')] });

    const [mirrored] = mirrorItems(captured.linkInserts[0]!);
    expect(mirrored!.itemKey).toMatch(UUID);
    expect(captured.automationRows).toHaveLength(1);
    expect(captured.automationRows[0]!.itemKey).toBe(mirrored!.itemKey);
  });

  it('a save keeps each item\'s key across the delete and re-insert', async () => {
    const captured = captureTx(storedAutomationLink, [{ itemKey: K1, name: 'First' }, { itemKey: K2, name: 'Second' }]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('First', { itemKey: K1 }), item('Second', { itemKey: K2.toUpperCase() })] },
    }, 'policy-1');

    expect(captured.automationDeletes).toBe(1);
    expect(captured.automationRows.map((r) => r.itemKey)).toEqual([K1, K2]);
    const mirrored = (captured.linkSets[0]!.inlineSettings as { items: Item[] }).items;
    expect(mirrored.map((i) => i.itemKey)).toEqual([K1, K2]);
  });

  it('two items with the same name keep different keys', async () => {
    const captured = captureTx(storedAutomationLink, [{ itemKey: K1, name: 'Same' }]);
    await updateFeatureLink('link-1', {
      inlineSettings: {
        items: [
          item('Same', { itemKey: K1 }),
          item('Same'),
          // A duplicated key (an item copied within the editor) is the second
          // occurrence, so it gets its own.
          item('Same', { itemKey: K1 }),
        ],
      },
    }, 'policy-1');

    const keys = captured.automationRows.map((r) => r.itemKey as string);
    expect(keys[0]).toBe(K1);
    for (const key of keys) expect(key).toMatch(UUID);
    expect(new Set(keys).size).toBe(3);
    const mirrored = (captured.linkSets[0]!.inlineSettings as { items: Item[] }).items;
    expect(mirrored.map((i) => i.itemKey)).toEqual(keys);
  });

  it('a row without a key (legacy replica) gets one on the next save', async () => {
    const captured = captureTx(storedAutomationLink);
    // A legacy replica's mirror carries no itemKey, or one that is not a uuid.
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Legacy'), item('Garbled', { itemKey: 'not-a-uuid' })] },
    }, 'policy-1');

    const keys = captured.automationRows.map((r) => r.itemKey);
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(key).toMatch(UUID);
    expect(keys[1]).not.toBe('not-a-uuid');
    const mirrored = (captured.linkSets[0]!.inlineSettings as { items: Item[] }).items;
    expect(mirrored.map((i) => i.itemKey)).toEqual(keys);
  });

  it('an update keeps only keys of the link\'s own live items', async () => {
    // K2 belongs to another item (another link, or one removed earlier): kept,
    // it would merge that item's run history into this one.
    const captured = captureTx(storedAutomationLink, [{ itemKey: K1, name: 'Own' }]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Own', { itemKey: K1 }), item('Foreign', { itemKey: K2 })] },
    }, 'policy-1');

    const keys = captured.automationRows.map((r) => r.itemKey as string);
    expect(keys[0]).toBe(K1);
    expect(keys[1]).toMatch(UUID);
    expect(keys[1]).not.toBe(K2);
  });

  it('an item sent without a key keeps the key of the live item with the same unique name', async () => {
    // A caller that rebuilds the items from names (an assistant edit) still
    // keeps each item's history. A name two live items share is ambiguous.
    const captured = captureTx(storedAutomationLink, [
      { itemKey: K1, name: 'Nightly' },
      { itemKey: K2, name: 'Twin' },
      { itemKey: '33333333-3333-4333-8333-333333333333', name: 'Twin' },
    ]);
    await updateFeatureLink('link-1', {
      inlineSettings: { items: [item('Twin'), item('Nightly')] },
    }, 'policy-1');

    const keys = captured.automationRows.map((r) => r.itemKey as string);
    expect(keys[1]).toBe(K1);
    expect(keys[0]).toMatch(UUID);
    expect([K2, '33333333-3333-4333-8333-333333333333']).not.toContain(keys[0]);
  });

  it('a new link mints fresh keys even when the settings carry keys (policy copy, child override)', async () => {
    const captured = captureTx();
    // configPolicyCopy.ts writes the copy through addFeatureLink with the
    // source's assembled settings, keys included.
    await addFeatureLink('policy-2', 'automation', null, {
      items: [item('Copied', { itemKey: K1 }), item('Also copied', { itemKey: K2 })],
    });

    const keys = captured.automationRows.map((r) => r.itemKey as string);
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(key).toMatch(UUID);
    expect(keys).not.toContain(K1);
    expect(keys).not.toContain(K2);
    expect(new Set(keys).size).toBe(2);
    expect(mirrorItems(captured.linkInserts[0]!).map((i) => i.itemKey)).toEqual(keys);
  });

  it('a read returns each live row\'s itemKey', async () => {
    let call = 0;
    vi.mocked(db.select).mockImplementation((() => {
      call += 1;
      if (call === 1) {
        const chain: any = {};
        chain.from = () => chain;
        chain.where = () => chain;
        chain.orderBy = () => Promise.resolve([{ ...storedAutomationLink, inlineSettings: { items: [item('Mirror')] } }]);
        chain.then = (yes: any, no: any) => Promise.resolve([{ ...storedAutomationLink, inlineSettings: { items: [item('Mirror')] } }]).then(yes, no);
        return chain;
      }
      return selectRows([{ name: 'Live', enabled: true, triggerType: 'manual', itemKey: K1, sortOrder: 0, actions: [] }]);
    }) as any);

    const [loaded] = await listFeatureLinks('policy-1');
    expect((loaded!.inlineSettings as { items: Item[] }).items).toEqual([
      expect.objectContaining({ name: 'Live', itemKey: K1 }),
    ]);
  });
});
