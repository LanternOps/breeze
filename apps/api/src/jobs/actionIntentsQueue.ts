/** The queue of approved intents: intentOutboxPublisher.ts adds to it, intentReleaseWorker.ts works it. */
export const ACTION_INTENTS_QUEUE_NAME = 'action-intents';
