import { describe, expect, it } from 'vitest';
import {
  accountingHealth,
  backupProviderHealth,
  dnsFilterHealth,
  edrHealth,
  googleWorkspaceHealth,
  huntressHealth,
  m365ConnectionHealth,
  m365SyncHealth,
  MAILBOX_TRANSIENT_FAILURE_THRESHOLD,
  pax8Health,
  sentinelOneHealth,
  staleAfterMinutes,
  tdSynnexSftpHealth,
  ticketMailboxHealth,
  unifiHealth,
  webhookHealth,
  type HealthVerdict,
} from './integrationStates';

const healthy: HealthVerdict = { state: 'healthy' };
const unknown: HealthVerdict = { state: 'unknown' };
const retired: HealthVerdict = { state: 'retired' };
const transient = (condition: string): HealthVerdict => ({ state: 'broken', severity: 'transient', condition });
const permanent = (condition: string): HealthVerdict => ({ state: 'broken', severity: 'permanent', condition });

describe('connection health verdicts (W2 Sources table)', () => {
  it.each([
    ['huntress error', huntressHealth({ isActive: true, lastSyncStatus: 'error' }), transient('sync_failed')],
    ['huntress success', huntressHealth({ isActive: true, lastSyncStatus: 'success' }), healthy],
    ['huntress running', huntressHealth({ isActive: true, lastSyncStatus: 'running' }), unknown],
    ['huntress never synced', huntressHealth({ isActive: true, lastSyncStatus: null }), unknown],
    ['huntress inactive', huntressHealth({ isActive: false, lastSyncStatus: 'error' }), retired],
    ['s1 error', sentinelOneHealth({ isActive: true, lastSyncStatus: 'error' }), transient('sync_failed')],
    ['s1 partial', sentinelOneHealth({ isActive: true, lastSyncStatus: 'partial' }), healthy],
    ['s1 inactive', sentinelOneHealth({ isActive: false, lastSyncStatus: 'success' }), retired],
    ['pax8 failed', pax8Health({ isActive: true, lastSyncStatus: 'failed' }), transient('sync_failed')],
    ['pax8 error is not its failure value', pax8Health({ isActive: true, lastSyncStatus: 'error' }), unknown],
    ['pax8 success', pax8Health({ isActive: true, lastSyncStatus: 'success' }), healthy],
    ['pax8 running', pax8Health({ isActive: true, lastSyncStatus: 'running' }), unknown],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  it.each([
    ['unifi reauth', unifiHealth({ isActive: true, status: 'reauth_required', lastSyncStatus: 'failed' }), permanent('reauth_required')],
    ['unifi error status', unifiHealth({ isActive: true, status: 'error', lastSyncStatus: 'success' }), transient('sync_failed')],
    ['unifi failed sync', unifiHealth({ isActive: true, status: 'connected', lastSyncStatus: 'failed' }), transient('sync_failed')],
    ['unifi partial', unifiHealth({ isActive: true, status: 'connected', lastSyncStatus: 'partial' }), healthy],
    ['unifi pending', unifiHealth({ isActive: true, status: 'pending', lastSyncStatus: null }), unknown],
    ['unifi never synced', unifiHealth({ isActive: true, status: 'connected', lastSyncStatus: null }), unknown],
    ['unifi inactive', unifiHealth({ isActive: false, status: 'error', lastSyncStatus: 'failed' }), retired],
    ['backup reauth', backupProviderHealth({ isActive: true, status: 'reauth_required', lastSyncStatus: 'error' }), permanent('reauth_required')],
    ['backup error', backupProviderHealth({ isActive: true, status: 'connected', lastSyncStatus: 'error' }), transient('sync_failed')],
    ['backup connection error', backupProviderHealth({ isActive: true, status: 'error', lastSyncStatus: 'success' }), transient('sync_failed')],
    ['backup retry clears the error', backupProviderHealth({ isActive: true, status: 'connected', lastSyncStatus: 'running' }), unknown],
    ['backup success', backupProviderHealth({ isActive: true, status: 'connected', lastSyncStatus: 'success' }), healthy],
    ['backup partial (alerts only)', backupProviderHealth({ isActive: true, status: 'connected', lastSyncStatus: 'partial' }), healthy],
    ['backup inactive', backupProviderHealth({ isActive: false, status: 'reauth_required', lastSyncStatus: 'error' }), retired],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  const edr = (over: Partial<Parameters<typeof edrHealth>[0]>) => edrHealth({
    isActive: true, status: 'connected', lastInventorySyncStatus: 'success', lastDetectionSyncStatus: 'success', ...over,
  });
  it.each([
    ['edr reauth beats a stream error', edr({ status: 'reauth_required', lastDetectionSyncStatus: 'error' }), permanent('reauth_required')],
    ['edr detection error', edr({ lastDetectionSyncStatus: 'error' }), transient('sync_failed')],
    ['edr inventory error while detection runs', edr({ lastInventorySyncStatus: 'error', lastDetectionSyncStatus: 'running' }), transient('sync_failed')],
    ['edr a stream running', edr({ lastInventorySyncStatus: 'running' }), unknown],
    ['edr partial', edr({ lastInventorySyncStatus: 'partial' }), healthy],
    ['edr never synced', edr({ lastInventorySyncStatus: null, lastDetectionSyncStatus: null }), unknown],
    ['edr one stream synced', edr({ lastInventorySyncStatus: null }), healthy],
    ['edr inactive', edr({ isActive: false, status: 'reauth_required' }), retired],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  it.each([
    ['accounting connected', accountingHealth({ status: 'connected' }), healthy],
    ['accounting reauth', accountingHealth({ status: 'reauth_required' }), permanent('reauth_required')],
    ['accounting disconnected', accountingHealth({ status: 'disconnected' }), permanent('disconnected')],
    ['accounting error', accountingHealth({ status: 'error' }), transient('error')],
    ['accounting connect in progress', accountingHealth({ status: 'pending_tenant' }), unknown],
    ['dns error', dnsFilterHealth({ isActive: true, lastSyncStatus: 'error' }), transient('sync_failed')],
    ['dns success', dnsFilterHealth({ isActive: true, lastSyncStatus: 'success' }), healthy],
    // #10018: a run cut short by the request budget still reached the vendor.
    // Falling behind across runs is staleness (#10021), not a failed sync.
    ['dns partial', dnsFilterHealth({ isActive: true, lastSyncStatus: 'partial' }), healthy],
    // #10047: a run that lost records past the provider's paging limit still
    // reached the vendor; the connection works, the loss is shown on the row.
    ['dns truncated', dnsFilterHealth({ isActive: true, lastSyncStatus: 'truncated' }), healthy],
    ['dns never synced', dnsFilterHealth({ isActive: true, lastSyncStatus: null }), unknown],
    ['dns inactive', dnsFilterHealth({ isActive: false, lastSyncStatus: 'error' }), retired],
    // #10021: success is not enough once last_sync stops advancing.
    ['dns stale', dnsFilterHealth({ isActive: true, lastSyncStatus: 'success', stale: true }), transient('sync_stale')],
    ['dns stale never synced', dnsFilterHealth({ isActive: true, lastSyncStatus: null, stale: true }), transient('sync_stale')],
    ['dns error beats stale', dnsFilterHealth({ isActive: true, lastSyncStatus: 'error', stale: true }), transient('sync_failed')],
    ['dns inactive stale', dnsFilterHealth({ isActive: false, lastSyncStatus: 'success', stale: true }), retired],
    ['dns never synced, not stale', dnsFilterHealth({ isActive: true, lastSyncStatus: null, stale: false }), unknown],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  it.each([
    ['m365 active', m365ConnectionHealth({ status: 'active', lastErrorCode: null }), healthy],
    ['m365 active keeps healthy with an infra code', m365ConnectionHealth({ status: 'active', lastErrorCode: 'executor_unavailable' }), healthy],
    ['m365 degraded consent code', m365ConnectionHealth({ status: 'degraded', lastErrorCode: 'grant_missing' }), permanent('grant_missing')],
    ['m365 degraded tenant mismatch', m365ConnectionHealth({ status: 'degraded', lastErrorCode: 'tenant_mismatch' }), permanent('tenant_mismatch')],
    ['m365 degraded transient', m365ConnectionHealth({ status: 'degraded', lastErrorCode: 'grant_reconciliation_unavailable' }), transient('grant_reconciliation_unavailable')],
    ['m365 degraded without code', m365ConnectionHealth({ status: 'degraded', lastErrorCode: null }), transient('degraded')],
    ['m365 suspended', m365ConnectionHealth({ status: 'suspended', lastErrorCode: null }), permanent('suspended')],
    ['m365 revoked is a deliberate disconnect', m365ConnectionHealth({ status: 'revoked', lastErrorCode: null }), retired],
    ['m365 consent in progress', m365ConnectionHealth({ status: 'pending-consent', lastErrorCode: 'consent_cancelled' }), unknown],
    ['m365 verifying', m365ConnectionHealth({ status: 'verifying', lastErrorCode: null }), unknown],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  it.each([
    ['sync needs consent beats error', m365SyncHealth('active', ['success', 'error', 'needs_consent']), permanent('needs_consent')],
    ['sync error', m365SyncHealth('active', ['success', 'error']), transient('sync_failed')],
    ['sync all good', m365SyncHealth('active', ['success', 'partial', 'throttled', null]), healthy],
    ['sync only throttled', m365SyncHealth('active', ['throttled', null]), unknown],
    ['sync with a degraded parent', m365SyncHealth('degraded', ['needs_consent']), unknown],
    ['sync with a missing parent', m365SyncHealth(null, ['error']), unknown],
    ['sync without rows', m365SyncHealth('active', []), retired],
    // #10021: staleness (D7). Flag off retires everything.
    ['sync flag off retires', m365SyncHealth('active', ['error'], { syncEnabled: false }), retired],
    ['sync flag off, stale', m365SyncHealth('active', ['success'], { syncEnabled: false, anyStale: true }), retired],
    ['sync stale, degraded parent', m365SyncHealth('degraded', ['success'], { anyStale: true }), unknown],
    ['sync stale, needs consent', m365SyncHealth('active', ['needs_consent', 'success'], { anyStale: true }), permanent('needs_consent')],
    ['sync stale, error', m365SyncHealth('active', ['error', 'success'], { anyStale: true }), transient('sync_failed')],
    ['sync stale, all success', m365SyncHealth('active', ['success', 'success'], { anyStale: true }), transient('sync_stale')],
    ['sync stale, never succeeded', m365SyncHealth('active', [null], { anyStale: true }), transient('sync_stale')],
    ['sync not stale, no rows', m365SyncHealth('active', [], { anyStale: true }), retired],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  it.each([
    ['mailbox reauth', ticketMailboxHealth({ status: 'reauth_required', consecutiveTransientFailures: 0 }), permanent('reauth_required')],
    ['mailbox error', ticketMailboxHealth({ status: 'error', consecutiveTransientFailures: 0 }), transient('mailbox_error')],
    ['mailbox polls failing', ticketMailboxHealth({ status: 'connected', consecutiveTransientFailures: 5 }), transient('poll_failing')],
    ['mailbox a few failures', ticketMailboxHealth({ status: 'connected', consecutiveTransientFailures: 4 }), healthy],
    ['mailbox pending consent', ticketMailboxHealth({ status: 'pending_consent', consecutiveTransientFailures: 0 }), unknown],
    ['mailbox paused for re-baseline', ticketMailboxHealth({ status: 'rebaseline_required', consecutiveTransientFailures: 0 }), permanent('rebaseline_required')],
    ['mailbox disabled', ticketMailboxHealth({ status: 'disabled', consecutiveTransientFailures: 9 }), retired],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  it.each([
    ['webhook terminal failure, no success since', webhookHealth({ status: 'active', hasTerminalFailure: true, recoveredSince: false }), transient('delivery_failed')],
    ['webhook succeeded after the failure', webhookHealth({ status: 'active', hasTerminalFailure: true, recoveredSince: true }), healthy],
    ['webhook never failed terminally', webhookHealth({ status: 'active', hasTerminalFailure: false, recoveredSince: false }), healthy],
    ['webhook disabled', webhookHealth({ status: 'disabled', hasTerminalFailure: true, recoveredSince: false }), retired],
    ['webhook in error status delivers nothing', webhookHealth({ status: 'error', hasTerminalFailure: true, recoveredSince: false }), retired],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  it.each([
    ['google probe failed', googleWorkspaceHealth({ probeStatus: 'failed' }), permanent('verification_failed')],
    ['google probe ok', googleWorkspaceHealth({ probeStatus: 'ok' }), healthy],
    ['google never probed', googleWorkspaceHealth({ probeStatus: null }), healthy],
    ['google unreachable is not a verdict', googleWorkspaceHealth({ probeStatus: 'unavailable' }), unknown],
  ])('%s', (_name, actual, expected) => expect(actual).toEqual(expected));

  const stale = transient('sync_stale');
  it.each([
    ['huntress stale success', huntressHealth({ isActive: true, lastSyncStatus: 'success', stale: true }), stale],
    ['huntress stuck running', huntressHealth({ isActive: true, lastSyncStatus: 'running', stale: true }), stale],
    ['huntress never synced, old', huntressHealth({ isActive: true, lastSyncStatus: null, stale: true }), stale],
    ['huntress error beats stale', huntressHealth({ isActive: true, lastSyncStatus: 'error', stale: true }), transient('sync_failed')],
    ['huntress inactive and stale', huntressHealth({ isActive: false, lastSyncStatus: 'success', stale: true }), retired],
    ['huntress fresh', huntressHealth({ isActive: true, lastSyncStatus: 'success', stale: false }), healthy],
    ['s1 stale partial', sentinelOneHealth({ isActive: true, lastSyncStatus: 'partial', stale: true }), stale],
    ['pax8 stale', pax8Health({ isActive: true, lastSyncStatus: 'success', stale: true }), stale],
    ['pax8 failed beats stale', pax8Health({ isActive: true, lastSyncStatus: 'failed', stale: true }), transient('sync_failed')],
    ['unifi stale', unifiHealth({ isActive: true, status: 'connected', lastSyncStatus: 'success', stale: true }), stale],
    ['unifi reauth beats stale', unifiHealth({ isActive: true, status: 'reauth_required', lastSyncStatus: 'success', stale: true }), permanent('reauth_required')],
    ['unifi pending is not stale', unifiHealth({ isActive: true, status: 'pending', lastSyncStatus: null, stale: true }), unknown],
    ['backup stale', backupProviderHealth({ isActive: true, status: 'connected', lastSyncStatus: 'success', stale: true }), stale],
    ['backup stuck running', backupProviderHealth({ isActive: true, status: 'connected', lastSyncStatus: 'running', stale: true }), stale],
    ['backup reauth beats stale', backupProviderHealth({ isActive: true, status: 'reauth_required', lastSyncStatus: 'error', stale: true }), permanent('reauth_required')],
    ['backup error beats stale', backupProviderHealth({ isActive: true, status: 'connected', lastSyncStatus: 'error', stale: true }), transient('sync_failed')],
    // #9127 PR A: EDR, accounting, ticket mailbox.
    ['edr stale', edr({ stale: true }), stale],
    ['edr stale while a stream runs', edr({ lastDetectionSyncStatus: 'running', stale: true }), stale],
    ['edr stream error beats stale', edr({ lastInventorySyncStatus: 'error', stale: true }), transient('sync_failed')],
    ['edr reauth beats stale', edr({ status: 'reauth_required', stale: true }), permanent('reauth_required')],
    ['edr inactive and stale', edr({ isActive: false, stale: true }), retired],
    ['edr running, not stale', edr({ lastInventorySyncStatus: 'running', stale: false }), unknown],
    ['accounting stale', accountingHealth({ status: 'connected', stale: true }), stale],
    ['accounting connect in progress is not stale', accountingHealth({ status: 'pending_tenant', stale: true }), unknown],
    ['accounting reauth beats stale', accountingHealth({ status: 'reauth_required', stale: true }), permanent('reauth_required')],
    ['accounting fresh', accountingHealth({ status: 'connected', stale: false }), healthy],
    ['mailbox stale', ticketMailboxHealth({ status: 'connected', consecutiveTransientFailures: 0, stale: true }), stale],
    ['mailbox failing polls beat stale', ticketMailboxHealth({ status: 'connected', consecutiveTransientFailures: 5, stale: true }), transient('poll_failing')],
    ['mailbox reauth beats stale', ticketMailboxHealth({ status: 'reauth_required', consecutiveTransientFailures: 0, stale: true }), permanent('reauth_required')],
    ['mailbox disabled and stale', ticketMailboxHealth({ status: 'disabled', consecutiveTransientFailures: 0, stale: true }), retired],
    ['mailbox pending consent is not stale', ticketMailboxHealth({ status: 'pending_consent', consecutiveTransientFailures: 0, stale: true }), unknown],
    // #9127 PR C: the TD SYNNEX nightly price file.
    ['sftp disabled', tdSynnexSftpHealth({ enabled: false, lastSyncStatus: 'error', stale: true }), retired],
    ['sftp error', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: 'error' }), transient('sync_failed')],
    ['sftp stale', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: 'ok', stale: true }), stale],
    ['sftp error beats stale', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: 'error', stale: true }), transient('sync_failed')],
    ['sftp ok', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: 'ok' }), healthy],
    ['sftp ok, not stale', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: 'ok', stale: false }), healthy],
    ['sftp running', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: 'running' }), unknown],
    ['sftp running past the threshold', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: 'running', stale: true }), stale],
    ['sftp never synced', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: null }), unknown],
    ['sftp never synced past the threshold', tdSynnexSftpHealth({ enabled: true, lastSyncStatus: null, stale: true }), stale],
  ])('staleness: %s', (_name, actual, expected) => expect(actual).toEqual(expected));

  it('stale threshold is three intervals, at least an hour', () => {
    expect(staleAfterMinutes(15)).toBe(60);
    expect(staleAfterMinutes(30)).toBe(90);
    expect(staleAfterMinutes(1440)).toBe(4320);
  });

  it('pins the mailbox threshold from the spec', () => {
    expect(MAILBOX_TRANSIENT_FAILURE_THRESHOLD).toBe(5);
  });
});
