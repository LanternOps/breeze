import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every reader of the device-keyed policy cache parses the cached entry: a
// value of the resolved shape is served as it was cached, and an entry of
// another shape is a miss (the resolver runs and its write replaces it)
// instead of reaching the agent.

const { captured } = vi.hoisted(() => ({
  captured: new Map<string, ((settings: unknown) => unknown) | undefined>(),
}));

const honest: Record<string, unknown> = {
  eventlog: {
    retentionDays: 30,
    maxEventsPerCycle: 100,
    collectCategories: ['security', 'hardware', 'application', 'system'],
    minimumLevel: 'warning',
    collectionIntervalMinutes: 15,
    rateLimitPerHour: 12000,
    applicationProviders: ['Application Error'],
  },
  monitoring: {
    check_interval_seconds: 60,
    watches: [
      {
        watch_type: 'service',
        name: 'Spooler',
        alert_on_stop: true,
        alert_after_consecutive_failures: 2,
        auto_restart: true,
        max_restart_attempts: 3,
        restart_cooldown_seconds: 300,
      },
      {
        watch_type: 'process',
        name: 'backup-agent',
        alert_on_stop: false,
        alert_after_consecutive_failures: 2,
        auto_restart: false,
        max_restart_attempts: 3,
        restart_cooldown_seconds: 300,
        cpu_threshold_percent: 90,
        memory_threshold_mb: 2048,
        threshold_duration_seconds: 120,
      },
    ],
  },
  pam: { uacInterceptionEnabled: true },
  helper: {
    enabled: true,
    showOpenPortal: true,
    showDeviceInfo: false,
    showRequestSupport: true,
    portalUrl: 'https://portal.example.test',
    lifecycleMode: 'on-demand',
    endpointMessaging: { enabled: true, allowUserReply: false },
    branding: { state: 'set', scopeId: 'scope-1', values: { displayName: 'Example IT' } },
    assistantEnabled: true,
    firstTab: 'home',
    firstRunNotice: false,
    customLinks: [{ label: 'Status', url: 'https://status.example.test' }],
  },
};

vi.mock('../../db', () => ({
  db: { select: vi.fn(), update: vi.fn(), insert: vi.fn() },
  getCurrentDbAccessContext: vi.fn(() => undefined),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  runAfterDbContextCommit: vi.fn(),
  withDbTransaction: vi.fn(async (fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../../services/devicePolicyCache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/devicePolicyCache')>()),
  devicePolicyCacheOrg: vi.fn((_deviceId: string, opts?: { orgId?: string }) => opts?.orgId ?? null),
  // A hit holding the resolved value; served through the reader's parser.
  readDevicePolicyCache: vi.fn(async (feature: string, _deviceId: string, _orgId: string | null, parse?: (s: unknown) => unknown) => {
    captured.set(feature, parse);
    const value = structuredClone(honest[feature]);
    return parse ? parse(value) : value;
  }),
  writeDevicePolicyCache: vi.fn(async () => undefined),
}));

import {
  buildMonitoringConfigUpdate,
  buildPamConfigUpdate,
  getDeviceEventLogSettings,
  resolveMonitoringConfigForDisplay,
} from './helpers';
import { buildHelperConfigUpdate, readCachedHelperSettings } from '../../services/helperSettings';
import type { EventLogSettings, MonitoringConfigUpdate } from './helpers';
import type { PamSettings } from './pamSettings';
import type { HelperSettings } from '../../services/helperSettings';

/**
 * Every field of T required, at every level. The type checker refuses a
 * fixture of this type that leaves out a field the resolved type has, so a
 * field added to the type must be added to the fixture below, and then the
 * test fails if the cache schema does not carry it (an unknown field is
 * dropped by the parser).
 */
type Complete<T> = T extends readonly (infer U)[]
  ? Complete<U>[]
  : T extends object
    ? { [K in keyof T]-?: Complete<Exclude<T[K], undefined>> }
    : T;

const complete: {
  eventlog: Complete<EventLogSettings>;
  monitoring: Complete<MonitoringConfigUpdate>;
  pam: Complete<PamSettings>;
  helper: Complete<HelperSettings>;
} = {
  eventlog: {
    retentionDays: 30,
    maxEventsPerCycle: 100,
    collectCategories: ['security', 'application'],
    minimumLevel: 'error',
    collectionIntervalMinutes: 15,
    rateLimitPerHour: 12000,
    applicationProviders: ['Application Error'],
  },
  monitoring: {
    check_interval_seconds: 60,
    watches: [{
      watch_type: 'process',
      name: 'backup-agent',
      alert_on_stop: true,
      alert_after_consecutive_failures: 2,
      auto_restart: true,
      max_restart_attempts: 3,
      restart_cooldown_seconds: 300,
      cpu_threshold_percent: 90,
      memory_threshold_mb: 2048,
      threshold_duration_seconds: 120,
    }],
  },
  pam: { uacInterceptionEnabled: false },
  helper: {
    enabled: true,
    showOpenPortal: false,
    showDeviceInfo: true,
    showRequestSupport: false,
    portalUrl: 'https://portal.example.test',
    lifecycleMode: 'always-on',
    endpointMessaging: { enabled: true, allowUserReply: true },
    branding: {
      state: 'set',
      scopeId: 'scope-2',
      values: {
        displayName: 'Example IT',
        companyName: 'Example Co',
        welcomeTitle: 'Welcome',
        welcomeMessage: 'How can we help?',
        supportLabel: 'Get help',
        portalLabel: 'Portal',
        primaryColor: '#123456',
        accentColor: '#654321',
      },
    },
    assistantEnabled: false,
    firstTab: 'home',
    firstRunNotice: true,
    customLinks: [{ label: 'Status', url: 'https://status.example.test' }],
  },
};

const DEVICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const readers: Array<[string, string, () => Promise<unknown>]> = [
  ['event log', 'eventlog', () => getDeviceEventLogSettings(DEVICE, { orgId: ORG })],
  ['monitoring (heartbeat)', 'monitoring', () => buildMonitoringConfigUpdate(DEVICE, { orgId: ORG })],
  ['monitoring (display)', 'monitoring', () => resolveMonitoringConfigForDisplay(DEVICE, ORG)],
  ['PAM', 'pam', () => buildPamConfigUpdate(DEVICE, { orgId: ORG })],
  ['helper (heartbeat read)', 'helper', () => readCachedHelperSettings(DEVICE, ORG)],
  ['helper (config update)', 'helper', () => buildHelperConfigUpdate(DEVICE, ORG)],
];

const malformed: Record<string, unknown[]> = {
  eventlog: [
    { ...(honest.eventlog as object), retentionDays: '30' },
    { ...(honest.eventlog as object), collectCategories: 'security' },
    { ...(honest.eventlog as object), minimumLevel: 'verbose' },
    null,
  ],
  monitoring: [
    { check_interval_seconds: '60', watches: [] },
    { check_interval_seconds: 60, watches: 'Spooler' },
    { check_interval_seconds: 60, watches: [{ watch_type: 'registry', name: 'x' }] },
  ],
  pam: [{ uacInterceptionEnabled: 'true' }, {}, 'enabled'],
  helper: [
    { ...(honest.helper as object), enabled: 'yes' },
    { ...(honest.helper as object), showOpenPortal: undefined },
    { ...(honest.helper as object), lifecycleMode: 'sometimes' },
    { ...(honest.helper as object), endpointMessaging: { enabled: 'on' } },
    [],
  ],
};

describe('policy-cache readers parse the cached entry', () => {
  beforeEach(() => captured.clear());

  it.each(readers)('%s: passes a parser, and serves a cached value of the resolved shape unchanged', async (_name, feature, read) => {
    const served = await read();
    expect(typeof captured.get(feature)).toBe('function');
    expect(served).toEqual(honest[feature]);
  });

  it.each(readers)('%s: a cached value with every field of the resolved type keeps every field', async (_name, feature, read) => {
    const saved = honest[feature];
    honest[feature] = complete[feature as keyof typeof complete];
    try {
      expect(await read()).toEqual(complete[feature as keyof typeof complete]);
    } finally {
      honest[feature] = saved;
    }
  });

  it.each(readers)('%s: an entry of another shape is not served', async (_name, feature, read) => {
    await read();
    const parse = captured.get(feature);
    expect(typeof parse).toBe('function');
    for (const bad of malformed[feature]!) expect(() => parse!(bad)).toThrow();
  });
});
