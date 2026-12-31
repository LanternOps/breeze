/**
 * #14476 — a monitor alert must never go out with a literal `{{token}}`.
 * `interpolateAlertTemplate` leaves unknown tokens in place, so a template
 * that names a variable some outcome never fills ships the raw placeholder.
 *
 * Two guards:
 *  1. Every kind's title/message tokens must be something the alert pipeline
 *     provides for every triggered outcome (UNIVERSAL), or be declared as
 *     filled by that kind's handler (HANDLER_PROVIDED). A new token, or a
 *     template change to one a handler only fills sometimes, fails here.
 *  2. Antivirus, rendered through the real pipeline helpers for every
 *     triggered outcome of every check, leaves no `{{`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MONITOR_KINDS, interpolateAlertTemplate } from '@breeze/shared';

const { mockDb } = vi.hoisted(() => ({ mockDb: { select: vi.fn() } }));
vi.mock('../../../db', () => ({ db: mockDb }));
vi.mock('../../../db/schema', () => ({
  securityStatus: {
    deviceId: 'securityStatus.deviceId',
    realTimeProtection: 'securityStatus.realTimeProtection',
    definitionsDate: 'securityStatus.definitionsDate',
    threatCount: 'securityStatus.threatCount',
  },
}));

import { MONITOR_KIND_SPECS } from './index';
import { antivirusHandler } from '../../alertConditions/handlers/antivirus';
import { withMetConditionDescriptions } from '../../alertConditions';

/** Filled by alertService for every triggered alert (base context + met descriptions). */
const UNIVERSAL = new Set([
  'deviceName', 'hostname', 'osType', 'osVersion', 'ruleName', 'severity',
  'deviceId', 'evaluatedAt', 'description', 'conditionsMet', 'device',
]);

/**
 * Tokens each kind's template may use beyond UNIVERSAL. This is a declared
 * list, not derived from the handlers: it fails when someone adds a token
 * nobody declared (the #14476 shape), and is a prompt to check that the new
 * token is filled on every triggered outcome.
 */
const HANDLER_PROVIDED: Record<string, string[]> = {
  cpu: ['actualValue', 'operator', 'threshold'],
  memory: ['actualValue', 'operator', 'threshold'],
  disk: ['actualValue', 'operator', 'threshold'],
  patch_compliance: ['actualValue', 'operator', 'threshold'],
  bandwidth: ['actualValue', 'operator', 'threshold', 'direction'],
  disk_io: ['actualValue', 'operator', 'threshold', 'direction'],
  network_errors: ['actualValue', 'operator', 'threshold', 'errorType'],
  process_resource: ['actualValue', 'operator', 'threshold', 'resource', 'processName'],
  network_check: ['actualValue'],
  service: ['serviceName'],
  process: ['processName'],
  offline: ['durationMinutes'],
  event_log: ['count', 'category', 'windowMinutes'],
  cert_expiry: ['withinDays'],
  software_presence: ['name'],
  hardware_health: ['componentLabel', 'stateLabel', 'stateDetail'],
  time_sync: ['findingLabel', 'findingDetail'],
  container_image_currency: ['imageRef', 'daysBehind'],
  disk_runway: ['mountPoint', 'withinDays', 'computedFor', 'projectedFullOn'],
  // Filled from the met-handler description, nothing else.
  antivirus: [],
  backup_continuity: [],
  script: [],
  composite: [],
};

const tokensOf = (template: string) =>
  [...template.matchAll(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g)].map((m) => m[1] as string);

describe('monitor message templates (#14476)', () => {
  it('declares a provider entry for every kind', () => {
    expect(Object.keys(HANDLER_PROVIDED).sort()).toEqual([...MONITOR_KINDS].sort());
  });

  it.each([...MONITOR_KINDS])('%s: every template token is provided on every triggered outcome', (kind) => {
    const spec = MONITOR_KIND_SPECS[kind];
    const provided = new Set([...UNIVERSAL, ...(HANDLER_PROVIDED[kind] ?? [])]);
    const unfilled = [...tokensOf(spec.titleTemplate), ...tokensOf(spec.messageTemplate)]
      .filter((t) => !provided.has(t));
    expect(unfilled, `${kind} references tokens nothing fills`).toEqual([]);
  });

  describe('antivirus through the alert pipeline', () => {
    const spec = MONITOR_KIND_SPECS.antivirus;
    const checks = ['not_protected', 'realtime_disabled', 'definitions_stale', 'threats_present'] as const;
    const statuses = [
      { realTimeProtection: false, definitionsDate: new Date(0), threatCount: 3 },
      { realTimeProtection: true, definitionsDate: new Date(), threatCount: 0 },
      { realTimeProtection: null, definitionsDate: null, threatCount: 0 },
    ];

    beforeEach(() => mockDb.select.mockReset());

    it.each(checks)('%s renders no raw placeholder when it triggers', async (check) => {
      let triggered = 0;
      for (const row of statuses) {
        mockDb.select.mockReturnValue({ from: () => ({ where: () => ({ limit: () => Promise.resolve([row]) }) }) });
        const result = await antivirusHandler.evaluate({ type: 'antivirus', check, staleAfterDays: 1 }, 'd1');
        if (!result.passed) continue;
        triggered++;
        const context = withMetConditionDescriptions(
          {
            deviceName: 'HOST-1', ruleName: 'AV rule',
            ...(typeof result.actualValue === 'number' ? { actualValue: result.actualValue } : {}),
          },
          [result.description],
        );
        const message = interpolateAlertTemplate(spec.messageTemplate, context);
        expect(message, message).not.toContain('{{');
        if (typeof result.actualValue === 'number') expect(message).toContain(String(result.actualValue));
      }
      expect(triggered).toBeGreaterThan(0);
    });
  });
});
