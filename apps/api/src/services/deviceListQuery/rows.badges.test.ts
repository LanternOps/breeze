import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { agentRowColumns, toAgentSummary, toManualSummary } from './rows';

// The row badges of the device list (#13863): the fields the old list drew its
// badges from, carried on agent rows of `POST /devices/query`.
const ID = '00000000-0000-4000-8000-000000000001';
const base = { id: ID, org_id: '00000000-0000-4000-8000-0000000000a1', hostname: 'h', status: 'online' };

describe('row badge fields on agent rows (#13863)', () => {
  it('carries every badge field, with timestamps as ISO strings', () => {
    const recent = new Date(Date.now() - 60_000).toISOString();
    const summary = toAgentSummary({
      ...base,
      update_offer_withheld_reason: 'os_below_minimum',
      update_attempt_target_version: '0.120.0',
      // `timestamp` without a zone comes back as text: read as UTC.
      update_attempt_started_at: '2026-12-01 10:00:00',
      update_attempt_last_at: new Date('2026-12-01T11:00:00Z'),
      helper_install_issue: 'awaiting_server_offer',
      control_plane_block_kind: 'untrusted_certificate',
      control_plane_block_reported_at: recent,
      possible_replacement_of_device_id: '00000000-0000-4000-8000-000000000002',
      main_agent_silent_since: '2026-12-01 09:00:00',
      watchdog_status: 'connected',
      reliability_trend: 'degrading',
      reliability_provisional: true,
    }, new Set());

    expect(summary).toMatchObject({
      updateOfferWithheldReason: 'os_below_minimum',
      updateAttemptTargetVersion: '0.120.0',
      updateAttemptStartedAt: '2026-12-01T10:00:00.000Z',
      updateAttemptLastAt: '2026-12-01T11:00:00.000Z',
      helperInstallIssue: 'awaiting_server_offer',
      controlPlaneBlockKind: 'untrusted_certificate',
      controlPlaneBlockLastKnownAt: null,
      possibleReplacementOfDeviceId: '00000000-0000-4000-8000-000000000002',
      mainAgentSilentSince: '2026-12-01T09:00:00.000Z',
      watchdogStatus: 'connected',
      reliabilityTrend: 'degrading',
      reliabilityProvisional: true,
    });
  });

  it('a healthy device carries nulls and a non-provisional score', () => {
    const summary = toAgentSummary(base, new Set());
    expect(summary).toMatchObject({
      updateOfferWithheldReason: null,
      updateAttemptTargetVersion: null,
      updateAttemptStartedAt: null,
      updateAttemptLastAt: null,
      helperInstallIssue: null,
      controlPlaneBlockKind: null,
      controlPlaneBlockLastKnownAt: null,
      possibleReplacementOfDeviceId: null,
      mainAgentSilentSince: null,
      watchdogStatus: null,
      reliabilityTrend: null,
      reliabilityProvisional: false,
    });
  });

  it('the control-plane block follows GET /devices: shown as last known once reports stop, hidden once old', () => {
    const stale = new Date(Date.now() - 4 * 60 * 60_000).toISOString();
    const lastKnown = toAgentSummary({ ...base, control_plane_block_kind: 'web_filter', control_plane_block_reported_at: stale }, new Set());
    expect(lastKnown.controlPlaneBlockKind).toBe('web_filter');
    expect(lastKnown.controlPlaneBlockLastKnownAt).toBe(stale);

    const old = new Date(Date.now() - 31 * 24 * 60 * 60_000).toISOString();
    const hidden = toAgentSummary({ ...base, control_plane_block_kind: 'web_filter', control_plane_block_reported_at: old }, new Set());
    expect(hidden.controlPlaneBlockKind).toBeNull();
    expect(hidden.controlPlaneBlockLastKnownAt).toBeNull();

    // A kind with no server-written report time shows nothing.
    const unreported = toAgentSummary({ ...base, control_plane_block_kind: 'web_filter' }, new Set());
    expect(unreported.controlPlaneBlockKind).toBeNull();
  });

  it('a manual row leaves the badge fields out', () => {
    const manual = toManualSummary({ id: '00000000-0000-4000-8000-000000000003', org_id: 'o', name: 'n' }, new Set());
    expect(manual).not.toHaveProperty('updateOfferWithheldReason');
    expect(manual).not.toHaveProperty('reliabilityProvisional');
  });
});

describe('the maintenance lease on agent rows', () => {
  it('is selected with every agent row and carried as an ISO string, null without a lease', () => {
    expect(new PgDialect().sqlToQuery(agentRowColumns(new Set())).sql).toContain('"devices"."maintenance_until" AS maintenance_until');
    // `timestamptz` comes back as text with its offset.
    expect(toAgentSummary({ ...base, maintenance_until: '2026-12-24 10:00:00+00' }, new Set()).maintenanceUntil).toBe('2026-12-24T10:00:00.000Z');
    // The class union carries rows as JSON.
    expect(toAgentSummary({ ...base, maintenance_until: '2026-12-24T10:00:00.5+00:00' }, new Set()).maintenanceUntil).toBe('2026-12-24T10:00:00.500Z');
    expect(toAgentSummary(base, new Set()).maintenanceUntil).toBeNull();
  });
});
