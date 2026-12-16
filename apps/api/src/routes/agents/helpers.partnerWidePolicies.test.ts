/**
 * Partner-wide (partner-owned) config-policy resolution for the agent-facing
 * resolvers — issue #2930.
 *
 * A `configuration_policies` row owned by a partner has `org_id NULL` and
 * `partner_id` set. Four resolvers in helpers.ts joined on
 * `eq(configurationPolicies.orgId, device.orgId)`, which can never match such a
 * row, so a partner-authored policy was authorable in the UI and silently never
 * delivered to any agent. The RLS half of the same bug is that partner-owned
 * rows are invisible under an org-scoped DB context, so a corrected predicate
 * still resolves nothing without a system-context escape.
 *
 * The mocked db returns rows unconditionally and cannot evaluate a WHERE
 * clause, so these tests pin the two decisions the resolver actually makes:
 *  - it passes the DEVICE ORG'S PARTNER into `policyOwnershipCondition` (so the
 *    emitted predicate admits `org_id NULL` rows — the SQL itself is pinned in
 *    services/configPolicyOwnership.test.ts), and
 *  - it runs the policy join in the CALLER'S OWN DB CONTEXT, with no escape.
 *
 * That second assertion INVERTED in #4673 W03. It used to require the opposite:
 * that the join ran inside `withPartnerWideVisibility`, a nested
 * `runOutsideDbContext(() => withSystemDbAccessContext(...))` that took a second
 * pooled connection (#1105) and bypassed RLS wholesale (#2417). W01 added the
 * SELECT-only `<table>_partner_wide_select` policies and W02 populates
 * `breeze.current_partner_id` on agent contexts, so the database now grants the
 * read and the escape is a liability rather than the fix.
 *
 * The gate is built to fail LOUDLY if anyone reintroduces it:
 *  - `runOutsideDbContext` / `withSystemDbAccessContext` are mocked to THROW,
 *    and each resolver additionally asserts they were never called; and
 *  - the `configPolicyOwnership` mock factory intentionally omits
 *    `withPartnerWideVisibility`, so re-importing it fails with
 *    "No withPartnerWideVisibility export is defined on the mock".
 *
 * End-to-end proof against real Postgres lives in
 * __tests__/integration/configurationPolicyPartnerResolution.integration.test.ts
 * and __tests__/integration/agentPolicyResolversPartnerWide.integration.test.ts
 * (the latter proves the RLS half: the same resolvers under a REAL org-scoped
 * context, with and without `currentPartnerId`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DevicePolicySet } from '../../services/devicePolicySet';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const { dbMock, redisMock, getRedisImpl, ownershipMock, systemEscapeMock, eqMock } = vi.hoisted(() => {
  let selectCallQueue: unknown[][] = [];
  let selectCallIdx = 0;

  const makeSelectChain = () => {
    const result = selectCallQueue[selectCallIdx] ?? [];
    selectCallIdx++;

    const chain: any = {
      from: vi.fn(() => chain),
      innerJoin: vi.fn(() => chain),
      leftJoin: vi.fn(() => chain),
      where: vi.fn(() => chain),
      orderBy: vi.fn(() => chain),
      limit: vi.fn(() => Promise.resolve(result)),
    };
    chain.then = (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject);
    return chain;
  };

  const dbMock = {
    select: vi.fn(() => makeSelectChain()),
    _resetQueue(queue: unknown[][]) {
      selectCallQueue = queue;
      selectCallIdx = 0;
      dbMock.select.mockImplementation(() => makeSelectChain());
    },
  };

  const redisMock = {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
  };

  return {
    eqMock: vi.fn(),
    dbMock,
    redisMock,
    getRedisImpl: vi.fn(() => redisMock as any),
    ownershipMock: vi.fn(() => 'OWNERSHIP_CONDITION' as any),
    // #4673 W03: any system-context escape on these paths is now a regression.
    // Throwing (rather than transparently delegating) means a reintroduced
    // escape fails the suite even in a test that forgets the explicit
    // `not.toHaveBeenCalled()` assertion below.
    systemEscapeMock: vi.fn(() => {
      throw new Error(
        'routes/agents/helpers.ts must not open a nested system DB context: ' +
          'partner-wide config rows are granted by the *_partner_wide_select ' +
          'RLS branch (#4673 W01/W02). See configPolicyOwnership.ts.',
      );
    }),
  };
});

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  eqMock.mockImplementation(actual.eq);
  return { ...actual, eq: eqMock };
});
import { configPolicyEffectiveFeatureLinks, configPolicyFeatureLinks, configPolicyMonitoringWatches } from '../../db/schema';

vi.mock('../../db', () => ({
  runOutsideDbContext: systemEscapeMock,
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: systemEscapeMock,
  getCurrentDbAccessContext: vi.fn(() => undefined),
  db: dbMock,
}));

// The stored/admitted group reads and the execution judgement are the shared
// services' own (integration-covered).
// Here the group read still consumes the queued membership result in its old
// position and every group row is kept, so these tests keep pinning closest-wins
// ranking, caching and fallbacks.
vi.mock('../../services/executionGatedAssignments', async () => {
  const actual = await vi.importActual<typeof import('../../services/devicePolicySet')>('../../services/devicePolicySet');
  return {
    candidateGroupIdsForDevice: vi.fn(async (_id: string, passed?: { groupIds: string[]; admittedGroupIds?: string[] }) => {
      if (passed) return [...passed.groupIds, ...(passed.admittedGroupIds ?? [])];
      return (await (dbMock.select() as any).from({}).where({}) as Array<{ groupId: string }>).map((r) => r.groupId);
    }),
    keepExecutionGroupAssignments: vi.fn(async (_id: string, rows: unknown[]) => [...rows]),
    executionCandidatesWithLink: vi.fn(async (set: never, featureType: never, rule: never) => actual.candidatesWithLink(set, featureType, rule)),
    withAdmittedGroups: vi.fn((set: unknown) => set),
  };
});
vi.mock('../../services/executionGroupMembers', () => ({
  storedGroupIdsForDevice: vi.fn(async () =>
    (await (dbMock.select() as any).from({}).where({}) as Array<{ groupId: string }>).map((r) => r.groupId)),
}));

// `withPartnerWideVisibility` is deliberately ABSENT from this factory (#4673
// W03 deleted it). Re-importing it in helpers.ts fails loudly here rather than
// silently reintroducing the nested system context.
vi.mock('../../services/configPolicyOwnership', () => ({
  policyOwnershipCondition: ownershipMock,
}));

vi.mock('../../db/schema', () => ({
  devices: { id: 'devices.id', orgId: 'devices.orgId', siteId: 'devices.siteId' },
  organizations: { id: 'orgs.id', partnerId: 'orgs.partnerId' },
  deviceGroupMemberships: { groupId: 'dgm.groupId', deviceId: 'dgm.deviceId' },
  configPolicyAssignments: {
    level: 'cpa.level',
    targetId: 'cpa.targetId',
    configPolicyId: 'cpa.configPolicyId',
    priority: 'cpa.priority',
  },
  configurationPolicies: { id: 'cp.id', parentPolicyId: 'cp.parentPolicyId', status: 'cp.status', orgId: 'cp.orgId', partnerId: 'cp.partnerId' },
  configPolicyFeatureLinks: { id: 'cpfl.id', configPolicyId: 'cpfl.configPolicyId', featureType: 'cpfl.featureType' },
  configPolicyEffectiveFeatureLinks: {
    id: 'cpefl.id',
    configPolicyId: 'cpefl.configPolicyId',
    sourcePolicyId: 'cpefl.sourcePolicyId',
    inherited: 'cpefl.inherited',
    featureType: 'cpefl.featureType',
    inlineSettings: 'cpefl.inlineSettings',
  },
  configPolicyEventLogSettings: {
    featureLinkId: 'cpels.featureLinkId',
    retentionDays: 'cpels.retentionDays',
    maxEventsPerCycle: 'cpels.maxEventsPerCycle',
    collectCategories: 'cpels.collectCategories',
    minimumLevel: 'cpels.minimumLevel',
    collectionIntervalMinutes: 'cpels.collectionIntervalMinutes',
    rateLimitPerHour: 'cpels.rateLimitPerHour',
    applicationProviders: 'cpels.applicationProviders',
  },
  configPolicyMonitoringSettings: {
    id: 'cpms.id',
    featureLinkId: 'cpms.featureLinkId',
    checkIntervalSeconds: 'cpms.checkIntervalSeconds',
  },
  configPolicyMonitoringWatches: {
    settingsId: 'cpmw.settingsId',
    enabled: 'cpmw.enabled',
    sortOrder: 'cpmw.sortOrder',
  },
  configPolicyOnedriveSettings: {
    id: 'cpos.id',
    featureLinkId: 'cpos.featureLinkId',
    silentAccountConfig: 'cpos.silentAccountConfig',
    filesOnDemand: 'cpos.filesOnDemand',
    kfmSilentOptIn: 'cpos.kfmSilentOptIn',
    kfmFolders: 'cpos.kfmFolders',
    kfmBlockOptOut: 'cpos.kfmBlockOptOut',
    tenantAssociationId: 'cpos.tenantAssociationId',
    restartOnChange: 'cpos.restartOnChange',
  },
  configPolicyOnedriveLibraries: {
    settingsId: 'cpol.settingsId',
    enabled: 'cpol.enabled',
    sortOrder: 'cpol.sortOrder',
  },
  onedriveDeviceState: { deviceId: 'ods.deviceId' },
  pamOrgConfig: { orgId: 'poc.orgId', uacInterceptionEnabled: 'poc.uacInterceptionEnabled' },
  partners: {},
  softwarePolicies: {},
  softwareComplianceStatus: {},
  deviceCommands: { $inferSelect: {} },
  deviceDisks: {},
  deviceFilesystemSnapshots: {},
  automationPolicies: {},
  cisBaselines: {},
  cisBaselineResults: {},
  cisRemediationActions: {},
  securityStatus: {},
  securityThreats: {},
  securityScans: {},
  sensitiveDataFindings: {},
  sensitiveDataScans: {},
  sites: {},
  users: {},
  deviceGroups: {},
  agentVersions: {},
}));

vi.mock('../../services/redis', () => ({ getRedis: getRedisImpl }));
vi.mock('../../services/eventBus', () => ({ publishEvent: vi.fn() }));
vi.mock('../../services/commandQueue', () => ({ queueCommandForExecution: vi.fn() }));
vi.mock('../../services/cisHardening', () => ({ parseCisCollectorOutput: vi.fn() }));
vi.mock('../../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../services/cloudflareMtls', () => ({ CloudflareMtlsService: vi.fn() }));
vi.mock('../../services/softwarePolicyService', () => ({ recordSoftwarePolicyAudit: vi.fn() }));
vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  return {
    ...actual,
    resolvePatchConfigForDevice: vi.fn(),
    buildRoleOsFilterConditions: vi.fn(() => []),
  };
});
vi.mock('../../services/onedriveGraph', () => ({
  resolveUserGroupMembershipCached: vi.fn(),
  peekUserGroupMembershipCached: vi.fn(() => null),
}));
const loadConnectionMock = vi.hoisted(() => vi.fn(async () => null as unknown));
// Fully mocked (no importOriginal): the real module pulls in secretCrypto / c2cM365.
vi.mock('../../services/m365DirectGraph', () => ({ loadLegacyDirectConnection: loadConnectionMock }));
vi.mock('../../services/filesystemAnalysis', () => ({
  getFilesystemScanState: vi.fn(),
  mergeFilesystemAnalysisPayload: vi.fn(),
  parseFilesystemAnalysisStdout: vi.fn(),
  readCheckpointPendingDirectories: vi.fn(),
  readHotDirectories: vi.fn(),
  saveFilesystemSnapshot: vi.fn(),
  upsertFilesystemScanState: vi.fn(),
}));
vi.mock('../metrics', () => ({
  recordSoftwareRemediationDecision: vi.fn(),
  recordSensitiveDataFinding: vi.fn(),
  recordSensitiveDataRemediationDecision: vi.fn(),
}));
vi.mock('../../jobs/softwareComplianceWorker', () => ({ scheduleSoftwareComplianceCheck: vi.fn() }));
vi.mock('./policyProbeSafety', () => ({ isAllowedPolicyConfigProbe: vi.fn(() => true) }));

// ---------------------------------------------------------------------------
import {
  buildEventLogConfigUpdate,
  buildMonitoringConfigUpdate,
  buildPamConfigUpdate,
  buildHelperConfigUpdate,
  buildOnedriveHelperConfigUpdate,
  finishOnedriveHelperConfig,
  loadOnedriveHelperConfigPlan,
  type OnedriveConfigPlan,
} from './helpers';
import { peekUserGroupMembershipCached, resolveUserGroupMembershipCached } from '../../services/onedriveGraph';
import { ORG_SCOPED_ONLY_FEATURE_TYPES } from '@breeze/shared';

const DEVICE_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-000000000002';
const SITE_ID = '00000000-0000-4000-8000-000000000003';
const PARTNER_ID = '00000000-0000-4000-8000-000000000004';

const deviceRow = [{ orgId: ORG_ID, siteId: SITE_ID, deviceRole: 'workstation', osType: 'windows' }];
const orgWithPartner = [{ partnerId: PARTNER_ID }];
const orgWithoutPartner = [{ partnerId: null }];

const eventLogPolicyRow = (level: string) => ({
  level,
  assignmentPriority: 1,
  retentionDays: 45,
  maxEventsPerCycle: 250,
  collectCategories: ['security'],
  minimumLevel: 'warning',
  collectionIntervalMinutes: 30,
  rateLimitPerHour: 9000,
});

beforeEach(() => {
  vi.clearAllMocks();
  getRedisImpl.mockReturnValue(null); // no cache — always resolve from "DB"
  ownershipMock.mockReturnValue('OWNERSHIP_CONDITION' as any);
});

/**
 * Every agent-facing resolver must (a) hand the device org's partner to the
 * ownership predicate and (b) stay in the caller's DB context. Table-driven so
 * a newly added resolver that forgets either half is a one-line addition here.
 */
describe.each([
  {
    feature: 'event_log',
    run: () => buildEventLogConfigUpdate(DEVICE_ID),
    queue: (org: unknown[]) => [deviceRow, org, [], [eventLogPolicyRow('partner')]],
  },
  {
    feature: 'monitoring',
    run: () => buildMonitoringConfigUpdate(DEVICE_ID),
    queue: (org: unknown[]) => [
      deviceRow,
      org,
      [],
      [{ policyId: 'policy-1', parentPolicyId: null, level: 'partner', assignmentPriority: 1 }],
      [{ policyId: 'policy-1', checkIntervalSeconds: 90 }],
      deviceRow, org, [], [], // monitor resolution: device found, no monitors
    ],
  },
  {
    feature: 'pam',
    run: () => buildPamConfigUpdate(DEVICE_ID),
    queue: (org: unknown[]) => [
      deviceRow,
      org,
      [],
      [{ level: 'partner', assignmentPriority: 1, inlineSettings: { uacInterceptionEnabled: true } }],
    ],
  },
  {
    feature: 'helper',
    run: () => buildHelperConfigUpdate(DEVICE_ID, ORG_ID),
    queue: (org: unknown[]) => [
      deviceRow,
      org,
      [],
      [{ level: 'partner', assignmentPriority: 1, inlineSettings: { enabled: true } }],
    ],
  },
])('$feature resolver — partner-wide ownership (#2930)', ({ run, queue }) => {
  it('passes the device org\'s partnerId into the ownership predicate', async () => {
    dbMock._resetQueue(queue(orgWithPartner));

    await run();

    expect(ownershipMock).toHaveBeenCalledWith({ orgId: ORG_ID, partnerId: PARTNER_ID });
  });

  it('runs the policy join in the caller\'s own DB context — no system escape (#4673 W03)', async () => {
    dbMock._resetQueue(queue(orgWithPartner));

    // Completing at all is half the assertion: the db mock throws from
    // runOutsideDbContext / withSystemDbAccessContext, so a reintroduced escape
    // rejects here rather than reporting a passing resolve.
    await run();

    expect(systemEscapeMock).not.toHaveBeenCalled();
  });

  it('passes partnerId null when the device org has no partner', async () => {
    dbMock._resetQueue(queue(orgWithoutPartner));

    await run();

    expect(ownershipMock).toHaveBeenCalledWith({ orgId: ORG_ID, partnerId: null });
  });
});

describe('onedrive_helper stays org-only — do not "fix" it like the others', () => {
  // onedrive_helper is the sole member of ORG_SCOPED_ONLY_FEATURE_TYPES: its
  // settings carry per-tenant M365 library mappings with no owning org on a
  // partner-wide policy, and featureLinks.ts 400s the link at write time. An
  // audit sweep for #2930 will land on this resolver and see an org-only
  // predicate that looks like the same bug — this test says it isn't.
  it('is still declared org-scoped-only in the shared constant', () => {
    expect(ORG_SCOPED_ONLY_FEATURE_TYPES.has('onedrive_helper')).toBe(true);
  });

  it('does not use the dual-axis ownership predicate or the partner-wide escape', async () => {
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [{
        level: 'organization',
        assignmentPriority: 1,
        settingsId: 'set-1',
        silentAccountConfig: true,
        filesOnDemand: true,
        kfmSilentOptIn: false,
        kfmFolders: [],
        kfmBlockOptOut: false,
        tenantAssociationId: null,
        restartOnChange: false,
      }],
      [], // no libraries
    ]);

    await buildOnedriveHelperConfigUpdate(DEVICE_ID);

    expect(ownershipMock).not.toHaveBeenCalled();
    expect(systemEscapeMock).not.toHaveBeenCalled();
  });
});

describe('partner-owned policies actually reach the agent payload', () => {
  it('event_log: a partner-level assignment supplies the delivered settings', async () => {
    dbMock._resetQueue([deviceRow, orgWithPartner, [], [eventLogPolicyRow('partner')]]);

    const settings = await buildEventLogConfigUpdate(DEVICE_ID);

    expect(settings.collection_interval_minutes).toBe(30);
    expect(settings.max_events_per_cycle).toBe(250);
    expect(settings.minimum_level).toBe('warning');
  });

  it('event_log: an org-level policy still outranks a partner-level one', async () => {
    // Partner-wide policies must widen coverage, not override a customer's own
    // closer assignment — partner is the LOWEST level in the hierarchy.
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [
        eventLogPolicyRow('partner'),
        { ...eventLogPolicyRow('organization'), collectionIntervalMinutes: 5, maxEventsPerCycle: 10 },
      ],
    ]);

    const settings = await buildEventLogConfigUpdate(DEVICE_ID);

    expect(settings.collection_interval_minutes).toBe(5);
    expect(settings.max_events_per_cycle).toBe(10);
  });

  it('event_log: sends only the winning policy providers, never their union', async () => {
    dbMock._resetQueue([deviceRow, orgWithPartner, [], [
      { ...eventLogPolicyRow('partner'), applicationProviders: ['Partner Provider'] },
      { ...eventLogPolicyRow('organization'), applicationProviders: ['Dell UPS Local Node Manager'] },
    ]]);
    expect((await buildEventLogConfigUpdate(DEVICE_ID)).application_providers).toEqual(['Dell UPS Local Node Manager']);
  });

  it('event_log: the preloaded policy-set path also sends only the winner list', async () => {
    const policySet: DevicePolicySet = {
      deviceId: DEVICE_ID,
      hierarchy: {
        deviceId: DEVICE_ID, orgId: ORG_ID, siteId: SITE_ID, deviceRole: 'workstation', osType: 'windows',
        org: { partnerId: PARTNER_ID, type: 'customer' }, site: null, groupIds: [],
      },
      candidates: (['partner', 'organization'] as const).map((level) => ({
        assignmentId: level, level, targetId: level === 'partner' ? PARTNER_ID : ORG_ID,
        priority: 1, roleFilter: null, osFilter: null, assignmentCreatedAt: new Date(0),
        policyId: level, policyName: level,
        policyOrgId: level === 'partner' ? null : ORG_ID,
        policyPartnerId: level === 'partner' ? PARTNER_ID : null,
        parentPolicyId: null,
        links: { event_log: {
          id: level, featureType: 'event_log', featurePolicyId: null, inlineSettings: null,
          eventLog: {
            ...eventLogPolicyRow(level), id: level, minimumLevel: 'warning',
            applicationProviders: [level === 'partner' ? 'Partner Provider' : 'MSSQL$SQLEXPRESS'],
          },
          hardwareMonitoring: null, patch: null, timeSync: null, onedrive: null,
        } },
      })),
    };
    expect((await buildEventLogConfigUpdate(DEVICE_ID, { policySet })).application_providers).toEqual(['MSSQL$SQLEXPRESS']);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('event_log: sends an empty provider list when no policy applies', async () => {
    dbMock._resetQueue([deviceRow, orgWithPartner, [], []]);
    expect((await buildEventLogConfigUpdate(DEVICE_ID)).application_providers).toEqual([]);
  });

  it('event_log: sends an empty list for cached settings from the previous release', async () => {
    getRedisImpl.mockReturnValue(redisMock);
    redisMock.get.mockResolvedValueOnce(JSON.stringify({ orgId: ORG_ID, settings: eventLogPolicyRow('partner') }));
    expect((await buildEventLogConfigUpdate(DEVICE_ID, { orgId: ORG_ID })).application_providers).toEqual([]);
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  it('event_log: an assignment with a non-matching osFilter loses to a matching one', async () => {
    // Org-level assignment has osFilter = ['linux'] (mismatch for windows device).
    // Partner-level assignment has osFilter = ['windows'] (matches).
    // The org-level assignment must be filtered out despite having higher level priority.
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [
        { ...eventLogPolicyRow('partner'), osFilter: ['windows'], collectionIntervalMinutes: 30 },
        { ...eventLogPolicyRow('organization'), osFilter: ['linux'], collectionIntervalMinutes: 5 },
      ],
    ]);

    const settings = await buildEventLogConfigUpdate(DEVICE_ID);

    expect(settings.collection_interval_minutes).toBe(30);
  });

  it('event_log: an assignment with empty osFilter array matches none', async () => {
    // Org-level assignment has osFilter = [] (empty array = match-none).
    // Partner-level assignment has osFilter = null (match-all).
    // The org-level assignment must be filtered out.
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [
        { ...eventLogPolicyRow('partner'), osFilter: null, collectionIntervalMinutes: 30 },
        { ...eventLogPolicyRow('organization'), osFilter: [], collectionIntervalMinutes: 5 },
      ],
    ]);

    const settings = await buildEventLogConfigUpdate(DEVICE_ID);

    expect(settings.collection_interval_minutes).toBe(30);
  });

  it('pam: a partner-level policy enables UAC interception without any org row', async () => {
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [{ level: 'partner', assignmentPriority: 1, inlineSettings: { uacInterceptionEnabled: true } }],
      [], // pam_org_config — must not be consulted, the policy resolved
    ]);

    const result = await buildPamConfigUpdate(DEVICE_ID);

    expect(result.uacInterceptionEnabled).toBe(true);
  });

  it('reads the monitors interval without querying historical watches', async () => {
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [{ policyId: 'policy-1', parentPolicyId: null, level: 'partner', assignmentPriority: 1 }],
      [{ policyId: 'policy-1', checkIntervalSeconds: 90 }],
      // resolveMonitorDerivedWatches runs its OWN resolveMonitorsForDevice
      // pass after the interval lookup above (#5677's discriminated
      // result correctly tells device-not-found apart from device-found-
      // zero-monitors, so this scenario's device/org/group/assignment reads
      // must be queued too, or the resolver reads past the end of the queue
      // and mistakes that for a vanished device).
      deviceRow,
      orgWithPartner,
      [],
      [], // no monitor assignments — resolves to zero monitor-derived watches
    ]);

    const result = await buildMonitoringConfigUpdate(DEVICE_ID);

    const tables = dbMock.select.mock.results.map(r => r.value.from.mock.calls[0]?.[0]);
    expect(tables).not.toContain(configPolicyMonitoringWatches);
    expect(tables).toContain(configPolicyFeatureLinks);
    expect(eqMock).toHaveBeenCalledWith(configPolicyFeatureLinks.featureType, 'monitors');
    expect(eqMock).not.toHaveBeenCalledWith(configPolicyEffectiveFeatureLinks.featureType, 'monitoring');
    expect(result).toEqual({ check_interval_seconds: 90, watches: [] });
  });

  it('monitoring: the interval read stays in the caller context', async () => {
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [{ policyId: 'policy-1', parentPolicyId: null, level: 'partner', assignmentPriority: 1 }],
      [{ policyId: 'policy-1', checkIntervalSeconds: 90 }],
      // resolveMonitorDerivedWatches's own resolveMonitorsForDevice pass —
      // device found, zero monitor assignments (see #5677 comment above).
      // This test only asserts systemEscapeMock, but leaving the queue
      // short here would silently exercise the device_missing path instead
      // of the intended "policy resolved, monitors resolved empty" one.
      deviceRow,
      orgWithPartner,
      [],
      [],
    ]);

    await buildMonitoringConfigUpdate(DEVICE_ID);

    expect(systemEscapeMock).not.toHaveBeenCalled();
  });
});

describe('monitoring: a matched policy with zero enabled watches (#2949)', () => {
  // A winning policy row with no enabled watches ("clear all watches") is a
  // different fact than "no policy matched at all" — collapsing both to `null`
  // means heartbeat.ts omits monitoring_settings from the payload entirely, and
  // the agent (which handles an empty watches array fine — see
  // agent/internal/monitoring/monitor.go ApplyConfig) never learns to clear out
  // watches it was told about on a previous heartbeat.
  it('returns an object with an empty watches array, not null', async () => {
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [{ policyId: 'policy-1', parentPolicyId: null, level: 'organization', assignmentPriority: 1 }],
      [{ policyId: 'policy-1', checkIntervalSeconds: 90 }],
      // resolveMonitorDerivedWatches's own resolveMonitorsForDevice pass —
      // device found, zero monitor assignments (see #5677 comment above).
      deviceRow,
      orgWithPartner,
      [],
      [],
    ]);

    const result = await buildMonitoringConfigUpdate(DEVICE_ID);

    expect(result).not.toBeNull();
    expect(result?.check_interval_seconds).toBe(90);
    expect(result?.watches).toEqual([]);
  });

  it('sends an explicit empty config (not null) when no policy row matches at all — the deleted/unassigned policy clear (#2949)', async () => {
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [], // no assignment/policy rows matched
      // resolveMonitorDerivedWatches's own resolveMonitorsForDevice pass —
      // device found, zero monitor assignments — so the empty result below
      // is genuinely "no policy and no monitors", not a device_missing
      // false positive from an exhausted queue.
      deviceRow,
      orgWithPartner,
      [],
      [],
    ]);

    const result = await buildMonitoringConfigUpdate(DEVICE_ID);

    expect(result).toEqual({ check_interval_seconds: 60, watches: [] });
  });

  it('caches the empty-watches result via redis.set, same as any other match', async () => {
    // `buildMonitoringConfigUpdate` only skips caching on a null resolution
    // ("quick policy activation"); an empty-watches object is a real match and
    // must be cached like any other, or a rapid heartbeat retry would re-run
    // the resolver queries needlessly.
    getRedisImpl.mockReturnValue(redisMock);
    dbMock._resetQueue([
      deviceRow,
      orgWithPartner,
      [],
      [{ policyId: 'policy-1', parentPolicyId: null, level: 'organization', assignmentPriority: 1 }],
      [{ policyId: 'policy-1', checkIntervalSeconds: 90 }],
      // resolveMonitorDerivedWatches's own resolveMonitorsForDevice pass —
      // device found, zero monitor assignments (see #5677 comment above).
      deviceRow,
      orgWithPartner,
      [],
      [],
    ]);

    const result = await buildMonitoringConfigUpdate(DEVICE_ID, { orgId: ORG_ID });

    expect(result?.watches).toEqual([]);
    expect(redisMock.set).toHaveBeenCalledWith(
      `monitoring:settings:v2:device:${DEVICE_ID}`,
      JSON.stringify({ orgId: ORG_ID, settings: { check_interval_seconds: 90, watches: [] } }),
      'EX',
      120,
    );
  });
});

describe('OneDrive: DB phase captures, Graph phase never reads the DB (#8142)', () => {
  const graphLib = {
    id: 'lib-row-1', settingsId: 'set-1', orgId: ORG_ID, libraryId: 'lib-1', displayName: 'Docs', siteUrl: null,
    siteId: null, webId: null, listId: null, targetingMode: 'graph_group', groupId: 'G-1', groupName: null,
    hiveScope: 'hkcu', sortOrder: 0, enabled: true,
  };
  const base = {
    silentAccountConfig: true, filesOnDemand: true, kfmSilentOptIn: false, kfmFolders: [],
    kfmBlockOptOut: false, tenantAssociationId: null, restartOnChange: false,
  };
  const connection = { orgId: ORG_ID, clientId: 'c-1' };

  beforeEach(() => {
    vi.mocked(resolveUserGroupMembershipCached).mockReset();
    vi.mocked(peekUserGroupMembershipCached).mockReset().mockReturnValue(null);
    loadConnectionMock.mockReset().mockResolvedValue(null);
  });

  it('DB phase: captures hits, and loads the connection only because one UPN missed', async () => {
    dbMock._resetQueue([
      deviceRow, orgWithPartner, [],
      [{ level: 'organization', assignmentPriority: 1, settingsId: 'set-1', ...base }],
      [graphLib],
      [{ signedInUpns: ['a@contoso.com', 'b@contoso.com'] }],
    ]);
    const hit = { kind: 'ok' as const, data: { groupIds: ['g-1'] } };
    vi.mocked(peekUserGroupMembershipCached).mockImplementation((_org, upn) => (upn === 'a@contoso.com' ? hit : null));
    loadConnectionMock.mockResolvedValueOnce(connection);

    const plan = await loadOnedriveHelperConfigPlan(DEVICE_ID);

    expect(plan?.upnLookups).toEqual([{ upn: 'a@contoso.com', cached: hit }, { upn: 'b@contoso.com', cached: null }]);
    expect(plan?.connection).toEqual(connection);
    expect(loadConnectionMock).toHaveBeenCalledWith(ORG_ID);
    expect(resolveUserGroupMembershipCached).not.toHaveBeenCalled();
  });

  it('DB phase: every UPN a hit -> no connection read', async () => {
    dbMock._resetQueue([
      deviceRow, orgWithPartner, [],
      [{ level: 'organization', assignmentPriority: 1, settingsId: 'set-1', ...base }],
      [graphLib],
      [{ signedInUpns: ['a@contoso.com'] }],
    ]);
    vi.mocked(peekUserGroupMembershipCached).mockReturnValue({ kind: 'ok', data: { groupIds: ['g-1'] } });
    const plan = await loadOnedriveHelperConfigPlan(DEVICE_ID);
    expect(plan?.connection).toBeNull();
    expect(loadConnectionMock).not.toHaveBeenCalled();
  });

  it('Graph phase: a captured hit is used even if the cache has since expired; a miss uses the preloaded connection; zero DB', async () => {
    const plan: OnedriveConfigPlan = {
      deviceId: DEVICE_ID, orgId: ORG_ID, base, libs: [graphLib as never],
      upnLookups: [
        { upn: 'a@contoso.com', cached: { kind: 'ok', data: { groupIds: ['g-1'] } } },
        { upn: 'b@contoso.com', cached: null },
      ],
      connection: connection as never,
    };
    vi.mocked(resolveUserGroupMembershipCached).mockResolvedValueOnce({ kind: 'ok', data: { groupIds: ['{G-1}'] } });
    dbMock.select.mockClear();

    const out = await finishOnedriveHelperConfig(plan);

    expect(out.libraries[0]!.allowedUpns).toEqual(['a@contoso.com', 'b@contoso.com']);
    expect(resolveUserGroupMembershipCached).toHaveBeenCalledTimes(1);
    expect(resolveUserGroupMembershipCached).toHaveBeenCalledWith(ORG_ID, 'b@contoso.com', { connection });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(loadConnectionMock).not.toHaveBeenCalled();
  });
});
