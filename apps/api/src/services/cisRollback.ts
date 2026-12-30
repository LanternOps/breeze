/**
 * Breeze has no rollback of a CIS fix (#15501). The agent applies the fix for a
 * known check whatever `action` it is sent, so a "rollback" would apply the fix
 * again and report success. Every place that can start one refuses it with this
 * code and message until the agent can undo a fix.
 */
export const CIS_ROLLBACK_NOT_AVAILABLE_CODE = 'CIS_ROLLBACK_NOT_AVAILABLE';

/** Shown for requests that never finished as well, so it does not promise that THIS action has a hint. */
export const CIS_ROLLBACK_NOT_AVAILABLE_MESSAGE =
  'Breeze cannot roll back a CIS fix yet. Nothing was changed. '
  + 'A finished fix keeps a rollback hint that helps a person undo it by hand.';
