import type { BackupHealthRow } from '@breeze/shared';

import { i18n } from '@/lib/i18n';
import { sessionMayReturn, wasNeverSent } from '@/lib/neverSent';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { groupNotStarted, isRunReason } from './BackupRunResult';

/**
 * "Back up now" of the backup health list. One request for each device; what the
 * server answers is all that is ever said about it. It is no part of the page: a run that
 * was confirmed goes on, and says how it ended, when the page shows something else.
 */

/** A row to start, frozen when it was asked for: the list may be read again meanwhile. */
export type BackupTarget = { key: string; deviceId: string; orgId: string; name: string };

/** How many devices are asked at the same time. */
const AT_A_TIME = 5;
/** How long one start may take. */
const START_LIMIT_MS = 30_000;
/** So many starts in a row without an answer end the run. */
const NO_ANSWERS_MAX = 5;
/** How often a device is asked again after "too many requests", and the longest wait before that: the whole window of the limit. */
const SLOW_DOWN_TRIES = 5;
const SLOW_DOWN_SECONDS = 60;
const NAMES_SHOWN = 10;

type RunEnd = 'signedOut' | 'sessionPending' | 'mfa' | 'outage';
type Start =
  /** `partly`: only some of its jobs. `notDue`: the next part of the first backup is not due; the other jobs started. */
  | { outcome: 'started'; partly?: boolean; notDue?: boolean }
  | { outcome: 'running' }
  /** `wait`: too many requests; the server did not look at the device, and takes it again after so many seconds. */
  | { outcome: 'refused'; code?: string; text: string; wait?: number }
  /** It left, and nobody knows what became of it. */
  | { outcome: 'unknown' }
  /** The server did nothing with it. `text`: what it said about that, if it said anything. */
  | { outcome: 'notSent'; ended: RunEnd; text?: string }
  /** Another person is signed in, or nobody: nothing is sent and nothing is said. */
  | { outcome: 'gone' };

const person = () => useAuthStore.getState().user?.id ?? null;
const t: typeof i18n.t = i18n.t;

/** The route answers a server error of its own with a reason, the jobs that run, or this text. */
const isRoutesOwn = (body: { code?: unknown; jobIds?: unknown; error?: unknown } | null | undefined) =>
  isRunReason(body?.code) || Array.isArray(body?.jobIds) || body?.error === 'Failed to create backup job';

async function start(target: BackupTarget, owner: string | null): Promise<Start> {
  const limit = new AbortController();
  // The server has it, or may have it.
  let left = false;
  let gone = false;
  let cause: unknown;
  let retryAfter: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('No answer in time'));
      limit.abort();
    }, START_LIMIT_MS);
  });
  try {
    const answer = await runAction({
      errorFallback: t('backup:backupOverviewContent.run.reason.request_failed'),
      // The caller says every outcome, for one device or for all of them together.
      suppressErrorToast: () => true,
      request: async () => {
        try {
          const response = await Promise.race([late, fetchWithAuth(`/backup/jobs/run/${encodeURIComponent(target.deviceId)}`, {
            method: 'POST',
            orgIdOverride: target.orgId,
            signal: limit.signal,
            beforeSend: () => {
              gone = person() !== owner;
              if (gone || limit.signal.aborted) throw new Error('Not sent any more');
              left = true;
            },
            // Turned away: it waits for a new session to leave again.
            onAnswer: (status) => { if (status === 401) left = false; },
          })]);
          retryAfter = response.headers?.get('Retry-After') ?? null;
          return response;
        } catch (err) {
          cause = err;
          throw err;
        }
      },
    });
    // A success that cannot be read does not say that a backup started.
    return { outcome: answer !== null && typeof answer === 'object' ? 'started' : 'unknown' };
  } catch (err) {
    if (gone || person() !== owner) return { outcome: 'gone' };
    if (!(err instanceof ActionError)) throw err;
    const body = err.body as { code?: string; error?: unknown; jobIds?: unknown } | null | undefined;
    if (err.status === 0) {
      if (wasNeverSent(cause)) return { outcome: 'notSent', ended: sessionMayReturn(cause) ? 'sessionPending' : 'signedOut' };
      if (left) return { outcome: 'unknown' };
      return { outcome: 'notSent', ended: 'sessionPending' };
    }
    if (err.status === 401) return { outcome: 'notSent', ended: 'signedOut' };
    if (err.code === 'MFA_REQUIRED') return { outcome: 'notSent', ended: 'mfa', text: err.message };
    // Some of its jobs run. For a first backup whose next part is not due that is all there was to start.
    if (Array.isArray(body?.jobIds) && body.jobIds.length > 0) {
      const notDue = err.code === 'seed_not_due';
      return { outcome: 'started', partly: !notDue, notDue };
    }
    if (err.code === 'already_running') return { outcome: 'running' };
    // A gateway, or a server that is not up, says nothing about the device.
    if (err.status >= 500 && !isRoutesOwn(body)) return { outcome: 'unknown' };
    if (err.status === 429) {
      const named = retryAfter === null ? NaN : Number(retryAfter);
      const wait = Number.isFinite(named) && named >= 0 ? Math.min(named, SLOW_DOWN_SECONDS) : SLOW_DOWN_SECONDS;
      return { outcome: 'refused', code: err.code, text: err.message, wait };
    }
    return { outcome: 'refused', code: err.code, text: err.message };
  } finally {
    clearTimeout(timer);
  }
}

const reasonText = (code: string | undefined, text: string) =>
  isRunReason(code) ? t(/* i18n-dynamic */ `backup:backupOverviewContent.run.reason.${code}`) : text;

export const listNames = (names: string[], shown = NAMES_SHOWN) => names.slice(0, shown).join(', ')
  + (names.length > shown ? ` ${t('backup:backupOverviewContent.run.more', { count: names.length - shown })}` : '');

const mayHaveStarted = ({ outcome }: Start) => outcome === 'started' || outcome === 'running' || outcome === 'unknown';

/** Starts one device and says what came of it, in the words of its Backup tab. True when the list is worth reading again. */
export async function backUpOne(target: BackupTarget): Promise<boolean> {
  const result = await start(target, person());
  const say = (type: 'success' | 'info' | 'warning' | 'error', message: string) =>
    showToast({ type, message: t('backup:backupHealth.backUpNow.ofDevice', { device: target.name, message }) });
  switch (result.outcome) {
    case 'started':
      if (result.notDue) say('info', `${t('backup:seedJobs.seed_not_due')} ${t('backup:seedJobs.otherStarted')}`);
      else if (result.partly) showToast({ type: 'warning', message: `${t('backup:backupOverviewContent.run.partly', { count: 1 })} ${target.name}` });
      else say('success', t('backup:deviceBackupTab.backupStartedForThisDevice'));
      break;
    case 'running':
      say('info', t('backup:deviceBackupTab.aBackupIsAlreadyRunningForThisDevice'));
      break;
    case 'refused':
      say('error', result.code === 'offline' ? t('backup:deviceBackupTab.backupsStartOnlyWhenOnline')
        : result.code === 'seed_not_due' ? t('backup:seedJobs.seed_not_due') : reasonText(result.code, result.text));
      break;
    case 'unknown':
      showToast({ type: 'warning', message: `${t('backup:backupOverviewContent.run.unknown', { count: 1 })} ${target.name}` });
      break;
    case 'notSent':
      // Without a session the redirect to the sign-in says it.
      if (result.ended !== 'signedOut') say('error', result.text ?? t('backup:backupOverviewContent.run.startFailed'));
      break;
    case 'gone':
      break;
  }
  return mayHaveStarted(result);
}

/** Starts every device, a few at a time, and ends with one message. True when the list is worth reading again. */
export async function backUpSeveral(targets: readonly BackupTarget[], onProgress: (done: number) => void): Promise<boolean> {
  const owner = person();
  const queue = [...targets];
  const refused: Array<{ name: string; reason: string }> = [];
  const unknown: string[] = [];
  const partly: string[] = [];
  const notDue: string[] = [];
  let started = 0;
  let running = 0;
  let noAnswers = 0;
  let ended: RunEnd | undefined;
  let gone = false;
  const asked = () => started + running + refused.length + unknown.length;
  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (ended || gone) return;
      if (person() !== owner) {
        gone = true;
        return;
      }
      let result = await start(next, owner);
      for (let tries = 1; result.outcome === 'refused' && result.wait !== undefined && tries < SLOW_DOWN_TRIES; tries += 1) {
        const seconds = result.wait;
        await new Promise((resolve) => { setTimeout(resolve, seconds * 1000); });
        if (ended || gone) return;
        result = await start(next, owner);
      }
      noAnswers = result.outcome === 'unknown' ? noAnswers + 1 : 0;
      switch (result.outcome) {
        case 'started':
          started += 1;
          if (result.partly) partly.push(next.name);
          if (result.notDue) notDue.push(next.name);
          break;
        case 'running': running += 1; break;
        case 'refused': refused.push({ name: next.name, reason: reasonText(result.code, result.text) }); break;
        case 'unknown': unknown.push(next.name); break;
        case 'notSent': ended ??= result.ended; return;
        case 'gone': gone = true; return;
      }
      if (noAnswers >= NO_ANSWERS_MAX) ended ??= 'outage';
      onProgress(asked());
    }
  };
  await Promise.all(Array.from({ length: AT_A_TIME }, work));
  if (gone || person() !== owner) return false;

  const notSent = targets.length - asked();
  const counts = { started, running, refused: refused.length, unknown: unknown.length };
  const message = notSent > 0
    ? [ended && t(/* i18n-dynamic */ `backup:backupOverviewContent.run.ended.${ended}`), t('backup:backupHealth.backUpNow.resultEnded', { ...counts, notSent })].filter(Boolean).join(' ')
    : t('backup:backupHealth.backUpNow.result', counts);
  const detail = [
    ...groupNotStarted(refused).map((group) => `${t('backup:backupOverviewContent.run.group', { reason: group.reason, count: group.count })}: ${listNames(group.names, 3)}.`),
    unknown.length > 0 && `${t('backup:backupOverviewContent.run.unknown', { count: unknown.length })} ${listNames(unknown, 3)}.`,
    partly.length > 0 && `${t('backup:backupOverviewContent.run.partly', { count: partly.length })} ${listNames(partly, 3)}.`,
    notDue.length > 0 && `${t('backup:backupOverviewContent.run.group', { reason: t('backup:backupOverviewContent.run.reason.seed_not_due'), count: notDue.length })}: ${listNames(notDue, 3)}.`,
  ].filter(Boolean).join(' ');
  const allWell = refused.length + unknown.length + partly.length + notSent === 0;
  showToast({
    type: allWell ? (started > 0 ? 'success' : 'info') : 'warning',
    message,
    // Names and reasons take longer to read than a success: it stays until it is closed.
    ...(detail ? { detail, duration: 0 } : {}),
  });
  return started + running + unknown.length > 0;
}
