/**
 * Generic deployments (`/deployments`, the `manage_deployments` AI tool) can be
 * created and read, but nothing sends their work to a device (#15469). Every
 * call that would claim to start one gives this answer and writes nothing.
 * `/software/deployments` is a separate feature and is not affected.
 */
export const DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE = 'DEPLOYMENT_SENDING_NOT_AVAILABLE';

export const DEPLOYMENT_SENDING_NOT_AVAILABLE_MESSAGE =
  'This deployment was not started: generic deployments cannot send work to devices yet. '
  + 'For software, use software deployments. For a script, run the script on the devices or use an automation.';

/** The answer's body, for the routes and the AI tool alike. */
export const DEPLOYMENT_SENDING_NOT_AVAILABLE_BODY = Object.freeze({
  error: DEPLOYMENT_SENDING_NOT_AVAILABLE_MESSAGE,
  code: DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE,
});

/** What the stale command reaper records on a device row that was waiting. The agent was never asked. */
export const DEPLOYMENT_NOT_SENT_TO_DEVICE_ERROR =
  'This deployment was not sent to the device: generic deployments cannot send work to devices yet.';
