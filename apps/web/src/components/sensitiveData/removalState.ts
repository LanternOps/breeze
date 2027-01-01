import type { Finding } from './findingColumns';

/** The actions that a device carries out. The others change the finding itself, and its status says so. */
export const REMOVAL_ACTIONS = ['encrypt', 'quarantine', 'secure_delete'] as const;
export type RemovalAction = (typeof REMOVAL_ACTIONS)[number];

/**
 * How long a request may be waiting: 7 days for the device to come online (the server's default for
 * these commands) and 2 hours to carry it out. The server writes nothing on the finding when a command
 * runs out, so an older request is not taken for a waiting one.
 */
const MAY_WAIT_MS = (7 * 24 + 2) * 60 * 60 * 1000;

export interface RemovalState {
  action: RemovalAction;
  /** `silent`: asked for, and no answer came within the time it may wait. */
  state: 'waiting' | 'silent' | 'failed' | 'done';
  /** Since when, as the server wrote it. */
  at: string | null;
  /** The device ran out of time, rather than failed. */
  timedOut: boolean;
}

/** A finding whose request could not be queued, as the answer to it said. */
export interface NotQueued {
  action: RemovalAction;
  reason: string;
  /** The time that the server wrote on the finding with that request; undefined until it was read. */
  stamp?: string | null;
}

const isRemoval = (action: unknown): action is RemovalAction => REMOVAL_ACTIONS.some((known) => known === action);
const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

/** What was asked for on a finding, and what became of it. Null: nothing that a device carries out. */
export function removalStateOf({ remediationAction, remediationMetadata }: Finding, now = Date.now()): RemovalState | null {
  if (!isRemoval(remediationAction) || typeof remediationMetadata !== 'object' || remediationMetadata === null) return null;
  const { source, queuedAt, commandStatus, completedAt } = remediationMetadata;
  const base = { action: remediationAction, timedOut: false };
  if (commandStatus === 'completed') return { ...base, state: 'done', at: text(completedAt) };
  if (text(commandStatus)) return { ...base, state: 'failed', at: text(completedAt), timedOut: commandStatus === 'timeout' };
  if (source !== 'queued') return null;
  const at = text(queuedAt);
  // A time that cannot be read says nothing about how long it waits.
  const since = at ? now - new Date(at).getTime() : Number.NaN;
  return { ...base, state: since <= MAY_WAIT_MS ? 'waiting' : 'silent', at };
}

/**
 * The server writes "queued" on every finding of a request, also on one whose command it could not
 * queue. What the answer said about that one holds until the finding says something newer.
 */
export function notQueuedOf(finding: Finding, known: NotQueued | undefined): NotQueued | null {
  if (!known) return null;
  return known.stamp === undefined || known.stamp === stampOf(finding) ? known : null;
}

/** When the last request on a finding was made, or null when it holds none that is open. */
export const stampOf = ({ remediationMetadata }: Finding): string | null =>
  (typeof remediationMetadata === 'object' && remediationMetadata !== null ? text(remediationMetadata.queuedAt) : null);

/** The action that a finding waits for, and that is not asked for again meanwhile. */
export function waitingFor(finding: Finding, known: NotQueued | undefined): RemovalAction | null {
  if (notQueuedOf(finding, known)) return null;
  const removal = removalStateOf(finding);
  return removal?.state === 'waiting' ? removal.action : null;
}
