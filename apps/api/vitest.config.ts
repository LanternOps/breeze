import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { hash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import path from 'path';

// The API matrix has eight jobs. On recent merge groups the 90th percentile
// of unit work plus the extra checks was ~1,000s on 1 and 6, ~940s elsewhere.
// Give each of those two 4% fewer files. Keep the existing hash order so only
// files at the boundaries move. See docs/agents/testing.md for recalibration.
const unitShardWeights = [18, 19, 19, 19, 19, 18, 19, 19];
const totalWeight = unitShardWeights.reduce((sum, weight) => sum + weight, 0);

class ApiUnitSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    if (shard.count !== unitShardWeights.length || files.length < totalWeight) {
      return super.shard(files);
    }

    // Vitest 4 orders by SHA-1 of the slash-prefixed path relative to root.
    // Use the same order on every runner, independent of checkout location.
    const ordered = files.map(spec => {
      const name = '/' + path.relative(root, spec.moduleId).split(path.sep).join('/');
      return { spec, key: hash('sha1', name) };
    }).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

    // Round shared boundaries, never individual lengths, to avoid gaps.
    const boundary = (end: number) => {
      const weight = unitShardWeights.slice(0, end).reduce((sum, value) => sum + value, 0);
      return Math.round(files.length * weight / totalWeight);
    };
    return ordered.slice(boundary(shard.index - 1), boundary(shard.index)).map(({ spec }) => spec);
  }
}

export default defineConfig({
  plugins: [{
    name: 'api-unit-shards',
    configureVitest({ vitest }) {
      // Let Vitest resolve explicit file shuffling or a custom sequencer first.
      const { sequence, shard } = vitest.config;
      if (shard?.count === unitShardWeights.length && sequence.sequencer === BaseSequencer) {
        sequence.sequencer = ApiUnitSequencer;
      }
    }
  }],
  resolve: {
    alias: {
      '@breeze/shared': path.resolve(import.meta.dirname, '../../packages/shared/src'),
    },
  },
  test: {
    // explicit: vitest 5 flips the default to true; flip per package in a follow-up
    clearMocks: false,
    globals: true,
    environment: 'node',
    maxWorkers: Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))),
    include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
    exclude: [
      // Real object-store smoke test (#8350): vitest.config.storage.ts.
      'src/**/*.storage.test.ts',
      // Two real API processes (#13656 W5a0): vitest.config.multi-api.ts.
      'src/__tests__/multiApi/**',
      'src/services/accounting/accountingFeePush.integration.test.ts',
      'src/index.autopay.integration.test.ts',
      'src/db/schema/autopaySetupAttempts.integration.test.ts',
      'src/services/autopay/enrollmentService.integration.test.ts',
      'src/services/autopay/cardExpiryCheck.integration.test.ts',
      // Charging locks/replay require real PostgreSQL (never the unit DB mocks).
      'src/services/autopay/charging.integration.test.ts',
      'src/services/autopay/**/*.integration.test.ts',
      'src/jobs/scriptVerifyReconciliation.integration.test.ts',
      'src/services/scriptProposals/reviewConcurrency.integration.test.ts',
      'src/services/scriptProposals/mcpUnattendedCeilingLock.integration.test.ts',
      'src/__tests__/integration/**',
      // Real bearer + PostgreSQL integration connection authority checks.
      'src/routes/integrationConnectionScope.integration.test.ts',
      // Real-PostgreSQL exact request-pool role checks have a dedicated runner.
      'src/db/requestDatabaseRole.integration.test.ts',
      'src/db/auditRetentionDefault.integration.test.ts',
      // #9344: real-DB contract-renewal tests, run by vitest.integration.config.ts.
      // In the unit runner they ran whenever DATABASE_URL was set, which (with the
      // root .env loaded) meant against the developer's own database.
      'src/services/contractRenewal.integration.test.ts',
      'src/jobs/contractWorker.renewal.integration.test.ts',
      // Real-driver integration test for the inbound email pipeline. It needs the
      // integration setup (real postgres pool + autoMigrate seed) and is run by
      // vitest.integration.config.ts — not the unit runner, which has no DB.
      // (manifestSigning.integration.test.ts is intentionally NOT excluded: it is
      // a mocked unit test despite its name and belongs to this unit runner.)
      'src/services/inboundEmail/**/*.integration.test.ts',
      // BE-16 vulnerability management: co-located real-DB integration tests that
      // import `__tests__/integration/setup` (real postgres pool + autoMigrate in
      // its beforeAll). They belong to vitest.integration.config.ts; in the unit
      // runner (no DB) the setup connection fails the suite. Same rationale as the
      // inboundEmail exclusion above.
      'src/services/vulnerability*.integration.test.ts',
      'src/services/aiToolsVulnerability.integration.test.ts',
      // Real-DB backup queue lifecycle proof (#4923); runs under the
      // integration config's setup (truncating), never the unit runner.
      'src/services/backupProgress.integration.test.ts',
      // Discovered-asset site move real-DB proof: imports `__tests__/integration/setup`
      // (real postgres pool); belongs to vitest.integration.config.ts.
      'src/services/discoveredAssetSiteMove.integration.test.ts',
      'src/services/cpeMap.integration.test.ts',
      'src/services/cpeResolution.integration.test.ts',
      'src/services/exploitFeeds.integration.test.ts',
      'src/jobs/vulnerability*.integration.test.ts',
      // Warranty alert evaluator real-DB test: imports `__tests__/integration/setup`
      // (real postgres + autoMigrate). Belongs to vitest.integration.config.ts;
      // the no-DB unit runner would fail it on connect.
      'src/services/warrantyAlertEvaluator.integration.test.ts',
      // Hardware & RAID monitoring real-DB migration/RLS proof (W01 #6856):
      // imports `__tests__/integration/setup` (real postgres pool + autoMigrate).
      // Belongs to vitest.integration.config.ts.
      'src/services/hardwareHealth/**/*.integration.test.ts',
      'src/services/timeSync/**/*.integration.test.ts',
      'src/services/workloads/**/*.integration.test.ts',
      // Workload image currency W05 (#8194): real-DB pass + system-only cache proof.
      'src/services/imageCurrency/**/*.integration.test.ts',
      // Hardware & RAID monitoring (W05 BMC in-band): use real PostgreSQL and
      // the integration setup.
      'src/services/discovery/agentReportedBmcLink.integration.test.ts',
      'src/jobs/discoveryWorker.bmc.integration.test.ts',
      'src/jobs/discoveryWorker.dispatchAfterCommit.integration.test.ts',
      'src/jobs/discoveryWorker.autoLinkMac.integration.test.ts',
      'src/jobs/discoveryWorker.keepsIdentity.integration.test.ts',
      'src/services/topology/bmc.integration.test.ts',
      // Suppression-expiry reaper real-DB test: imports `__tests__/integration/setup`
      // (real postgres pool + autoMigrate in its beforeAll), so the unit runner's
      // no-DB environment fails the suite on connect. Belongs to vitest.integration.config.ts.
      'src/jobs/suppressionExpiryReaper.integration.test.ts',
      // Device change ingest real-DB test (#2502 Phase 2): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate in its
      // beforeAll), so the unit runner's no-DB environment fails the suite on
      // connect. Belongs to vitest.integration.config.ts.
      'src/routes/agents/changes.integration.test.ts',
      // Reported registry/config state real-DB test: the per-device lock and
      // merges past the row limit need real Postgres. Belongs to
      // vitest.integration.config.ts.
      'src/routes/agents/state.integration.test.ts',
      // Fleet posture report real-DB test (#3244): the mixed
      // never-scanned/stale/clean/detected fixture needs real Postgres (the
      // shared integration setup + system DB context), so the no-DB unit
      // runner must not pick it up. Belongs to vitest.integration.config.ts.
      'src/services/managementPostureReport.integration.test.ts',
      // Patch ingest status-transition real-DB test (#2725): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate), so
      // the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts.
      'src/routes/agents/patches.integration.test.ts',
      // Enrollment idempotency real-DB test (#2764): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/routes/agents/ — outside the `src/__tests__/integration/**`
      // glob above — so the no-DB unit runner would fail it on connect. Belongs
      // to vitest.integration.config.ts (already in its include list).
      'src/routes/agents/enrollmentCollision.integration.test.ts',
      // Enrollment deadlock real-DB test (#9521): same shape (real pool + real
      // triggers); belongs to vitest.integration.config.ts.
      'src/routes/agents/enrollmentDeadlock.integration.test.ts',
      // Software-report re-link real-DB test (BREEZE-3): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate), so the
      // no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts.
      'src/routes/agents/inventorySoftwareRelink.integration.test.ts',
      // Platform-admin bootstrap real-DB test (#2655): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate in its
      // beforeAll), so the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts (already in its include).
      'src/services/platformAdminBootstrap.integration.test.ts',
      // Auth-email worker real-DB test (SR2-22): imports `__tests__/integration/setup`
      // (real postgres pool + autoMigrate + real Redis) and lives in src/jobs/ — outside
      // the `src/__tests__/integration/**` glob above — so the no-DB unit runner would
      // fail it on connect. Belongs to vitest.integration.config.ts (already in its include).
      'src/jobs/authEmailWorker.integration.test.ts',
      // Quote scheduled-send queue real-DB + real-Redis test: imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate + real
      // Redis) and lives in src/jobs/ outside the `src/__tests__/integration/**`
      // glob, so the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts (registered in its include list).
      'src/jobs/quoteSendQueue.integration.test.ts',
      // Intent stale-execution reaper real-DB test: imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/jobs/ outside the `src/__tests__/integration/**` glob,
      // so the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts (registered in its include list).
      'src/jobs/intentExpiryReaper.integration.test.ts',
      // Decide-path intent fan-in atomicity real-DB test (Task 6): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/routes/ outside the `src/__tests__/integration/**` glob,
      // so the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts (registered in its include list).
      'src/routes/approvalsDecideAtomicity.integration.test.ts',
      // Supervised plain-decide branch real-DB test (Task 6 fix round 1,
      // finding 4): imports `__tests__/integration/setup` (real postgres pool
      // + autoMigrate) and lives in src/routes/ outside the
      // `src/__tests__/integration/**` glob, so the no-DB unit runner would
      // fail it on connect. Belongs to vitest.integration.config.ts
      // (registered in its include list).
      'src/routes/approvalsDecideSupervised.integration.test.ts',
      // Partner-scoped report-suspicious real-DB test (#3234): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/routes/ outside the `src/__tests__/integration/**` glob,
      // so the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts (registered in its include list).
      'src/routes/approvalsReportSuspiciousPartnerScope.integration.test.ts',
      // #16016 — real-RLS status-filter proof; runs only against the real
      // integration stacks, never the no-DB unit job.
      'src/routes/orgsStatusFilter.integration.test.ts',
      // Create-path atomicity + tenant-isolation real-DB test (Task 7): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/services/actionIntents/ outside the
      // `src/__tests__/integration/**` glob, so the no-DB unit runner would fail
      // it on connect. Belongs to vitest.integration.config.ts (in its include).
      'src/services/actionIntents/createIntentAtomicity.integration.test.ts',
      // #5612 W04: live-DB race proving the lane hourly cap reserves under the advisory lock.
      'src/services/actionIntents/scriptLaneHourlyCap.integration.test.ts',
      // Headless Google Tier-3 dispatch real-DB test (Phase 2): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/jobs/ outside the `src/__tests__/integration/**` glob, so
      // the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts (registered in its include list).
      'src/jobs/intentReleaseWorkerGoogleHeadless.integration.test.ts',
      // Headless M365 Tier-3 dispatch real-DB test (Task 9): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/jobs/ outside the `src/__tests__/integration/**` glob, so
      // the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts (registered in its include list).
      'src/jobs/intentReleaseWorkerM365Headless.integration.test.ts',
      // Disabled built-in extension's table-existence probe against a real
      // server: imports `__tests__/integration/setup` (real postgres pool) and
      // provisions its own throwaway database. Belongs to
      // vitest.integration.config.ts (already in its include).
      'src/extensions/builtinTableProbe.integration.test.ts',
      // Reset-password reveal secret lifecycle (CAS burn + expiry-reaper
      // sweep): imports `__tests__/integration/setup` (real postgres pool
      // + autoMigrate) and lives in src/services/actionIntents/ outside the
      // `src/__tests__/integration/**` glob, so the no-DB unit runner would
      // fail it on connect. Belongs to vitest.integration.config.ts
      // (registered in its include list).
      'src/services/actionIntents/resultSecrets.integration.test.ts',
      // Real-Redis integration test for the #2707 approver-device register
      // grant chain: imports `__tests__/integration/setup` (real Redis via
      // ioredis), so the no-Redis unit runner would fail it on connect.
      // Belongs to vitest.integration.config.ts (registered in its include
      // list). NOT the same file as the co-located mocked unit suite
      // `mfaStepUpGrant.test.ts`, which stays on this runner.
      'src/services/mfaStepUpGrant.integration.test.ts',
      // Real-Redis second-factor grant spend race; owned by
      // vitest.integration.config.ts.
      'src/middleware/provenSecondFactor.integration.test.ts',
      // Track D real-PostgreSQL suites. These import the shared integration
      // setup and are owned by vitest.integration.config.ts.
      'src/services/peripheralEffectivePolicy.integration.test.ts',
      'src/services/peripheralPolicyState.integration.test.ts',
      'src/services/agentRollback.integration.test.ts',
      'src/services/agentRollbackResult.integration.test.ts',
      'src/services/restartBitLockerEvents.integration.test.ts',
      'src/services/patchRestartHold.integration.test.ts',
      'src/services/restartBitLocker.integration.test.ts',
      'src/services/patchRollback.integration.test.ts',
      // Enrollment-key cleanup sweep real-DB test (#2775 live-bootstrap-token
      // exemption): imports `__tests__/integration/setup` (real postgres pool
      // + autoMigrate) and lives in src/jobs/ outside the
      // `src/__tests__/integration/**` glob, so the no-DB unit runner would
      // fail it on connect. Belongs to vitest.integration.config.ts
      // (registered in its include list).
      'src/jobs/enrollmentKeyCleanup.integration.test.ts',
      // On-demand enrollment-key purge route real-DB test (#2832
      // live-bootstrap-token exemption): imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/routes/ outside the `src/__tests__/integration/**` glob,
      // so the no-DB unit runner would fail it on connect. Belongs to
      // vitest.integration.config.ts (registered in its include list).
      'src/routes/enrollmentKeysPurgeExpired.integration.test.ts',
      // Real-Postgres rotation/redeem test belongs to the integration runner.
      'src/routes/installerRotationRevocation.integration.test.ts',
      // Disposable-database credential cutover proof uses the integration runner.
      'src/db/installerBootstrapCredentialGeneration.migration.integration.test.ts',
      // Disposable-database proof for the quarantine execution-authority migration.
      'src/db/securityQuarantineExecutionAuthorityMigration.integration.test.ts',
      // Hardware & RAID monitoring (W03): disposable-database replay proof for
      // the monitor-kind enum and alert subject-identity migrations. Belongs to
      // vitest.integration.config.ts (registered in its include list).
      'src/db/hardwareAlertMigrations.integration.test.ts',
      // Hardware & RAID monitoring (W03 Task 10/11): real-Postgres subject
      // outbox/response-owner suite. Belongs to vitest.integration.config.ts.
      'src/services/alertSubjects.integration.test.ts',
      // Enrollment-key list-filter real-DB test (#3191 live-installer-token
      // carve-out on ?expired=): same story as the two above — imports
      // `__tests__/integration/setup` and lives outside the
      // `src/__tests__/integration/**` glob, so the no-DB unit runner would
      // fail it on connect. Belongs to vitest.integration.config.ts.
      'src/routes/enrollmentKeysExpiredFilter.integration.test.ts',
      'src/routes/enrollmentKeysSiteScope.integration.test.ts',
      'src/routes/enrollmentKeysFailureCleanup.integration.test.ts',
      'src/routes/enrollmentKeysAddDeviceParent.integration.test.ts',
      // Real-DB suites owned by vitest.integration.config.ts (#3778).
      'src/services/invoiceService.issue.integration.test.ts',
      'src/services/invoicePdf.integration.test.ts',
      'src/services/customerDocument.integration.test.ts',
      'src/services/customerDocument.quote.integration.test.ts',
      // #5861 Customer Portal Network Visibility: real-Postgres proof of org
      // isolation and partner-wide monitor result scoping. Imports
      // `__tests__/integration/setup` (real postgres pool + autoMigrate) and
      // lives in src/services/portal/ outside the
      // `src/__tests__/integration/**` glob, so the no-DB unit runner would
      // fail it on connect (its `REDIS_CLIENT_BASE_OPTIONS` import from
      // `../../services/redis` also hits this runner's auto-mock, which does
      // not export it). Belongs to vitest.integration.config.ts (already in
      // its include list).
      'src/services/portal/networkVisibilityReadModel.integration.test.ts',
      // #7731 portal hardware health: real-DB test, belongs to vitest.integration.config.ts.
      'src/services/portal/hardwareHealthReadModel.integration.test.ts',
      // #7732 portal hardware inventory: real-DB test, belongs to vitest.integration.config.ts.
      'src/services/portal/hardwareInventoryReadModel.integration.test.ts',
      // #7733 portal performance metrics: real-DB test, belongs to vitest.integration.config.ts.
      'src/services/portal/performanceReadModel.integration.test.ts',
      // Canary for issue #4046: asserts the process observes a non-UTC
      // offset. It must ONLY run under the pinned non-UTC pass
      // (vitest.config.tz.ts, TZ=America/Denver), where it belongs — it is
      // excluded here deliberately, not because it doesn't apply to the
      // unit runner: it WOULD fail on this (UTC) runner, since that is
      // exactly the point of the check.
      'src/__tests__/tzPinCanary.test.ts',
    ],
    setupFiles: ['src/__tests__/setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/__tests__/**',
        'src/db/schema/**',
        'src/index.ts'
      ]
    }
  }
});
