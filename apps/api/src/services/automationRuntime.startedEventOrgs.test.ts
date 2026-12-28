import { beforeEach, describe, expect, it, vi } from 'vitest';

// Which organizations `automation.started` is published to. An
// organization-owned automation publishes to its own organization; a
// partner-wide automation publishes to each organization of its own partner
// that holds a target device. Mock setup mirrors
// automationRuntime.boundTargets.test.ts.

const {
  insertMock,
  publishEventMock,
  selectDistinctMock,
  selectMock,
  transactionMock,
  updateMock,
} = vi.hoisted(() => ({
  insertMock: vi.fn(),
  publishEventMock: vi.fn(),
  selectDistinctMock: vi.fn(),
  selectMock: vi.fn(),
  transactionMock: vi.fn(),
  updateMock: vi.fn(),
}));

vi.mock('../db', () => {
  const tx = {
    insert: insertMock,
    update: updateMock,
    select: selectMock,
    selectDistinct: selectDistinctMock,
  };
  transactionMock.mockImplementation((fn: (value: typeof tx) => unknown) => fn(tx));
  return {
    db: { ...tx, transaction: transactionMock },
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  };
});

vi.mock('./eventBus', () => ({
  publishEvent: publishEventMock,
}));

import { createAutomationRunRecord } from './automationRuntime';

const PARTNER = 'partner-1';
const OTHER_PARTNER = 'partner-2';

const automation = (owner: { orgId: string | null; partnerId: string | null }) => ({
  id: 'auto-1',
  ...owner,
  name: 'Alert triage',
  trigger: { type: 'event', eventType: 'alert.triggered' },
  actions: [{ type: 'ai_triage' }],
  conditions: null,
  onFailure: 'stop',
  notificationTargets: null,
  createdBy: 'user-1',
  managedByAgentId: 'agent-1',
}) as any;

/** Each target device's organization and that organization's partner, as the database holds them. */
function deviceOrgRows(rows: { orgId: string; partnerId: string | null }[]) {
  const where = vi.fn().mockResolvedValue(rows);
  selectDistinctMock.mockReturnValue({
    from: vi.fn().mockReturnValue({
      where,
      innerJoin: vi.fn().mockReturnValue({ where }),
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  insertMock.mockReturnValue({
    values: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([{ id: 'run-1', automationId: 'auto-1', status: 'running' }]),
    }),
  });
  updateMock.mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) });
  publishEventMock.mockResolvedValue(undefined);
  // Admission reads (reference resolution); none of them decide the event's organizations.
  selectMock.mockReset();
  selectMock.mockImplementation(() => ({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue(Object.assign(Promise.resolve([]), {
        limit: vi.fn().mockResolvedValue([{ partnerId: PARTNER }]),
      })),
    }),
  }));
});

const startedOrgIds = () => publishEventMock.mock.calls
  .filter(([type]) => type === 'automation.started')
  .map(([, orgId]) => orgId);

describe('createAutomationRunRecord — automation.started organizations', () => {
  it("a partner-wide automation publishes to each organization of its own partner, never to another partner's", async () => {
    deviceOrgRows([
      { orgId: 'org-a', partnerId: PARTNER },
      { orgId: 'org-other', partnerId: OTHER_PARTNER },
      { orgId: 'org-b', partnerId: PARTNER },
    ]);

    await createAutomationRunRecord({
      automation: automation({ orgId: null, partnerId: PARTNER }),
      triggeredBy: 'event:alert.triggered',
      boundDeviceIds: ['dev-a', 'dev-other', 'dev-b'],
    });

    expect(startedOrgIds()).toEqual(['org-a', 'org-b']);
    // The payload is unchanged: the run's total device count.
    expect(publishEventMock).toHaveBeenCalledWith(
      'automation.started',
      'org-a',
      { automationId: 'auto-1', runId: 'run-1', triggeredBy: 'event:alert.triggered', devicesTargeted: 3 },
      'automation-runtime',
    );
  });

  it("a partner-wide automation whose only target device sits in another partner's organization publishes nothing", async () => {
    deviceOrgRows([{ orgId: 'org-other', partnerId: OTHER_PARTNER }]);

    await createAutomationRunRecord({
      automation: automation({ orgId: null, partnerId: PARTNER }),
      triggeredBy: 'event:alert.triggered',
      boundDeviceIds: ['dev-other'],
    });

    expect(startedOrgIds()).toEqual([]);
  });

  it('a partner-wide automation does not publish to an organization with no partner', async () => {
    deviceOrgRows([
      { orgId: 'org-a', partnerId: PARTNER },
      { orgId: 'org-unowned', partnerId: null },
    ]);

    await createAutomationRunRecord({
      automation: automation({ orgId: null, partnerId: PARTNER }),
      triggeredBy: 'event:alert.triggered',
      boundDeviceIds: ['dev-a', 'dev-unowned'],
    });

    expect(startedOrgIds()).toEqual(['org-a']);
  });

  it('an organization-owned automation publishes to its own organization only, without reading device organizations', async () => {
    deviceOrgRows([{ orgId: 'org-other', partnerId: OTHER_PARTNER }]);

    await createAutomationRunRecord({
      automation: automation({ orgId: 'org-1', partnerId: null }),
      triggeredBy: 'event:alert.triggered',
      boundDeviceIds: ['dev-1'],
    });

    expect(startedOrgIds()).toEqual(['org-1']);
    expect(selectDistinctMock).not.toHaveBeenCalled();
  });
});
