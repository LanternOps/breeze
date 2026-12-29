/**
 * #12956 W03b (plan D12, B26) — the deterministic audit id of an unattended
 * attempt's phase and the decision's audit row.
 *
 * The reference ids were computed outside this code base, with an
 * independent RFC 4122 version 5 implementation, from the same namespace and
 * name, so a change to the hashing is caught even if both sides moved.
 */
import { describe, expect, it } from 'vitest';
import { uuidV5 } from '../../utils/uuid';
import {
  buildWispDecisionAuditRow,
  WISP_UNATTENDED_AUDIT_NS,
  wispUnattendedAuditId,
  type WispDecisionAuditInput,
} from './unattendedAudit';
import type { WispUnattendedConsent } from './unattendedEligibility';

const INTENT = '0b2f8f1e-4c2a-4f7e-9a51-3d6b7c8e9f10';
const V5 = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('wispUnattendedAuditId', () => {
  it('the namespace is a fixed constant (ids are durable: never change it)', () => {
    expect(WISP_UNATTENDED_AUDIT_NS).toBe('9ecab9e8-835b-4f96-ac17-63b48bbfe266');
  });

  it('is the RFC 4122 v5 id of "<intent>:<phase>:<action>" under that namespace', () => {
    expect(wispUnattendedAuditId(INTENT, 'decision', 'authorized')).toBe('abcdab59-84db-52ed-9b7f-6195f79e3a12');
    expect(wispUnattendedAuditId(INTENT, 'attempt', 'sent')).toBe('9b2752bc-8acc-523b-a30e-e92999efa077');
  });

  it('is deterministic, a v5 UUID, and case-insensitive in the intent id', () => {
    const id = wispUnattendedAuditId(INTENT, 'decision', 'authorized');
    expect(id).toMatch(V5);
    expect(wispUnattendedAuditId(INTENT, 'decision', 'authorized')).toBe(id);
    expect(wispUnattendedAuditId(INTENT.toUpperCase(), 'decision', 'authorized')).toBe(id);
  });

  it('differs by intent, phase and action', () => {
    const base = wispUnattendedAuditId(INTENT, 'decision', 'authorized');
    expect(wispUnattendedAuditId('1b2f8f1e-4c2a-4f7e-9a51-3d6b7c8e9f10', 'decision', 'authorized')).not.toBe(base);
    expect(wispUnattendedAuditId(INTENT, 'attempt', 'authorized')).not.toBe(base);
    expect(wispUnattendedAuditId(INTENT, 'decision', 'withdrawn')).not.toBe(base);
  });
});

describe('uuidV5 (the helper deriveRequestId now uses)', () => {
  // Pinned BEFORE the generalisation from deriveRequestId's own outputs under
  // its namespace; the same values come from an independent implementation.
  const WISP_REQUEST_NS = '6f1c2a3e-7b4d-5c8e-9a0f-1d2e3f4a5b6c';
  it.each([
    ['11111111-1111-4111-8111-111111111111:0', '4153a16f-87e1-58f0-ade7-c40ec59f3281'],
    ['11111111-1111-4111-8111-111111111111:7', '09ed6c13-da18-5b34-90de-38bc1ff33c5c'],
    ['r:0', 'e857f533-2846-5615-a57e-641ef9e452d9'],
  ])('uuidV5(request namespace, %s)', (name, expected) => {
    expect(uuidV5(WISP_REQUEST_NS, name)).toBe(expected);
  });

  it('refuses a namespace that is not a UUID', () => {
    expect(() => uuidV5('not-a-uuid', 'x')).toThrow();
  });
});

describe('buildWispDecisionAuditRow', () => {
  const consent: WispUnattendedConsent = {
    orgId: '00000000-0000-4000-8000-00000000000a',
    deviceId: '00000000-0000-4000-8000-00000000000d',
    runId: '00000000-0000-4000-8000-0000000000a1',
    agentId: '00000000-0000-4000-8000-0000000000a2',
    grantId: '00000000-0000-4000-8000-0000000000a3',
    grantRevisionId: '00000000-0000-4000-8000-0000000000a4',
    promotionId: '00000000-0000-4000-8000-0000000000a5',
    killEpoch: '7',
    serviceName: 'Spooler',
    dispatchName: 'Spooler',
    deviceOsType: 'windows',
    observation: { checkedAt: '2027-02-02T10:00:00.000Z', status: 'stopped', ageSeconds: 30 },
    exposure: { fleetUsed: 1, fleetAllowance: 1, dayUsed: 0, dayCap: 10 },
  };
  const input: WispDecisionAuditInput = {
    intentId: INTENT,
    orgId: consent.orgId,
    actionName: 'manage_services',
    argumentDigest: 'd'.repeat(64),
    consent,
    grantorUserId: '00000000-0000-4000-8000-0000000000a6',
    level: 'act_within_policy',
    levelReason: 'grant_live:act_within_policy',
    reservationId: '00000000-0000-4000-8000-0000000000a7',
    policyAuthorizationKey: 'manage_services:restart',
    policySnapshotDigest: 'e'.repeat(64),
    policyClassificationVersion: 1,
    decidedAt: '2027-02-02T10:00:30.000Z',
    releaseBy: '2027-02-02T10:02:30.000Z',
  };

  it('is the policy decision row: deterministic id, never a person, initiated by policy', () => {
    const row = buildWispDecisionAuditRow(input);
    expect(row.id).toBe(wispUnattendedAuditId(INTENT, 'decision', 'authorized'));
    expect(row).toMatchObject({
      orgId: consent.orgId,
      partnerId: null,
      action: 'action_intent.approved',
      resourceType: 'action_intent',
      resourceId: INTENT,
      actorType: 'ai_agent',
      actorId: '00000000-0000-0000-0000-000000000000',
      initiatedBy: 'policy',
      result: 'success',
    });
    expect(row).not.toHaveProperty('trigger');
    expect(row.actorEmail ?? null).toBeNull();
  });

  it('carries §4.7 provenance, the policy snapshot digest, and decision-time values marked audit-only', () => {
    const details = buildWispDecisionAuditRow(input).details as Record<string, unknown>;
    expect(details).toMatchObject({
      decidedVia: 'policy',
      initiatedBy: 'policy',
      outcome: 'authorized',
      actionName: 'manage_services',
      argumentDigest: 'd'.repeat(64),
      agentId: consent.agentId,
      grantorUserId: input.grantorUserId,
      grantId: consent.grantId,
      grantRevisionId: consent.grantRevisionId,
      runId: consent.runId,
      level: 'act_within_policy',
      levelReason: 'grant_live:act_within_policy',
      qualification: { kind: 'wisp_promotion', promotionId: consent.promotionId },
      subject: { deviceId: consent.deviceId, serviceName: 'Spooler', dispatchName: 'Spooler' },
      promotionId: consent.promotionId,
      reservationId: input.reservationId,
      authorizedOperation: 'manage_services:restart',
      policySnapshotDigest: 'e'.repeat(64),
      policyClassificationVersion: 1,
      policyKillEpoch: '7',
      decisionTime: {
        auditOnly: true,
        decidedAt: input.decidedAt,
        releaseBy: input.releaseBy,
        observation: consent.observation,
        exposure: consent.exposure,
      },
    });
  });
});
