import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { pgTable, uuid, text, timestamp, jsonb, pgEnum, integer, bigint, index, check } from 'drizzle-orm/pg-core';
import { devices } from './devices';
import { users } from './users';
import { organizations } from './orgs';
import { REMOTE_SESSION_END_REASONS, type RemoteSessionEndReason } from '@breeze/shared';

export const remoteSessionTypeEnum = pgEnum('remote_session_type', ['terminal', 'desktop', 'file_transfer']);
export const remoteSessionStatusEnum = pgEnum('remote_session_status', ['pending', 'connecting', 'active', 'disconnected', 'failed', 'denied']);

// A remote session that is still live (or coming up). Rendered as an inline
// literal on purpose: the planner only proves a partial index usable when the
// predicate is a constant in the query text (a bound parameter falls back to a
// sequential scan under generic plans; see routes/devices/events.ts
// NON_AGENT_ACTOR). It MUST match the predicate of remote_sessions_device_live_idx
// as created by its migration, which is what actually defines the index (the
// Drizzle declaration below creates nothing and db:check-drift does not compare
// them). Changing this list is schema drift: it needs a new migration that
// rebuilds the index. Same set as ACTIVE_REMOTE_SESSION_STATUSES
// (services/remoteSessionTeardown.ts).
export const REMOTE_SESSION_LIVE_STATUSES = ['pending', 'connecting', 'active'] as const;
export const remoteSessionIsLive = (status: AnyColumn | SQL) =>
  sql`${status} IN (${sql.raw(REMOTE_SESSION_LIVE_STATUSES.map((v) => `'${v}'`).join(', '))})`;

export const remoteSessions = pgTable('remote_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  deviceId: uuid('device_id').notNull().references(() => devices.id),
  orgId: uuid('org_id').notNull().references(() => organizations.id),
  userId: uuid('user_id').notNull().references(() => users.id),
  type: remoteSessionTypeEnum('type').notNull(),
  status: remoteSessionStatusEnum('status').notNull().default('pending'),
  webrtcOffer: text('webrtc_offer'),
  webrtcAnswer: text('webrtc_answer'),
  // Exact command generation currently authorized to report the endpoint's
  // answer/consent verdict. Re-offering replaces this value, invalidating a
  // delayed result from the superseded start command.
  desktopStartCommandId: text('desktop_start_command_id'),
  desktopPromptMode: text('desktop_prompt_mode').$type<'off' | 'notify' | 'consent'>(),
  // consentUnavailableBehavior the same start shipped to the agent (#6819).
  // A consent-mode answer reporting consentReason helper_absent/timeout may
  // activate the session only when this is 'proceed'. NULL (pre-#6819 rows, or
  // a start with no prompt block) is treated as not-proceed.
  desktopConsentUnavailableBehavior: text('desktop_consent_unavailable_behavior').$type<'proceed' | 'block'>(),
  // Start/terminal fence (#5533). Monotonic generation bumped by BOTH
  // the start-intent commit and (W03) the terminal-intent commit, so every
  // start decision is linearized against every terminal decision. Carried to
  // the agent as a canonical decimal STRING and compared as bigint/int64 on
  // every hop — it must never pass through a JavaScript `Number`, hence
  // mode: 'bigint'.
  desktopStartGeneration: bigint('desktop_start_generation', { mode: 'bigint' }).notNull().default(0n),
  // The generation at which this session was declared terminal; NULL while live.
  terminalGeneration: bigint('terminal_generation', { mode: 'bigint' }),
  // 'pending' from the terminal-intent commit, 'confirmed' once the agent's
  // stop result lands. A start is refused unless this is 'none'.
  terminationPhase: text('termination_phase').$type<'none' | 'pending' | 'confirmed'>().notNull().default('none'),
  iceCandidates: jsonb('ice_candidates').default([]),
  // The session's original start: the first agent answer, or the first
  // WebSocket-fallback start. Never moved by a reconnect; the lease hard
  // deadline (max duration) is measured from it (#11113).
  startedAt: timestamp('started_at'),
  // The latest start attempt: every committed offer or WebSocket-fallback start,
  // and every agent answer. Creation time until the first attempt. Stale cleanup
  // and the pending/connecting reaper are measured from it, so a session that is
  // renegotiating is not ended as stale (#11149).
  lastStartAttemptAt: timestamp('last_start_attempt_at', { withTimezone: true }).defaultNow().notNull(),
  endedAt: timestamp('ended_at'),
  durationSeconds: integer('duration_seconds'),
  bytesTransferred: bigint('bytes_transferred', { mode: 'bigint' }),
  recordingUrl: text('recording_url'),
  errorMessage: text('error_message'),
  // users.permissions_epoch as it stood when this session was created — the
  // durable baseline the revocation-lease renew recheck compares against.
  // Redis holds only the lease TTL, so a renew after a Redis flush re-derives
  // the baseline from here. NULL on rows predating the revocation lease.
  permissionsEpochSnapshot: bigint('permissions_epoch_snapshot', { mode: 'number' }),
  // users.auth_epoch / users.mfa_epoch of the sign-in that opened this session
  // (services/remoteSessionSignIn.ts). The live check of an open socket compares
  // them with the user row, so a sign-out ends the session whatever Redis
  // remembers. NULL on rows from before 2027-03-03 and on rows the previous
  // release writes during a rolling update.
  authEpochSnapshot: integer('auth_epoch_snapshot'),
  mfaEpochSnapshot: integer('mfa_epoch_snapshot'),
  // Why the session ended (#11839; first value 'ended_by_user' from #10190 W06).
  // Written by every terminal writer through terminalIntentSet as
  // COALESCE(existing, new), so a reason recorded while the row was still live
  // (the agent's desk-userend) is never overwritten. desktopUserEnd.ts is the
  // one writer outside the contract: it sets 'ended_by_user' on a live row, or
  // replaces the generic 'peer_disconnected' its own stop recorded first. NULL = not recorded (rows
  // that predate #11839). Closed set REMOTE_SESSION_END_REASONS, CHECK-
  // constrained (widened by 2027-01-24-220000-remote-sessions-end-reason-widen.sql).
  endReason: text('end_reason').$type<RemoteSessionEndReason>(),
  createdAt: timestamp('created_at').defaultNow().notNull()
}, (t) => [
  // W06 (#3900): one user's ended sessions for a day window; partial so the
  // long tail of never-ended rows costs nothing. DOCUMENTS the index created by
  // migration 2026-09-25-time-entry-source-and-suggestion-decisions.sql — this
  // declaration does not create it (same situation as the note on
  // notifications.ts:57-64).
  index('remote_sessions_user_ended_idx').on(t.userId, t.endedAt).where(sql`${t.endedAt} IS NOT NULL`),
  // GET /remote/devices/:deviceId/active-sessions reads a device's live rows.
  // Created CONCURRENTLY by 2026-12-05-100000-device-live-session-indexes.sql.
  index('remote_sessions_device_live_idx')
    .on(t.deviceId)
    .where(remoteSessionIsLive(t.status)),
  // #4342 W5 retention (2027-01-23-130000, built CONCURRENTLY): ended-session
  // age scan (jobs/historyRetention/accessHistory.ts).
  index('remote_sessions_terminal_age_idx')
    .on(sql`(COALESCE(${t.endedAt}, ${t.createdAt}))`)
    .where(sql`${t.status} IN ('disconnected', 'failed', 'denied')`),
  check(
    'remote_sessions_desktop_prompt_mode_check',
    sql`${t.desktopPromptMode} IS NULL OR ${t.desktopPromptMode} IN ('off', 'notify', 'consent')`,
  ),
  check(
    'remote_sessions_desktop_consent_unavailable_behavior_check',
    sql`${t.desktopConsentUnavailableBehavior} IS NULL OR ${t.desktopConsentUnavailableBehavior} IN ('proceed', 'block')`,
  ),
  check(
    'remote_sessions_end_reason_check',
    sql`${t.endReason} IS NULL OR ${t.endReason} IN (${sql.raw(REMOTE_SESSION_END_REASONS.map((v) => `'${v}'`).join(', '))})`,
  ),
  check(
    'remote_sessions_termination_phase_check',
    sql`${t.terminationPhase} IN ('none', 'pending', 'confirmed')`,
  ),
  check(
    'remote_sessions_terminal_generation_phase_check',
    sql`(${t.terminationPhase} = 'none' AND ${t.terminalGeneration} IS NULL) OR (${t.terminationPhase} <> 'none' AND ${t.terminalGeneration} IS NOT NULL)`,
  ),
  check(
    'remote_sessions_desktop_start_binding_check',
    sql`(${t.desktopStartCommandId} IS NULL AND ${t.desktopPromptMode} IS NULL) OR (${t.desktopStartCommandId} IS NOT NULL AND ${t.desktopPromptMode} IS NOT NULL)`,
  ),
]);
