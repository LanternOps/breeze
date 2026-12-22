import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({
  db: {},
  getCurrentDbAccessContext: vi.fn(() => null),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('./redis', () => ({ getRedis: vi.fn(() => null) }));

import { orgStatusEnum, partnerStatusEnum } from '../db/schema';
import {
  agentTenantStateFromRow,
  agentTenantStateFromStatuses,
  isTenantStateActive,
  readAgentTenantStateForDevice,
} from './tenantStatus';

/**
 * The full status matrix the agent authentication gate applies, written out
 * row by row rather than derived, so a change to the rule shows up here.
 * Key: `<org status>/<partner status>` → state with the partner row present.
 */
const EXPECTED: Record<string, 'active' | 'draining' | null> = {};
for (const org of orgStatusEnum.enumValues) {
  for (const partner of partnerStatusEnum.enumValues) EXPECTED[`${org}/${partner}`] = null;
}
Object.assign(EXPECTED, {
  'active/active': 'active',
  'trial/active': 'active',
  'offboarding/active': 'draining',
  'offboarding/offboarding': 'draining',
  'active/offboarding': 'draining',
  'trial/offboarding': 'draining',
});

describe('agentTenantStateFromStatuses', () => {
  const cases = Object.entries(EXPECTED).map(([key, state]) => {
    const [orgStatus, partnerStatus] = key.split('/');
    return { orgStatus, partnerStatus, state };
  });

  it('covers every organization and partner status', () => {
    expect(cases).toHaveLength(orgStatusEnum.enumValues.length * partnerStatusEnum.enumValues.length);
  });

  it.each(cases)('$orgStatus org under $partnerStatus partner → $state', ({ orgStatus, partnerStatus, state }) => {
    expect(agentTenantStateFromStatuses({ orgStatus, partnerStatus, partnerDeletedAt: null })).toBe(state);
  });

  it.each(cases)('$orgStatus org under a deleted $partnerStatus partner → null', ({ orgStatus, partnerStatus }) => {
    expect(
      agentTenantStateFromStatuses({ orgStatus, partnerStatus, partnerDeletedAt: new Date('2026-01-01T00:00:00Z') }),
    ).toBeNull();
  });

  it('answers null when the organization or partner row is missing', () => {
    expect(agentTenantStateFromStatuses({ orgStatus: null, partnerStatus: 'active', partnerDeletedAt: null })).toBeNull();
    expect(agentTenantStateFromStatuses({ orgStatus: 'active', partnerStatus: null, partnerDeletedAt: null })).toBeNull();
  });

  it('answers null for a status this rule does not know', () => {
    expect(agentTenantStateFromStatuses({ orgStatus: 'future_status', partnerStatus: 'active', partnerDeletedAt: null })).toBeNull();
    expect(agentTenantStateFromStatuses({ orgStatus: 'active', partnerStatus: 'future_status', partnerDeletedAt: null })).toBeNull();
  });
});

describe('readAgentTenantStateForDevice', () => {
  it('propagates a read error rather than answering, as getAgentTenantState does', async () => {
    // `db` is an empty object here, so the select itself throws.
    await expect(readAgentTenantStateForDevice('device-1')).rejects.toBeInstanceOf(TypeError);
  });
});

describe('agentTenantStateFromRow', () => {
  const cases = Object.entries(EXPECTED).map(([key, state]) => {
    const [orgStatus, partnerStatus] = key.split('/');
    return { orgStatus, partnerStatus, state };
  });

  it.each(cases)('$orgStatus org under $partnerStatus partner → $state', ({ orgStatus, partnerStatus, state }) => {
    expect(
      agentTenantStateFromRow({ orgStatus, orgDeletedAt: null, partnerStatus, partnerDeletedAt: null }),
    ).toBe(state);
  });

  it.each(cases)('a soft-deleted $orgStatus org under $partnerStatus partner → null', ({ orgStatus, partnerStatus }) => {
    expect(
      agentTenantStateFromRow({
        orgStatus,
        orgDeletedAt: new Date('2026-01-01T00:00:00Z'),
        partnerStatus,
        partnerDeletedAt: null,
      }),
    ).toBeNull();
  });

  it('answers null when the organization or partner row is missing or the partner is deleted', () => {
    expect(agentTenantStateFromRow({ orgStatus: null, orgDeletedAt: null, partnerStatus: 'active', partnerDeletedAt: null })).toBeNull();
    expect(agentTenantStateFromRow({ orgStatus: 'active', orgDeletedAt: null, partnerStatus: null, partnerDeletedAt: null })).toBeNull();
    expect(
      agentTenantStateFromRow({ orgStatus: 'active', orgDeletedAt: null, partnerStatus: 'active', partnerDeletedAt: '2026-01-01T00:00:00Z' }),
    ).toBeNull();
  });
});

describe('isTenantStateActive', () => {
  it('is true only for the fully active state', () => {
    expect(isTenantStateActive('active')).toBe(true);
    expect(isTenantStateActive('draining')).toBe(false);
    expect(isTenantStateActive(null)).toBe(false);
  });
});
