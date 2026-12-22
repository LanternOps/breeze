import type { ActionFormValues } from './AutomationForm';

/**
 * How the Job editor reads a stored action into its form and builds it again
 * for a save. The server replaces the actions as a whole, so a field that is
 * not sent is lost. The form shows only some fields of an action; the action as
 * it was stored travels with its row (`stored`), so it follows the row when
 * another one is removed, and `buildActionPayload` sends the rest back.
 */

type ActionType = ActionFormValues['type'];

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Narrows a stored `run_script` action's run context to the `script_run_as`
 * enum (#4888).
 *
 * `'elevated'` is INCLUDED even though the control cannot hand it out: it is a
 * legal stored value (`automationRuntime.normalizeAutomationActions` keeps
 * it), and dropping it here would mean opening an elevated automation for an
 * unrelated edit and silently downgrading it on save. `RunContextSelect`
 * renders it as a disabled option so the value is visible and survives the
 * round trip untouched.
 */
function asRunAs(value: unknown): 'system' | 'user' | 'elevated' | undefined {
  return value === 'system' || value === 'user' || value === 'elevated' ? value : undefined;
}

/**
 * #5128 W4 — read the stored offline behaviour back so opening an automation
 * for edit shows what is actually in effect. Absent stays absent: an action
 * saved before the field existed must round-trip byte-identically until the
 * operator changes it (the API defaults it to 'queue').
 */
function asWhenOffline(value: unknown): 'queue' | 'skip' | undefined {
  return value === 'queue' || value === 'skip' ? value : undefined;
}

/**
 * Per action type, the fields the form edits itself, with the older names the
 * server also reads for them. Everything else of a stored action is carried.
 */
const FORM_FIELDS: Record<ActionType, readonly string[]> = {
  run_script: ['type', 'scriptId', 'script_id', 'runAs', 'whenOffline'],
  send_notification: ['type', 'notificationChannelId', 'channelId', 'notification_channel_id'],
  create_alert: ['type', 'alertSeverity', 'severity', 'alertMessage', 'message', 'title'],
  execute_command: ['type', 'command', 'whenOffline'],
  deploy_software: ['type', 'catalogId', 'catalog_id'],
  ai_triage: ['type'],
};

function storedScriptId(action: Record<string, unknown>): string | undefined {
  return asString(action.scriptId) ?? asString(action.script_id);
}

/** The fields of the stored action that the form does not show and that still belong to it. */
function carriedFields(action: ActionFormValues): Record<string, unknown> {
  const { stored } = action;
  if (!stored || stored.type !== action.type) return {};
  const carried = Object.fromEntries(
    Object.entries(stored).filter(([key]) => !FORM_FIELDS[action.type].includes(key)),
  );
  // Parameters are the answers to one script's questions: another script does not take them over.
  if (action.type === 'run_script' && action.scriptId !== storedScriptId(stored)) delete carried.parameters;
  // An alert stored with the older name of its title.
  if (action.type === 'create_alert' && carried.alertTitle === undefined && asString(stored.title) !== undefined) {
    carried.alertTitle = stored.title;
  }
  return carried;
}

export function normalizeActionForForm(value: unknown): ActionFormValues {
  const action = isPlainRecord(value) ? value : {};
  const type = asString(action.type);

  if (type === 'send_notification') {
    return {
      type,
      stored: action,
      notificationChannelId:
        asString(action.notificationChannelId) ?? asString(action.channelId) ?? asString(action.notification_channel_id)
    };
  }

  if (type === 'create_alert') {
    return {
      type,
      stored: action,
      alertSeverity: (asString(action.alertSeverity) ?? asString(action.severity) ?? 'medium') as ActionFormValues['alertSeverity'],
      alertMessage: asString(action.alertMessage) ?? asString(action.message) ?? ''
    };
  }

  if (type === 'execute_command') {
    return {
      type,
      stored: action,
      command: asString(action.command) ?? '',
      whenOffline: asWhenOffline(action.whenOffline)
    };
  }

  if (type === 'deploy_software') {
    return {
      type,
      stored: action,
      catalogId: asString(action.catalogId) ?? asString(action.catalog_id)
    };
  }

  return {
    type: 'run_script',
    stored: action,
    scriptId: storedScriptId(action),
    // #4888 — read the stored run-context override back so opening an
    // automation for edit shows the choice that is actually in effect.
    // Without this the form would render "Script default" for an action that
    // overrides it, and the next save would erase the override.
    runAs: asRunAs(action.runAs),
    whenOffline: asWhenOffline(action.whenOffline)
  };
}

export function buildActionPayload(action: ActionFormValues): Record<string, unknown> {
  const carried = carriedFields(action);

  if (action.type === 'run_script') {
    return {
      ...carried,
      type: action.type,
      scriptId: action.scriptId,
      // #4888 — each field the form edits is named here, so one added to the
      // form must be added here (and to FORM_FIELDS) too, or the choice is
      // dropped between Save and the request. `undefined` is omitted by
      // JSON.stringify, which is what "Script default" has to serialise to.
      ...(action.runAs ? { runAs: action.runAs } : {}),
      // #5128 W4 — omitted when the operator never touched the control, so an
      // untouched pre-#5128 action still serialises exactly as it did.
      ...(action.whenOffline ? { whenOffline: action.whenOffline } : {})
    };
  }

  if (action.type === 'send_notification') {
    return {
      ...carried,
      type: action.type,
      notificationChannelId: action.notificationChannelId
    };
  }

  if (action.type === 'create_alert') {
    return {
      ...carried,
      type: action.type,
      alertSeverity: action.alertSeverity,
      alertMessage: action.alertMessage
    };
  }

  if (action.type === 'deploy_software') {
    return {
      ...carried,
      type: action.type,
      catalogId: action.catalogId
    };
  }

  return {
    ...carried,
    type: action.type,
    command: action.command,
    ...(action.whenOffline ? { whenOffline: action.whenOffline } : {})
  };
}

/** The channel ids of stored failure targets, in order. The form shows the first. */
export function failureChannelIds(targets: Record<string, unknown> | undefined): string[] {
  return Array.isArray(targets?.channelIds)
    ? targets.channelIds.filter((id): id is string => typeof id === 'string')
    : [];
}

/**
 * Who is told when a run fails: the channel chosen in the form, the stored
 * channels after the first that the form still lists, and everything else that
 * was stored with them.
 */
export function buildFailureTargets(
  stored: Record<string, unknown> | undefined,
  firstChannelId: string | undefined,
  otherChannelIds: readonly string[],
): Record<string, unknown> | undefined {
  const others = otherChannelIds.filter((id) => id !== firstChannelId);
  const channelIds = firstChannelId ? [firstChannelId, ...others] : others;
  const { channelIds: _replaced, ...rest } = stored ?? {};
  const targets = { ...(channelIds.length > 0 ? { channelIds } : {}), ...rest };
  return Object.keys(targets).length > 0 ? targets : undefined;
}
