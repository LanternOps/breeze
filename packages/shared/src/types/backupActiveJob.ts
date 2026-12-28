/**
 * An in-flight backup job as the device status endpoint returns it
 * (`GET /backup/status/:deviceId` → `data.activeJobs`, #11027). The web derives
 * phase, speed, ETA and stall state from these fields
 * (apps/web/src/components/backup/backupJobProgress.ts).
 */
export type ActiveBackupJob = {
  id: string;
  status: 'pending' | 'running';
  /** Current helper activity, when reported by a running job. */
  phase?: string | null;
  bytesProcessed?: number | null;
  phaseFiles?: number | null;
  /** The seed series this job belongs to; null for an ordinary job. Absent on an older API. */
  seedSeriesId?: string | null;
  backupMode: string | null;
  backupType: string | null;
  createdAt: string;
  startedAt: string | null;
  totalSize: number | null;
  transferredSize: number | null;
  fileCount: number | null;
  totalFiles: number | null;
  /**
   * What a resumed run has checked of the data it already uploaded (#13805).
   * transferredSize stays 0 for that whole pass; no total exists for it.
   * Absent on an older API during a rolling deploy.
   */
  verifiedSize?: number | null;
  verifiedFiles?: number | null;
  lastProgressAt: string | null;
  lastKeepaliveAt: string | null;
  /** A pending job that has not been sent because its device is not connected. Absent on an older API. */
  waitingForDevice?: boolean;
  /** Latest `resumed_at` of this job's `snapshot_write` storage sessions. */
  resumedAt: string | null;
  /**
   * While a running job waits for an interrupted earlier run to release the
   * snapshot (#12693): when it may start uploading. Null when it is not
   * waiting. Absent on an older API during a rolling deploy.
   */
  writerWaitUntil?: string | null;
  /** The agent is waiting even when the API cannot estimate the release time. */
  writerPhase?: 'waiting_for_previous_writer';
  /** The earlier unfinished backup was too old to continue, so this run began again. */
  startedOver?: boolean;
};

/** An interrupted backup that clearly cannot finish in the time it has, in hours. */
export type BackupFinishForecast = { needHours: number; leftHours: number };
