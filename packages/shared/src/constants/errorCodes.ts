// Single source of truth for the machine-readable `code` field that rides
// alongside API error responses (see apps/api/src/lib/jsonError.ts) and the
// client-side translation seam in apps/web/src/lib/runAction.ts.
//
// Values are the on-the-wire strings (SCREAMING_SNAKE): the API emits them in
// `{ error, code }` and the web resolves `errors:<CODE>` from them. Keeping the
// key and value identical means there is exactly one string to grep for across
// api + web + locale JSON, and no indirection to get wrong.
//
// This is ADDITIVE infrastructure only (Phase-3 Task 3): adopting these codes
// on individual routes is Task 4's job, done in waves. Nothing here changes an
// existing `error` prose string.
//
// Adding a code: add the line here, then add the matching key to BOTH
// apps/web/src/locales/en/errors.json and .../pt-BR/errors.json (the locale
// parity test enforces that the two files stay in sync).

export const ERROR_CODES = {
  NOT_FOUND: 'NOT_FOUND',
  ACCESS_DENIED: 'ACCESS_DENIED',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  RATE_LIMITED: 'RATE_LIMITED',
  CONFLICT: 'CONFLICT',
  LIMIT_REACHED: 'LIMIT_REACHED',
  MFA_REQUIRED: 'MFA_REQUIRED',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  EXPIRED: 'EXPIRED',
  AGENT_EXECUTION_FAILED: 'AGENT_EXECUTION_FAILED',
  DEVICE_UNREACHABLE: 'DEVICE_UNREACHABLE',
  DEVICE_OFFLINE: 'DEVICE_OFFLINE',
  AGENT_TIMEOUT: 'AGENT_TIMEOUT',
  PATH_NOT_FOUND: 'PATH_NOT_FOUND',
  PATH_CONFLICT: 'PATH_CONFLICT',
  AGENT_COMMAND_REJECTED: 'AGENT_COMMAND_REJECTED',
  SCHEME_NOT_ALLOWED: 'SCHEME_NOT_ALLOWED',
  INVALID_CUSTOM_FIELD_VALUE: 'INVALID_CUSTOM_FIELD_VALUE',
  RACE_LOST: 'RACE_LOST',
  RE_ENROLLMENT_REQUIRED: 'RE_ENROLLMENT_REQUIRED',
  SOFTWARE_INVENTORY_LOCK_TIMEOUT: 'SOFTWARE_INVENTORY_LOCK_TIMEOUT',
  // The program is installed for one user of the device only (#15396). 409.
  SOFTWARE_PER_USER_INSTALL: 'SOFTWARE_PER_USER_INSTALL',
  // The program is a Microsoft Store app, which Breeze only observes (#15369). 409.
  SOFTWARE_STORE_APP: 'SOFTWARE_STORE_APP',
  // Software removal from the inventory (#8959).
  // The Breeze agent or Breeze Assist cannot be removed from a device. 400.
  SOFTWARE_REMOVAL_PROTECTED_TITLE: 'SOFTWARE_REMOVAL_PROTECTED_TITLE',
  // A named device is outside the sites the caller can manage. 403.
  SOFTWARE_REMOVAL_OUTSIDE_SITES: 'SOFTWARE_REMOVAL_OUTSIDE_SITES',
  // The requested site (`siteId`) is outside the sites the caller can manage. 403.
  SOFTWARE_REMOVAL_SITE_DENIED: 'SOFTWARE_REMOVAL_SITE_DENIED',
  // The requested site does not exist, or is not in an organization the request reaches. 404.
  SOFTWARE_REMOVAL_SITE_NOT_FOUND: 'SOFTWARE_REMOVAL_SITE_NOT_FOUND',
  // None of the confirmed devices still has the title. 409.
  SOFTWARE_REMOVAL_NOTHING_TO_REMOVE: 'SOFTWARE_REMOVAL_NOTHING_TO_REMOVE',
  // The removal run does not exist, or is not visible to the caller. 404.
  SOFTWARE_REMOVAL_RUN_NOT_FOUND: 'SOFTWARE_REMOVAL_RUN_NOT_FOUND',
  // Keep removing cannot be turned on for a name with `*` from the inventory. 400.
  KEEP_REMOVING_WILDCARD: 'KEEP_REMOVING_WILDCARD',
  // The title is on the organization's Default Allowlist; clear it first. 409.
  KEEP_REMOVING_APPROVED: 'KEEP_REMOVING_APPROVED',
  // The Default Blocklist has automatic uninstall on and enforcement off, so
  // turning keep removing on would remove every title on it. 409.
  KEEP_REMOVING_WOULD_ARM_LIST: 'KEEP_REMOVING_WOULD_ARM_LIST',
  // Turning on automatic removal of a title needs the devices.execute permission. 403.
  ARM_REMOVE_EXECUTE_DENIED: 'ARM_REMOVE_EXECUTE_DENIED',
  TICKET_TRIAGE_DISABLED: 'TICKET_TRIAGE_DISABLED',
  TICKET_TRIAGE_UNAVAILABLE: 'TICKET_TRIAGE_UNAVAILABLE',
  TICKET_TRIAGE_PRIORITY_MISMATCH: 'TICKET_TRIAGE_PRIORITY_MISMATCH',
  TICKET_TRIAGE_CATEGORY_MISMATCH: 'TICKET_TRIAGE_CATEGORY_MISMATCH',
  // The limits on the start, end and length of a time entry
  // (constants/timeEntryLimits.ts); the answer is 400 and nothing was saved.
  TIME_ENTRY_TOO_LONG: 'TIME_ENTRY_TOO_LONG',
  TIME_ENTRY_START_IN_FUTURE: 'TIME_ENTRY_START_IN_FUTURE',
  TIME_ENTRY_START_TOO_EARLY: 'TIME_ENTRY_START_TOO_EARLY',
  // The entry is longer than 24 hours already; a change may only make it shorter.
  TIME_ENTRY_ONLY_SHORTER: 'TIME_ENTRY_ONLY_SHORTER',
  MAILBOX_RECONSENT_REQUIRED: 'MAILBOX_RECONSENT_REQUIRED',
  ASSIGNEE_NOT_FOUND: 'ASSIGNEE_NOT_FOUND',
  ASSIGNEE_PARTNER_MISMATCH: 'ASSIGNEE_PARTNER_MISMATCH',
  ACCESS_REVIEW_SELF_DECISION: 'ACCESS_REVIEW_SELF_DECISION',
  NO_UPDATES_PROVIDED: 'NO_UPDATES_PROVIDED',
  // #10521: partner-owned device groups are not a target outside config policies, and are read-only here.
  PARTNER_GROUP_TARGET_UNSUPPORTED: 'PARTNER_GROUP_TARGET_UNSUPPORTED',
  PARTNER_GROUP_READ_ONLY: 'PARTNER_GROUP_READ_ONLY',
  PARTNER_GROUP_FILTER_UNSUPPORTED: 'PARTNER_GROUP_FILTER_UNSUPPORTED',
  // A device group save re-evaluates the groups whose rules reference the saved
  // group; it is refused when one of them cannot be evaluated, or when more
  // reference it than one save re-evaluates.
  GROUP_REFERENCE_EVALUATION_FAILED: 'GROUP_REFERENCE_EVALUATION_FAILED',
  GROUP_REFERENCE_LIMIT: 'GROUP_REFERENCE_LIMIT',
  // A device group save ran into a concurrent membership change; nothing was
  // saved, and the same save may be sent again.
  GROUP_SAVE_RETRY: 'GROUP_SAVE_RETRY',
  // A device group save sent with an expected `updatedAt` (PATCH /groups/:id)
  // found the group changed since that time; nothing was saved. Reload the
  // group and make the change again.
  GROUP_CHANGED: 'GROUP_CHANGED',
  // Refresh of a device group's members (POST /groups/:id/evaluate) is limited
  // to one request per group per minute; the answer carries retryAfterSeconds.
  GROUP_REFRESH_RATE_LIMITED: 'GROUP_REFRESH_RATE_LIMITED',
  // A write through the deprecated /filters routes to a saved filter the
  // conversion job has made a device group (same id); the answer is 410 and
  // carries groupId. Edit or delete it under /groups.
  SAVED_FILTER_CONVERTED: 'SAVED_FILTER_CONVERTED',
  // Deployment drafts store `targetConfig.deviceIds` verbatim; ids the
  // organization does not own are rejected at create/update time instead of
  // being silently dropped when the deployment is initialized.
  FOREIGN_TARGET_DEVICE_IDS: 'FOREIGN_TARGET_DEVICE_IDS',
  // A standalone run, an automation or a deployment saved with a device group
  // the execution-target judge refuses for a broken definition (unavailable,
  // cycle, limit, unexplained_members, unreadable_rules); the answer is 400 and
  // carries the groups and reasons. A group refused only for device-reported
  // fields is saved, with a warning.
  GROUP_TARGET_BROKEN: 'GROUP_TARGET_BROKEN',
  // A preferences write would leave the user's stored preferences over 64 KB;
  // nothing was saved.
  PREFERENCES_TOO_LARGE: 'PREFERENCES_TOO_LARGE',
  // The user's dashboard already shows MAX_DASHBOARD_GROUPS device groups;
  // nothing was saved.
  DASHBOARD_GROUPS_LIMIT: 'DASHBOARD_GROUPS_LIMIT',
  // The device list query (POST /devices/query) failed validation; the answer
  // names the offending path.
  INVALID_LIST_QUERY: 'INVALID_LIST_QUERY',
  // The device list query ran past its deadline; narrow the filter or retry.
  LIST_QUERY_TIMEOUT: 'LIST_QUERY_TIMEOUT',
  // A device group named by a list scope or filter does not exist or is not
  // readable by the caller.
  DEVICE_GROUP_NOT_FOUND: 'DEVICE_GROUP_NOT_FOUND',
  // An update ring named by a list query's `patch` projection does not exist
  // or is not readable by the caller.
  PATCH_RING_NOT_FOUND: 'PATCH_RING_NOT_FOUND',
  // An export matched more rows than the export cap allows.
  EXPORT_TOO_LARGE: 'EXPORT_TOO_LARGE',
  // A filter in a request holds more conditions, or nests deeper, than
  // `MAX_FILTER_CONDITIONS` / `MAX_FILTER_DEPTH` (validators/filterBounds.ts);
  // the answer is 400.
  FILTER_TOO_LARGE: 'FILTER_TOO_LARGE',
  // An incident has as many notes as it can take; the answer is 400.
  INCIDENT_NOTE_LIMIT: 'INCIDENT_NOTE_LIMIT',
  // A device group membership request names more devices than
  // `BULK_GROUP_MEMBERSHIP_CAP`; the answer is 400 and nothing was changed.
  TOO_MANY_DEVICES: 'TOO_MANY_DEVICES',
  // Reviewed device groups (#13824). An admission request or a review-change
  // confirmation named a group revision that is no longer current; nothing was
  // written, and the answer carries currentRevision.
  GROUP_REVISION_CHANGED: 'GROUP_REVISION_CHANGED',
  // An admission request named a group whose members a person does not review.
  GROUP_NOT_REVIEWED: 'GROUP_NOT_REVIEWED',
  // A group save would move a group into or out of review; the answer lists
  // each change, and the same save with confirmReviewChange proceeds.
  GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED: 'GROUP_REVIEW_CHANGE_CONFIRMATION_REQUIRED',
  // Taking a group out of review is confirmed by a person in an interactive session only.
  REVIEW_EXIT_REQUIRES_PERSON: 'REVIEW_EXIT_REQUIRES_PERSON',
  // A group save would move a group the caller cannot read and write (another
  // site's group that references the saved one) into or out of review; nothing
  // was saved, and the answer names no group.
  GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS: 'GROUP_REVIEW_CHANGE_OUTSIDE_ACCESS',
  // A config-policy automation item names more triggers than it may hold
  // (validators/automationTriggers.ts: in all, one per item until the worker
  // runs every trigger, or of one kind); the answer is 400 and nothing was
  // saved.
  TRIGGER_LIMIT: 'TRIGGER_LIMIT',
  // A trigger in an automation item's `triggers` list, or its
  // `quietPeriodMinutes`, is not valid; the answer is 400 and names it.
  TRIGGER_INVALID: 'TRIGGER_INVALID',
  // An automation item sent both `triggers` and the legacy trigger fields
  // (triggerType, cronExpression, timezone, eventType), disagreeing, and the
  // save cannot tell which one the caller meant (both changed, neither
  // changed, or a new item); the answer is 400. Send one of them.
  TRIGGER_CONFLICT: 'TRIGGER_CONFLICT',
  // BitLocker suspension before a restart (#12321). A Reboot or Safe Mode
  // with a delay above 0 cannot be suspended when the device's patch policy
  // has the switch on; the answer is 400.
  BITLOCKER_SUSPEND_DELAY: 'BITLOCKER_SUSPEND_DELAY',
  // A command carried the agent's own suspend key; only Breeze's restart
  // rules may set it. The answer is 400.
  BITLOCKER_SUSPEND_NOT_ALLOWED: 'BITLOCKER_SUSPEND_NOT_ALLOWED',
  // The per-restart BitLocker choice (#13203) was sent with a command that
  // is not an operator restart (Reboot, Safe Mode, Force reboot); 400.
  BITLOCKER_CHOICE_NOT_APPLICABLE: 'BITLOCKER_CHOICE_NOT_APPLICABLE',
  // A BitLocker-like key was misspelt or placed inside `payload`; send
  // the choice at the top level of the body. 400.
  BITLOCKER_CHOICE_MISPLACED: 'BITLOCKER_CHOICE_MISPLACED',
  // The route (the mobile quick action) does not take a BitLocker choice;
  // restart through POST /devices/:id/commands instead. 400.
  BITLOCKER_CHOICE_NOT_ACCEPTED: 'BITLOCKER_CHOICE_NOT_ACCEPTED',
  // Fleet software deployments (#13183, POST /software/deployment-requests):
  // one partner-owned package to partner-wide device groups, one deployment
  // per organization, joined by a request id.
  // A target resolved to no device (every group refused, or no members); 400.
  NO_TARGETS: 'NO_TARGETS',
  // Only a partner user with access to every organization may send one; 403.
  FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED: 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED',
  // A user restricted to selected sites may not send one; 403.
  FLEET_DEPLOYMENT_SITE_RESTRICTED: 'FLEET_DEPLOYMENT_SITE_RESTRICTED',
  // The groups resolve to more distinct devices than one request may reach;
  // the answer is 400 and names the count. Nothing is truncated.
  FLEET_DEPLOYMENT_TOO_MANY_DEVICES: 'FLEET_DEPLOYMENT_TOO_MANY_DEVICES',
  // The package belongs to one organization; only partner-owned packages; 400.
  FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED: 'FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED',
  // A maintenance-window schedule; immediate or scheduled only; 400.
  FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED: 'FLEET_DEPLOYMENT_SCHEDULE_UNSUPPORTED',
  // The request id was already used with another package, type or sender; 409.
  DEPLOYMENT_REQUEST_ID_REUSED: 'DEPLOYMENT_REQUEST_ID_REUSED',
  // Another call with this request id is still running; send it again later; 409.
  DEPLOYMENT_REQUEST_IN_PROGRESS: 'DEPLOYMENT_REQUEST_IN_PROGRESS',
  // No organization got a deployment; the 200 body (success false) carries
  // each organization's outcome, and the same request id may be sent again.
  FLEET_DEPLOYMENT_NOT_CREATED: 'FLEET_DEPLOYMENT_NOT_CREATED',
  // A software policy rule carries a key that only another mode reads (permittedOnly
  // outside an allowlist); the answer is 400 and nothing was saved.
  SOFTWARE_RULE_KEY_MODE_MISMATCH: 'SOFTWARE_RULE_KEY_MODE_MISMATCH',
  // A software policy write would put an entry into `approved` or `denied`, which
  // this version reads and keeps but does not fill; nothing was saved. 409.
  SOFTWARE_ANSWER_NOT_STORABLE: 'SOFTWARE_ANSWER_NOT_STORABLE',
  // The policy would deny and require one title; the message names both rules. 409.
  SOFTWARE_TITLE_REQUIRED: 'SOFTWARE_TITLE_REQUIRED',
  // A software policy changes its mode, and a stored rule list is missing from
  // the request; 400 and nothing was saved.
  SOFTWARE_LIST_REQUIRED_FOR_MODE: 'SOFTWARE_LIST_REQUIRED_FOR_MODE',
  // The software policy changed after the write's checks read it (its
  // approval generation moved), so nothing was saved; reload and retry. 409.
  SOFTWARE_POLICY_CHANGED: 'SOFTWARE_POLICY_CHANGED',
  // A partner-side invite into an organization (#12683,
  // POST /orgs/:orgId/users/invite) named someone already on the partner
  // team; move them instead. 409.
  PARTNER_MEMBER_USE_MOVE: 'PARTNER_MEMBER_USE_MOVE',
  // The same invite named someone already in another organization of the
  // partner, suspended ones included. 409.
  MEMBER_OF_ANOTHER_ORG: 'MEMBER_OF_ANOTHER_ORG',
  // POST /users/:id/move-to-org refusals (#12683 spec D6). The caller named
  // themselves. 403.
  USER_MOVE_SELF: 'USER_MOVE_SELF',
  // The target is a platform administrator. 403.
  USER_MOVE_PLATFORM_ADMIN: 'USER_MOVE_PLATFORM_ADMIN',
  // The target also belongs to another partner, or to another partner's
  // organization. Names no other tenant. 409.
  USER_MOVE_OTHER_PARTNER: 'USER_MOVE_OTHER_PARTNER',
  // The target's account is homed under another partner. 409.
  USER_MOVE_PARTNER_MISMATCH: 'USER_MOVE_PARTNER_MISMATCH',
  // The target already holds an organization membership; the response lists
  // the partner's org ids. 409.
  USER_MOVE_HAS_ORG_MEMBERSHIP: 'USER_MOVE_HAS_ORG_MEMBERSHIP',
  // The target owns active partner service principals; the response lists
  // them. 409.
  USER_MOVE_OWNS_SERVICE_PRINCIPALS: 'USER_MOVE_OWNS_SERVICE_PRINCIPALS',
  // The target's account is not active. 409.
  USER_MOVE_NOT_ACTIVE: 'USER_MOVE_NOT_ACTIVE',
  // The target has no password and the org has no active SSO provider. 409.
  USER_MOVE_NO_SIGN_IN: 'USER_MOVE_NO_SIGN_IN',
  // The target's partner role is above the caller's. 403.
  USER_MOVE_OUTRANKED: 'USER_MOVE_OUTRANKED',
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;
