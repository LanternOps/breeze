import { describe, expect, it } from 'vitest';
import {
  automationQueueJobDataSchema,
  backupProcessResultSchema,
  deviceAdjacencySchema,
  discoveryQueueJobDataSchema,
  fdbEntrySchema,
  sensitiveDataQueueJobDataSchema,
  desktopSessionFinalizationJobDataSchema,
  routeEventJobDataSchema,
  deliverEventJobDataSchema,
  scriptReviewQueueJobDataSchema,
  scriptVerifyQueueJobDataSchema,
} from './queueSchemas';
import { commandResultSchema } from '../routes/agents/schemas';
import { normalizeDiscoveryHosts } from '../services/commandResultHandlers';

describe('desktopSessionFinalizationJobDataSchema', () => {
  const valid = {
    version: 1 as const,
    sessionId: '11111111-1111-4111-8111-111111111111',
    finalizationId: '22222222-2222-4222-8222-222222222222',
  };

  it('accepts only the versioned stable identifiers', () => {
    expect(desktopSessionFinalizationJobDataSchema.parse(valid)).toEqual(valid);
    expect(() => desktopSessionFinalizationJobDataSchema.parse({
      ...valid,
      canonicalPayload: '{}',
    })).toThrow();
  });

  it('rejects invalid identifiers and versions', () => {
    expect(() => desktopSessionFinalizationJobDataSchema.parse({
      ...valid,
      sessionId: 'not-a-uuid',
    })).toThrow();
    expect(() => desktopSessionFinalizationJobDataSchema.parse({
      ...valid,
      version: 2,
    })).toThrow();
  });
});

describe('automationQueueJobDataSchema', () => {
  const validCases: Array<{ name: string; payload: Record<string, unknown> }> = [
    {
      name: 'scan-schedules',
      payload: { type: 'scan-schedules', scanAt: '2026-06-19T00:00:00.000Z' },
    },
    {
      name: 'trigger-schedule',
      payload: {
        type: 'trigger-schedule',
        automationId: 'auto-1',
        slotKey: 'slot-1',
        scanAt: '2026-06-19T00:00:00.000Z',
      },
    },
    {
      name: 'trigger-event (minimal)',
      payload: {
        type: 'trigger-event',
        automationId: 'auto-1',
        eventType: 'device.online',
        eventTimestamp: '2026-06-19T00:00:00.000Z',
      },
    },
    {
      name: 'trigger-event (with optional eventId + eventPayload)',
      payload: {
        type: 'trigger-event',
        automationId: 'auto-1',
        eventType: 'device.online',
        eventId: 'evt-1',
        eventPayload: { deviceId: 'dev-1', nested: { ok: true } },
        eventTimestamp: '2026-06-19T00:00:00.000Z',
      },
    },
    {
      // Backward compatibility: pre-deploy execute-run jobs have no triggerContext.
      name: 'execute-run',
      payload: { type: 'execute-run', runId: 'run-1', targetDeviceIds: ['device-1'] },
    },
    {
      name: 'execute-run (with triggerContext)',
      payload: {
        type: 'execute-run',
        runId: 'run-1',
        targetDeviceIds: ['device-1'],
        triggerContext: {
          alertId: 'alert-1',
          eventId: 'evt-1',
          severity: 'critical',
          ruleId: null,
        },
      },
    },
    {
      name: 'trigger-config-policy-schedule (assignmentTargets[])',
      payload: {
        type: 'trigger-config-policy-schedule',
        configPolicyAutomationId: 'cpa-1',
        configPolicyAutomationName: 'CP Automation',
        assignmentTargets: [
          { level: 'site', targetId: 'site-1' },
          { level: 'organization', targetId: 'org-1' },
        ],
        policyId: 'pol-1',
        policyName: 'Policy',
        slotKey: 'slot-1',
        scanAt: '2026-06-19T00:00:00.000Z',
      },
    },
    {
      // Pre-deploy Redis-resident jobs carry the legacy single-target fields and
      // no assignmentTargets[] array — these MUST still parse after this change.
      name: 'trigger-config-policy-schedule (legacy single-target backward-compat)',
      payload: {
        type: 'trigger-config-policy-schedule',
        configPolicyAutomationId: 'cpa-1',
        configPolicyAutomationName: 'CP Automation',
        assignmentLevel: 'device',
        assignmentTargetId: 'dev-1',
        policyId: 'pol-1',
        policyName: 'Policy',
        slotKey: 'slot-1',
        scanAt: '2026-06-19T00:00:00.000Z',
      },
    },
    {
      name: 'execute-config-policy-run',
      payload: {
        type: 'execute-config-policy-run',
        configPolicyAutomationId: 'cpa-1',
        configPolicyId: 'pol-1',
        runId: '99999999-9999-4999-8999-999999999999',
      },
    },
    {
      // Queued before the run row was written first: still parses, and the
      // worker refuses it for naming no run.
      name: 'pre-deploy execute-config-policy-run',
      payload: {
        type: 'execute-config-policy-run',
        configPolicyAutomationId: 'cpa-1',
        targetDeviceIds: ['dev-1', 'dev-2'],
        triggeredBy: 'schedule:slot-1',
      },
    },
  ];

  it.each(validCases)('accepts a valid $name job', ({ payload }) => {
    expect(automationQueueJobDataSchema.parse(payload)).toEqual(payload);
  });

  const malformedCases: Array<{ name: string; payload: Record<string, unknown> }> = [
    {
      name: 'scan-schedules missing scanAt',
      payload: { type: 'scan-schedules' },
    },
    {
      name: 'trigger-schedule with empty automationId',
      payload: { type: 'trigger-schedule', automationId: '', slotKey: 's', scanAt: 'now' },
    },
    {
      name: 'trigger-event missing eventTimestamp',
      payload: { type: 'trigger-event', automationId: 'a', eventType: 'e' },
    },
    {
      name: 'execute-run with empty runId and unexpected key',
      payload: { type: 'execute-run', runId: '', unexpected: true },
    },
    {
      name: 'execute-run with an out-of-enum triggerContext severity',
      payload: {
        type: 'execute-run',
        runId: 'run-1',
        triggerContext: {
          alertId: 'alert-1',
          eventId: 'evt-1',
          severity: 'urgent',
          ruleId: 'rule-1',
        },
      },
    },
    {
      name: 'execute-run with an unknown key inside triggerContext',
      payload: {
        type: 'execute-run',
        runId: 'run-1',
        triggerContext: {
          alertId: 'alert-1',
          eventId: 'evt-1',
          severity: 'high',
          ruleId: 'rule-1',
          unexpected: true,
        },
      },
    },
    {
      name: 'trigger-config-policy-schedule with an out-of-enum level',
      payload: {
        type: 'trigger-config-policy-schedule',
        configPolicyAutomationId: 'cpa-1',
        configPolicyAutomationName: 'CP Automation',
        assignmentTargets: [{ level: 'bogus-level', targetId: 'x' }],
        policyId: 'pol-1',
        policyName: 'Policy',
        slotKey: 'slot-1',
        scanAt: 'now',
      },
    },
    {
      name: 'trigger-config-policy-schedule with an out-of-enum legacy assignmentLevel',
      payload: {
        type: 'trigger-config-policy-schedule',
        configPolicyAutomationId: 'cpa-1',
        configPolicyAutomationName: 'CP Automation',
        assignmentLevel: 'galaxy',
        assignmentTargetId: 'x',
        policyId: 'pol-1',
        policyName: 'Policy',
        slotKey: 'slot-1',
        scanAt: 'now',
      },
    },
    {
      name: 'execute-config-policy-run with a run id that is not a uuid',
      payload: {
        type: 'execute-config-policy-run',
        configPolicyAutomationId: 'cpa-1',
        runId: 'not-a-uuid',
      },
    },
    {
      name: 'unknown discriminator type',
      payload: { type: 'totally-unknown' },
    },
  ];

  it.each(malformedCases)('rejects a malformed $name job', ({ payload }) => {
    expect(() => automationQueueJobDataSchema.parse(payload)).toThrow();
  });
});

describe('sensitiveDataQueueJobDataSchema', () => {
  const validCases: Array<{ name: string; payload: Record<string, unknown> }> = [
    { name: 'manual dispatch-scan', payload: { type: 'dispatch-scan', scanId: 'scan-1', origin: 'manual' } },
    {
      name: 'scheduled dispatch-scan',
      payload: {
        type: 'dispatch-scan', scanId: 'scan-1', origin: 'policy_scheduler',
        authorityGeneration: '5e2f7393-455c-4f27-86d4-30b21f708fa8',
      },
    },
    {
      name: 'schedule-policies',
      payload: { type: 'schedule-policies', scanAt: '2026-06-19T00:00:00.000Z' },
    },
  ];

  it.each(validCases)('accepts a valid $name job', ({ payload }) => {
    expect(sensitiveDataQueueJobDataSchema.parse(payload)).toEqual(payload);
  });

  const malformedCases: Array<{ name: string; payload: Record<string, unknown> }> = [
    { name: 'dispatch-scan with empty scanId', payload: { type: 'dispatch-scan', scanId: '' } },
    { name: 'legacy dispatch-scan with no origin', payload: { type: 'dispatch-scan', scanId: 'scan-1' } },
    {
      name: 'scheduled dispatch-scan with no generation',
      payload: { type: 'dispatch-scan', scanId: 'scan-1', origin: 'policy_scheduler' },
    },
    { name: 'schedule-policies missing scanAt', payload: { type: 'schedule-policies' } },
    {
      name: 'schedule-policies with an unexpected key',
      payload: { type: 'schedule-policies', scanAt: 'now', unexpected: true },
    },
    { name: 'unknown discriminator type', payload: { type: 'nope' } },
  ];

  it.each(malformedCases)('rejects a malformed $name job', ({ payload }) => {
    expect(() => sensitiveDataQueueJobDataSchema.parse(payload)).toThrow();
  });
});

describe('backupProcessResultSchema — system_image manifest passthrough', () => {
  // Regression guard: this strict schema previously lacked backupType/
  // systemStateManifest, so enqueueBackupResults threw an unrecognized_keys
  // ZodError and the system_image job hung in "running" forever.
  it('accepts a system_image result carrying backupType + systemStateManifest', () => {
    const result = backupProcessResultSchema.parse({
      status: 'completed',
      snapshotId: 'snap-1',
      filesBackedUp: 13,
      bytesBackedUp: 103,
      backupType: 'system_image',
      systemStateManifest: {
        platform: 'windows',
        osVersion: 'Windows Server 2022',
        artifacts: [{ name: 'registry_SYSTEM', category: 'registry' }],
        hardwareProfile: { cpuCores: 4, totalMemoryMB: 8192 },
      },
    });
    expect(result.backupType).toBe('system_image');
    // The record is open — arbitrary manifest keys survive intact.
    expect((result.systemStateManifest as { platform: string }).platform).toBe('windows');
  });

  it('allows an unmodeled manifest key (open record) without failing the job', () => {
    expect(() =>
      backupProcessResultSchema.parse({
        status: 'completed',
        systemStateManifest: { platform: 'windows', someFutureField: { nested: true } },
      }),
    ).not.toThrow();
  });

  it('still rejects an unknown TOP-LEVEL key (schema is .strict())', () => {
    // The manifest is permissive, but the result envelope is not — a new
    // top-level field must be declared or the whole job fails validation.
    expect(() =>
      backupProcessResultSchema.parse({ status: 'completed', bogusTopLevel: true }),
    ).toThrow();
  });

  it('accepts a null systemStateManifest (file/mssql/hyperv results)', () => {
    expect(() =>
      backupProcessResultSchema.parse({ status: 'completed', systemStateManifest: null }),
    ).not.toThrow();
  });

  it('accepts layoutManifest + bareMetal (strict schema must declare them)', () => {
    const result = backupProcessResultSchema.parse({
      status: 'completed',
      snapshotId: 'snap-1',
      layoutManifest: { schemaVersion: 1, platform: 'linux', disks: [] },
      bareMetal: { restorable: true, reasons: [] },
    });
    expect(result.bareMetal).toEqual({ restorable: true, reasons: [] });
    expect((result.layoutManifest as { platform: string }).platform).toBe('linux');
  });
});

describe('backupProcessResultSchema — W02 content-less entries (symlink/dir)', () => {
  it('accepts symlink/dir file entries with an empty backupPath and rejects an empty backupPath on a plain file', () => {
    const result = backupProcessResultSchema.parse({
      status: 'completed',
      snapshotId: 'snap-1',
      snapshot: {
        id: 'snap-1',
        files: [
          { sourcePath: '/bin', backupPath: '', kind: 'symlink', linkTarget: 'usr/bin' },
          { sourcePath: '/var/empty', backupPath: '', kind: 'dir' },
          { sourcePath: '/etc/hosts', backupPath: 'snapshots/snap-1/files/path_0/etc/hosts' },
        ],
      },
    });
    expect(result.snapshot?.files?.[0]).toMatchObject({ kind: 'symlink', linkTarget: 'usr/bin' });
    expect(() =>
      backupProcessResultSchema.parse({
        status: 'completed',
        snapshot: { id: 'snap-1', files: [{ sourcePath: '/x', backupPath: '' }] },
      }),
    ).toThrow();
  });
});

describe('backupProcessResultSchema — incremental dedup + partial-success passthrough', () => {
  // Regression guard: same failure mode as the system_image block above — the
  // strict schema (and the WS enqueue call) lacked referencedFiles/
  // referencedBytes/errorCount, so an incremental job's upload savings and
  // partial-failure count were silently dropped whenever Redis was available
  // (the inline no-Redis fallback spread the full result and kept them).
  it('accepts and preserves referencedFiles/referencedBytes/errorCount', () => {
    const result = backupProcessResultSchema.parse({
      status: 'completed',
      snapshotId: 'snap-2',
      filesBackedUp: 15,
      bytesBackedUp: 14614591,
      referencedFiles: 13,
      referencedBytes: 14351000,
      errorCount: 2,
    });
    expect(result.referencedFiles).toBe(13);
    expect(result.referencedBytes).toBe(14351000);
    expect(result.errorCount).toBe(2);
  });

  it('leaves the fields undefined when omitted (legacy agent / full backup)', () => {
    const result = backupProcessResultSchema.parse({ status: 'completed' });
    expect(result.referencedFiles).toBeUndefined();
    expect(result.referencedBytes).toBeUndefined();
    expect(result.errorCount).toBeUndefined();
  });
});

describe('discovery process-results adjacency', () => {
  const base = {
    type: 'process-results' as const,
    jobId: 'job-1', orgId: 'org-1', siteId: 'site-1',
    hosts: [], hostsScanned: 0, hostsDiscovered: 0,
  };
  it('accepts an adjacency block with lldp/cdp/fdb', () => {
    const parsed = discoveryQueueJobDataSchema.parse({
      ...base,
      adjacency: [{
        sourceDeviceIp: '10.0.0.1', sourceChassisId: 'aa:bb:cc:dd:ee:ff',
        lldp: [{ localPort: '1', remoteChassisId: 'a1:b2:c3:d4:e5:f6', remotePortId: 'Gi0/1', remoteSysName: 'core' }],
        cdp: [], fdb: [],
      }],
    });
    expect(parsed.type).toBe('process-results');
  });
  it('accepts a payload without adjacency (optional)', () => {
    expect(() => discoveryQueueJobDataSchema.parse(base)).not.toThrow();
  });
  it('carries a guarded result\'s verifiedNetwork and refuses a malformed one (#12369)', () => {
    const verifiedNetwork = {
      networkId: '6c1d2e3f-4a5b-4c6d-8e7f-001122334455', gatewayId: '7c1d2e3f-4a5b-4c6d-8e7f-001122334455',
      gatewayAddress: '192.168.1.1', gatewayMac: 'a4:2b:b0:11:22:9c', interfaceName: 'Ethernet',
    };
    expect(discoveryQueueJobDataSchema.parse({ ...base, verifiedNetwork })).toMatchObject({ verifiedNetwork });
    expect(() => discoveryQueueJobDataSchema.parse({ ...base, verifiedNetwork: { ...verifiedNetwork, gatewayMac: 'A4:2B:B0:11:22:9C' } }))
      .toThrow();
  });
});

describe('fdb adjacency schema (Phase 2)', () => {
  it('parses a DeviceAdjacency with a fully-populated fdb entry', () => {
    const parsed = deviceAdjacencySchema.parse({
      sourceDeviceIp: '10.0.0.1',
      lldp: [],
      cdp: [],
      fdb: [{ mac: 'aa:bb:cc:dd:ee:ff', bridgePort: 5, ifName: 'Gi0/5', vlan: 100 }],
    });
    expect(parsed.fdb).toHaveLength(1);
    expect(parsed.fdb[0]).toEqual({ mac: 'aa:bb:cc:dd:ee:ff', bridgePort: 5, ifName: 'Gi0/5', vlan: 100 });
  });

  it('rejects an fdb entry with an extra unknown key (.strict())', () => {
    expect(() =>
      fdbEntrySchema.parse({ mac: 'aa:bb:cc:dd:ee:ff', bridgePort: 5, unexpected: true }),
    ).toThrow();
  });

  it('defaults fdb to [] when omitted', () => {
    const parsed = deviceAdjacencySchema.parse({
      sourceDeviceIp: '10.0.0.1',
      lldp: [],
      cdp: [],
    });
    expect(parsed.fdb).toEqual([]);
  });
});

// #3000: backupProcessResultSchema is .strict(), so the agent's own terminal
// status must be declared or the whole queue job fails validation and the
// backup result is lost. It rides a DISTINCT key because `status` on this
// payload already means the outer completed/failed command status.
describe('backupProcessResultSchema — agentStatus (#3000)', () => {
  it('carries agentStatus alongside the outer status', () => {
    const parsed = backupProcessResultSchema.parse({
      status: 'completed',
      agentStatus: 'partial',
      snapshotId: 'snap-1',
      errorCount: 21,
    });
    expect(parsed.status).toBe('completed');
    expect(parsed.agentStatus).toBe('partial');
  });

  it('stays valid when a legacy agent sends no agentStatus', () => {
    const parsed = backupProcessResultSchema.parse({ status: 'completed', snapshotId: 'snap-1' });
    expect(parsed.agentStatus).toBeUndefined();
  });

  it('carries vssMetadata across the .strict() boundary (#3027)', () => {
    // The schema is .strict(), so an undeclared top-level key throws inside
    // enqueueBackupResults BEFORE queue.add — the whole terminal result would
    // be lost, not just the diagnostics.
    const parsed = backupProcessResultSchema.parse({
      status: 'completed',
      snapshotId: 'snap-1',
      vssMetadata: { shadowCopyId: 'set-1', unprotectedVolumes: ['D:\\'] },
    });
    expect(parsed.vssMetadata).toEqual({ shadowCopyId: 'set-1', unprotectedVolumes: ['D:\\'] });
  });

  it('never rejects the queue payload over a malformed vssMetadata', () => {
    // Same reasoning as the ingress schema: this parse throws before the job is
    // enqueued, so a shape assertion here would discard the snapshot id and
    // counters over a diagnostics blob. Bounding happens at the DB write.
    for (const vssMetadata of [{ writers: 'not-an-array' }, 'bare string', 7, [], null]) {
      const parsed = backupProcessResultSchema.safeParse({
        status: 'completed',
        snapshotId: 'snap-1',
        vssMetadata,
      });
      expect(parsed.success).toBe(true);
      expect(parsed.success && parsed.data.snapshotId).toBe('snap-1');
    }
  });
});

// Wave 3.5c dispatch queue (#4085 task 5).
describe('routeEventJobDataSchema', () => {
  const baseEvent = {
    id: 'evt-1',
    type: 'device.online',
    orgId: 'org-1',
    source: 'unit-test',
    priority: 'normal' as const,
    payload: { deviceId: 'dev-1' },
    metadata: { timestamp: '2026-08-26T00:00:00.000Z' },
  };

  it('accepts a valid shadow-mode route-event job', () => {
    const payload = {
      v: 1 as const,
      mode: 'shadow' as const,
      event: baseEvent,
      matchedSubscriberIds: ['automation-worker', 'webhook-delivery'],
      queueSubscriberIds: ['automation-worker', 'webhook-delivery'],
    };
    expect(routeEventJobDataSchema.parse(payload)).toEqual(payload);
  });

  it('accepts a valid enforce-mode job with a proper subset queueSubscriberIds', () => {
    const payload = {
      v: 1 as const,
      mode: 'enforce' as const,
      event: baseEvent,
      matchedSubscriberIds: ['automation-worker', 'webhook-delivery'],
      queueSubscriberIds: ['webhook-delivery'],
    };
    expect(routeEventJobDataSchema.parse(payload)).toEqual(payload);
  });

  it('accepts optional siteId/audienceUserId and open payload/correlation fields on the event', () => {
    const payload = {
      v: 1 as const,
      mode: 'shadow' as const,
      event: {
        ...baseEvent,
        siteId: 'site-1',
        audienceUserId: 'user-1',
        payload: { nested: { anything: true } },
        metadata: { ...baseEvent.metadata, correlationId: 'c-1', causationId: 'ca-1', userId: 'u-1' },
      },
      matchedSubscriberIds: [],
      queueSubscriberIds: [],
    };
    expect(() => routeEventJobDataSchema.parse(payload)).not.toThrow();
  });

  it('rejects an unknown subscriber id (drift guard against eventSubscriberIds.ts)', () => {
    const payload = {
      v: 1 as const,
      mode: 'shadow' as const,
      event: baseEvent,
      matchedSubscriberIds: ['not-a-real-subscriber'],
      queueSubscriberIds: [],
    };
    expect(() => routeEventJobDataSchema.parse(payload)).toThrow();
  });

  it('rejects an unknown top-level key (.strict())', () => {
    const payload = {
      v: 1 as const,
      mode: 'shadow' as const,
      event: baseEvent,
      matchedSubscriberIds: [],
      queueSubscriberIds: [],
      unexpected: true,
    };
    expect(() => routeEventJobDataSchema.parse(payload)).toThrow();
  });

  it('rejects an unknown top-level key on the nested event (.strict())', () => {
    const payload = {
      v: 1 as const,
      mode: 'shadow' as const,
      event: { ...baseEvent, unexpectedField: 'nope' },
      matchedSubscriberIds: [],
      queueSubscriberIds: [],
    };
    expect(() => routeEventJobDataSchema.parse(payload)).toThrow();
  });

  it('rejects a version other than 1 and a mode outside shadow|enforce', () => {
    expect(() =>
      routeEventJobDataSchema.parse({
        v: 2,
        mode: 'shadow',
        event: baseEvent,
        matchedSubscriberIds: [],
        queueSubscriberIds: [],
      }),
    ).toThrow();
    expect(() =>
      routeEventJobDataSchema.parse({
        v: 1,
        mode: 'off',
        event: baseEvent,
        matchedSubscriberIds: [],
        queueSubscriberIds: [],
      }),
    ).toThrow();
  });
});

describe('deliverEventJobDataSchema', () => {
  const baseEvent = {
    id: 'evt-1',
    type: 'alert.triggered',
    orgId: 'org-1',
    source: 'unit-test',
    priority: 'high' as const,
    payload: { alertId: 'a-1' },
    metadata: { timestamp: '2026-08-26T00:00:00.000Z' },
  };

  it('accepts a valid deliver-event job for a known subscriber', () => {
    const payload = { v: 1 as const, subscriberId: 'webhook-delivery' as const, event: baseEvent };
    expect(deliverEventJobDataSchema.parse(payload)).toEqual(payload);
  });

  it('rejects an unknown subscriberId', () => {
    expect(() =>
      deliverEventJobDataSchema.parse({ v: 1, subscriberId: 'bogus-subscriber', event: baseEvent }),
    ).toThrow();
  });

  it('rejects an unknown top-level key (.strict())', () => {
    expect(() =>
      deliverEventJobDataSchema.parse({
        v: 1,
        subscriberId: 'webhook-delivery',
        event: baseEvent,
        unexpected: true,
      }),
    ).toThrow();
  });
});

// Tool catalog W04 (#5219), Decision 14: events published inside a flow frame
// carry metadata.flowRunId / flowChainDepth. The metadata schema is .strict(),
// so without these keys every such event would fail at dequeue in 'enforce'.
describe('route/deliver event job schemas accept flow ancestry metadata', () => {
  const RUN_ID = '0b5b3f0e-6a55-4a59-9d8e-3c2b1a000001';
  const flowEvent = {
    id: 'evt-1',
    type: 'alert.resolved',
    orgId: 'org-1',
    source: 'unit-test',
    priority: 'normal' as const,
    payload: { alertId: 'a-1' },
    metadata: { timestamp: '2026-08-26T00:00:00.000Z', flowRunId: RUN_ID, flowChainDepth: 2 },
  };

  it('both keys survive parse on a route-event job', () => {
    const parsed = routeEventJobDataSchema.parse({
      v: 1, mode: 'enforce', event: flowEvent, matchedSubscriberIds: [], queueSubscriberIds: [],
    });
    expect(parsed.event.metadata).toEqual(flowEvent.metadata);
  });

  it('both keys survive parse on a deliver-event job', () => {
    const parsed = deliverEventJobDataSchema.parse({ v: 1, subscriberId: 'webhook-delivery', event: flowEvent });
    expect(parsed.event.metadata.flowRunId).toBe(RUN_ID);
    expect(parsed.event.metadata.flowChainDepth).toBe(2);
  });

  it.each([-1, 4, 1.5])('refuses flowChainDepth %s (0..3 integers only)', (depth) => {
    expect(() => deliverEventJobDataSchema.parse({
      v: 1, subscriberId: 'webhook-delivery', event: { ...flowEvent, metadata: { ...flowEvent.metadata, flowChainDepth: depth } },
    })).toThrow();
  });

  it('refuses a non-uuid flowRunId', () => {
    expect(() => deliverEventJobDataSchema.parse({
      v: 1, subscriberId: 'webhook-delivery', event: { ...flowEvent, metadata: { ...flowEvent.metadata, flowRunId: 'run-1' } },
    })).toThrow();
  });
});

describe('flowRunJobDataSchema (flow-runs queue payload)', () => {
  it('accepts { runId: uuid } and nothing else', async () => {
    const { flowRunJobDataSchema } = await import('./queueSchemas');
    const runId = '0b5b3f0e-6a55-4a59-9d8e-3c2b1a000001';
    expect(flowRunJobDataSchema.parse({ runId })).toEqual({ runId });
    expect(() => flowRunJobDataSchema.parse({ runId: 'x' })).toThrow();
    expect(() => flowRunJobDataSchema.parse({ runId, extra: 1 })).toThrow();
  });
});

describe('backupProcessResultSchema snapshot files (D12)', () => {
  it('accepts the originalPath a VSS-backed Windows agent sends alongside the shadow sourcePath', async () => {
    const { backupProcessResultSchema } = await import('./queueSchemas');
    const parsed = backupProcessResultSchema.safeParse({
      status: 'completed',
      snapshot: {
        id: 'snapshot-20260909T191123Z-4faf7e45',
        timestamp: '2026-09-09T19:11:23.000Z',
        size: 10,
        files: [{
          sourcePath: '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy1\\assure\\src\\x',
          originalPath: 'C:\\assure\\src\\x',
          backupPath: 'snapshots/snapshot-20260909T191123Z-4faf7e45/files/path_0/assure/src/x.gz',
          size: 10,
          modTime: '2026-09-09T19:11:23.000Z',
        }],
      },
    });
    // originalPath (D12) must not be rejected by the strict queue schema — a
    // rejection here silently leaves the job running forever.
    expect(parsed.success, JSON.stringify(parsed.success ? null : parsed.error.issues)).toBe(true);
  });
});


describe('script review and verify job data', () => {
  const review = { proposalId: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222', attempt: 1 };
  const verify = { proposalId: '11111111-1111-4111-8111-111111111111', executionId: '33333333-3333-4333-8333-333333333333', attempt: 1 };

  it('accepts exactly the fields the producers send', () => {
    expect(scriptReviewQueueJobDataSchema.parse(review)).toEqual(review);
    expect(scriptVerifyQueueJobDataSchema.parse(verify)).toEqual(verify);
  });

  it('rejects a job carrying any extra field', () => {
    expect(scriptReviewQueueJobDataSchema.safeParse({ ...review, deviceId: 'x' }).success).toBe(false);
    expect(scriptVerifyQueueJobDataSchema.safeParse({ ...verify, orgId: 'x' }).success).toBe(false);
  });
});

describe('discovery process-results web check (#15481)', () => {
  const checkedAt = '2026-12-28T10:00:00.123456789+02:00';
  const parsePort = (entry: Record<string, unknown>) => {
    const parsed = discoveryQueueJobDataSchema.parse({
      type: 'process-results', jobId: 'job-1', orgId: 'o', siteId: 's', hostsScanned: 1, hostsDiscovered: 1,
      hosts: [{ ip: '10.0.0.5', assetType: 'unknown', methods: ['port_scan'], openPorts: [entry] }],
    });
    if (parsed.type !== 'process-results') throw new Error('unexpected job type');
    return parsed.hosts[0]!.openPorts![0]!;
  };

  it.each([
    ['checked, no web server', null],
    ['http', { scheme: 'http', checkedAt }],
    ['https with a trusted certificate', { scheme: 'https', tls: 'trusted', checkedAt }],
    ['https with an untrusted certificate', { scheme: 'https', tls: 'untrusted', checkedAt }],
    ['https without a certificate verdict', { scheme: 'https', checkedAt: '2026-12-28T10:00:00Z' }],
  ])('keeps a valid web value: %s', (_name, web) => {
    expect(parsePort({ port: 443, service: 'https', web })).toEqual({ port: 443, service: 'https', web });
  });

  it('adds no web key to a port an older agent sent', () => {
    expect(Object.keys(parsePort({ port: 443, service: 'https' }))).toEqual(['port', 'service']);
  });

  it.each([
    ['unknown scheme', { scheme: 'ftp', checkedAt }],
    ['unknown tls verdict', { scheme: 'https', tls: 'expired', checkedAt }],
    ['tls on http', { scheme: 'http', tls: 'trusted', checkedAt }],
    ['missing time', { scheme: 'http' }],
    ['impossible time', { scheme: 'http', checkedAt: '2026-13-45T10:00:00Z' }],
    ['oversized time', { scheme: 'http', checkedAt: `2026-12-28T10:00:00.${'1'.repeat(5000)}Z` }],
    ['unknown field', { scheme: 'http', checkedAt, title: 'x'.repeat(5000) }],
    ['not an object', 'yes'],
  ])('drops only an unusable web value: %s', (_name, web) => {
    const port = parsePort({ port: 8443, service: 'https-alt', web });
    // As the queue stores it: the key is gone ("not checked"), not null ("no web server").
    expect(JSON.parse(JSON.stringify(port))).toEqual({ port: 8443, service: 'https-alt' });
  });

  it('still refuses an unknown field beside web', () => {
    expect(() => parsePort({ port: 443, service: 'https', banner: 'x' })).toThrow();
  });

  it('a web value adds at most a small fixed size to a stored port', () => {
    const longest = { scheme: 'https', tls: 'untrusted', checkedAt };
    const stored = JSON.stringify(parsePort({ port: 65535, service: '', web: longest }));
    expect(stored.length - JSON.stringify({ port: 65535, service: '' }).length).toBeLessThanOrEqual(128);
  });

  it('keeps null, [] and a missing openPorts apart through a transport, the queue and JSON', () => {
    const host = { ip: '10.0.0.5', assetType: 'unknown', methods: ['ping'] };
    const upload = commandResultSchema.parse(JSON.parse(JSON.stringify({
      status: 'completed', result: { jobId: 'job-1', hosts: [{ ...host, openPorts: null }, { ...host, openPorts: [] }, host] },
    })));
    const queued = discoveryQueueJobDataSchema.parse({
      type: 'process-results', jobId: 'job-1', orgId: 'o', siteId: 's', hostsScanned: 3, hostsDiscovered: 3,
      hosts: normalizeDiscoveryHosts((upload.result as { hosts: never[] }).hosts),
    });
    const dequeued = discoveryQueueJobDataSchema.parse(JSON.parse(JSON.stringify(queued)));
    if (dequeued.type !== 'process-results') throw new Error('unexpected job type');
    expect(dequeued.hosts.map((h) => ('openPorts' in h ? h.openPorts : 'absent'))).toEqual([null, [], 'absent']);
  });

  it('keeps one entry per port and the first 64 characters of a service', () => {
    const web = { scheme: 'http', checkedAt };
    const parsed = discoveryQueueJobDataSchema.parse({
      type: 'process-results', jobId: 'job-1', orgId: 'o', siteId: 's', hostsScanned: 1, hostsDiscovered: 1,
      hosts: [{ ip: '10.0.0.5', assetType: 'unknown', methods: ['port_scan'], openPorts: [
        { port: 80, service: 'x'.repeat(5000) }, { port: 80, service: 'http', web }, { port: 81, service: '\u{1F5A8}'.repeat(100) },
      ] }],
    });
    if (parsed.type !== 'process-results') throw new Error('unexpected job type');
    // Whole characters: half of a surrogate pair is not valid in jsonb.
    expect(parsed.hosts[0]!.openPorts).toEqual([{ port: 80, service: 'http', web }, { port: 81, service: '\u{1F5A8}'.repeat(64) }]);
    expect(parsePort({ port: 80, service: 'x'.repeat(5000) }).service).toBe('x'.repeat(64));
  });

  it('accepts openPortsPartial only as the literal true', () => {
    const parse = (extra: Record<string, unknown>) => discoveryQueueJobDataSchema.safeParse({
      type: 'process-results', jobId: 'job-1', orgId: 'o', siteId: 's', hostsScanned: 1, hostsDiscovered: 1,
      hosts: [{ ip: '10.0.0.5', assetType: 'unknown', methods: ['port_scan'], openPorts: [], ...extra }],
    });
    expect(parse({ openPortsPartial: true }).data).toMatchObject({ hosts: [{ openPortsPartial: true }] });
    expect(parse({ openPortsPartial: false }).success).toBe(false);
    expect(parse({ openPortsPartial: 'yes' }).success).toBe(false);
  });

  it('accepts openPorts as [], null and absent', () => {
    const host = { ip: '10.0.0.5', assetType: 'unknown', methods: ['ping'] };
    const parsed = discoveryQueueJobDataSchema.parse({
      type: 'process-results', jobId: 'job-1', orgId: 'o', siteId: 's', hostsScanned: 3, hostsDiscovered: 3,
      hosts: [{ ...host, openPorts: [] }, { ...host, openPorts: null }, host],
    });
    if (parsed.type !== 'process-results') throw new Error('unexpected job type');
    expect(parsed.hosts.map((h) => h.openPorts)).toEqual([[], null, undefined]);
  });
});
