// Sends one action for many findings to the routes that carry it out: the Breeze
// agent takes one threat a request, SentinelOne a group of one organization. It
// shows nothing; the caller tells the one result.
import type { FindingActionName, FindingKey, FindingKind, FindingRow } from '@breeze/shared';
import { S1_THREAT_IDS_MAX, sendS1ThreatActions, type S1ThreatActionType } from '@/lib/edr';
import { i18n } from '@/lib/i18n';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';
import { claimThreatRequests, releaseThreatRequests, s1RequestKey, threatRequestKey } from '../threatRequests';
import { findingBlockReason, findingSourceLabel } from './findingLabels';
import { offeredActions } from './offeredActions';

/** What became of one action on several findings. Each finding is in one of the three lists. */
export interface SendResult {
  sent: FindingKey[];
  /** `mayHaveHappened`: no clear answer came, so it must not be sent again before somebody looked. */
  refused: Array<{ key: FindingKey; reason: string; mayHaveHappened?: true }>;
  notSent: Array<{ key: FindingKey; reason: string }>;
  /** What the server adds to requests that it did send; absent for none. */
  warnings?: string[];
  /** The session ended on the way: the sign-in redirect says so, not the caller. */
  signedOut?: true;
}

/** The actions that have a route, for each kind of finding. */
const ROUTES: Record<FindingKind, readonly FindingActionName[]> = {
  breeze: ['quarantine', 'remove', 'restore'],
  s1: ['quarantine', 'kill', 'rollback'] satisfies S1ThreatActionType[],
  huntress: [],
  edr: [],
};

/** Whether the server names the action on the row, blocked or not, and Breeze has a way to send it. */
export const hasFindingAction = (action: FindingActionName, row: FindingRow): boolean =>
  ROUTES[row.kind].includes(action) && offeredActions(row).some(({ name }) => name === action);

/** Whether the action can be sent for the row as it was read, else why not. */
export function findingActionVerdict(action: FindingActionName, row: FindingRow): true | { reason: string } {
  const offered = hasFindingAction(action, row) && offeredActions(row).find(({ name }) => name === action);
  if (!offered) {
    return {
      reason: row.kind === 'breeze'
        ? i18n.t('threatActions:notForBreeze')
        : i18n.t('threatActions:notForSource', { source: findingSourceLabel(row.source) }),
    };
  }
  return offered.blocked ? { reason: findingBlockReason(offered.blocked, row.source, i18n.t) } : true;
}

/** What takes one request at a time: the device of a SentinelOne row, else the finding. */
export const findingRequestKey = (row: FindingRow): string =>
  row.kind === 's1' ? s1RequestKey({ id: row.id, deviceId: row.device?.id ?? null }) : threatRequestKey(row.id);

/** The finding itself, whichever device a reading of it names. */
const ownRequestKey = (row: FindingRow): string =>
  row.kind === 's1' ? s1RequestKey({ id: row.id, deviceId: null }) : threatRequestKey(row.id);

/** Why a row waits while a request for it, or for its device, is on its way; null when it does not. */
export function findingInFlightReason(row: FindingRow, isTaken: (key: string) => boolean): string | null {
  const [own, whole] = [ownRequestKey(row), findingRequestKey(row)];
  if (whole !== own && isTaken(whole)) return i18n.t('security:threatActionDialog.deviceInFlight');
  return isTaken(own) ? i18n.t('security:threatActionDialog.threatInFlight') : null;
}

function groupBy(rows: FindingRow[], of: (row: FindingRow) => string): Map<string, FindingRow[]> {
  const groups = new Map<string, FindingRow[]>();
  for (const row of rows) {
    const group = groups.get(of(row));
    if (group) group.push(row);
    else groups.set(of(row), [row]);
  }
  return groups;
}

/** SentinelOne rows of one organization in groups of at most `S1_THREAT_IDS_MAX`; a device is split only when it alone has more. */
function groupsOf(rows: FindingRow[]): FindingRow[][] {
  const byDevice = groupBy(rows, findingRequestKey);
  const groups: FindingRow[][] = [];
  for (const ofDevice of byDevice.values()) {
    for (let from = 0; from < ofDevice.length; from += S1_THREAT_IDS_MAX) {
      const part = ofDevice.slice(from, from + S1_THREAT_IDS_MAX);
      const last = groups.at(-1);
      if (last && last.length + part.length <= S1_THREAT_IDS_MAX) last.push(...part);
      else groups.push(part);
    }
  }
  return groups;
}

interface Listeners { beforeSend(): void; onAnswer(status: number): void }
interface Request {
  rows: FindingRow[];
  send(listeners: Listeners): Promise<{ unmatched: string[] | null; warnings: string[] }>;
}

const quiet = () => ({ errorFallback: i18n.t('threatActions:send.failed'), suppressErrorToast: () => true });

function requestsFor(action: FindingActionName, rows: FindingRow[]): Request[] {
  const breeze = rows.filter((row) => row.kind === 'breeze').map((row): Request => ({
    rows: [row],
    async send(listeners) {
      const answer = await runAction<{ data?: { id?: unknown } | null } | null>({
        ...quiet(),
        request: () => fetchWithAuth(`/security/threats/${row.id}/${action}`, { method: 'POST', orgIdOverride: row.orgId, ...listeners }),
      });
      // The route names the threat that it queued the command for: another answer is not its word.
      return { unmatched: answer?.data?.id === row.id ? [] : null, warnings: [] };
    },
  }));
  const byOrg = groupBy(rows.filter((row) => row.kind === 's1'), (row) => row.orgId);
  const s1 = [...byOrg].flatMap(([orgId, ofOrg]) => groupsOf(ofOrg).map((group): Request => ({
    rows: group,
    send: (listeners) => sendS1ThreatActions(orgId, group.map(({ id }) => id), action as S1ThreatActionType, { ...quiet(), ...listeners }),
  })));
  return [...breeze, ...s1];
}

/**
 * Sends one action for these findings, one request after the other, and never
 * the same one twice: not for a row that another request is under way for, and
 * not again by itself when an answer does not come.
 */
export async function sendFindingAction(action: FindingActionName, rows: FindingRow[]): Promise<SendResult> {
  const result: SendResult = { sent: [], refused: [], notSent: [] };
  const warnings = new Set<string>();
  const able: FindingRow[] = [];
  for (const row of new Map(rows.map((each) => [each.key, each])).values()) {
    const verdict = findingActionVerdict(action, row);
    if (verdict === true) able.push(row);
    else result.notSent.push({ key: row.key, reason: verdict.reason });
  }

  // The finding as well as its device: another place can have read the same finding with another device.
  const held = claimThreatRequests([...new Set(able.flatMap((row) => [ownRequestKey(row), findingRequestKey(row)]))]);
  try {
    const free: FindingRow[] = [];
    for (const row of able) {
      const reason = findingInFlightReason(row, (key) => !held.has(key));
      if (reason === null) free.push(row);
      else result.notSent.push({ key: row.key, reason });
    }

    let stopped = false;
    for (const request of requestsFor(action, free)) {
      const notStarted = () => {
        const reason = i18n.t('threatActions:send.notStarted');
        result.notSent.push(...request.rows.map(({ key }) => ({ key, reason })));
      };
      const unclear = (cause: string) => {
        const reason = i18n.t('threatActions:send.unclear', { reason: cause });
        result.refused.push(...request.rows.map(({ key }) => ({ key, reason, mayHaveHappened: true as const })));
      };
      if (stopped) {
        notStarted();
        continue;
      }

      // `fetchWithAuth` can fail before the request leaves the browser, or send it again after a 401.
      let left = false;
      let status: number | null = null;
      try {
        const answer = await request.send({
          beforeSend: () => { left = true; status = null; },
          onAnswer: (code) => { status = code; },
        });
        for (const warning of answer.warnings) warnings.add(warning);
        if (answer.unmatched === null) {
          unclear(i18n.t('threatActions:send.noAnswer'));
          continue;
        }
        const unmatched = new Set(answer.unmatched);
        for (const { key, id } of request.rows) {
          if (unmatched.has(id)) result.notSent.push({ key, reason: i18n.t('threatActions:send.unmatched') });
          else result.sent.push(key);
        }
      } catch (err) {
        if (!left || status === 401) {
          // Refused before anything was done, and the next one would be as well.
          stopped = true;
          if (err instanceof ActionError && err.status === 401) result.signedOut = true;
          notStarted();
        } else if (status === null) {
          // The connection is gone: each further request would become as unclear.
          stopped = true;
          unclear(i18n.t('threatActions:send.noAnswer'));
        } else {
          const reason = err instanceof Error ? err.message : i18n.t('threatActions:send.failed');
          if (status >= 500) unclear(reason);
          else result.refused.push(...request.rows.map(({ key }) => ({ key, reason })));
        }
      }
    }
  } finally {
    releaseThreatRequests(held);
  }
  if (warnings.size > 0) result.warnings = [...warnings];
  return result;
}
