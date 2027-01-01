/**
 * What this version of the server can do, by name (#15431). An instance record
 * (instanceRegistry.ts) and the names of the job workers carry the list, so
 * other processes can tell whether every running server knows a feature
 * (serverFeatures.ts, which re-exports everything here).
 *
 * LEAF: imports nothing, so the registry and every worker can import it.
 */

/** Each feature adds its own name in its own wave. */
export type ServerFeature = 'policy_window' | 'software_list_answers';

/** What every process of this version can do. With an empty list nothing is asked, and no worker gets a name. */
export const SERVER_FEATURES: readonly ServerFeature[] = [
  'software_list_answers',
];

export interface FeatureQueues {
  /** Each of these queues has a worker, and all its workers name the feature. */
  atLeastOne: readonly string[];
  /** All workers of these queues name the feature; none at all is fine. */
  ifAny: readonly string[];
}

/** The queues whose workers do a feature's work. A test holds that every worker on them passes {@link featureWorkerName}. */
export const FEATURE_QUEUES: Record<ServerFeature, FeatureQueues> = {
  // The scheduler's queue too: a process whose reaper could not start closes that
  // worker and reaps on a timer, so the reaper's queue alone does not show it.
  policy_window: { atLeastOne: ['stale-command-reaper', 'software-deployment-scheduler'], ifAny: [] },
  software_list_answers: {
    atLeastOne: ['software-compliance', 'software-remediation', 'action-intents'],
    ifAny: ['flow-runs', 'ai-agent'],
  },
};

export const FEATURE_WORKER_NAME_PREFIX = 'features:';

export function workerNameFor(features: readonly string[]): string | undefined {
  return features.length > 0 ? FEATURE_WORKER_NAME_PREFIX + features.join(',') : undefined;
}

/** BullMQ worker `name`: `features:a,b`, no spaces; undefined with no feature. */
export function featureWorkerName(): string | undefined {
  return workerNameFor(SERVER_FEATURES);
}
