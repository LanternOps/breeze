/**
 * Auto mode — the reviewed effect of each (tool, action) and the classes that
 * always ask (spec: AI Auto mode §3.3, §3.4).
 *
 * An entry says what a call really does, read from the handler and not from
 * the tool's description (file:line in each comment, under
 * apps/api/src/services unless a path says otherwise). `decide.ts` is the only
 * reader that turns an entry into an answer. An action with no entry asks; an
 * entry with `eligible: false` asks too, and is here so that the silent trial
 * can measure the action.
 *
 * To make an action eligible: check every line of its entry again in the
 * handler, give it one target the server can resolve and a real undo, make
 * sure no always-asks class names it, and update the pin in
 * effects.contract.test.ts. That is a product decision, not a tidy-up.
 *
 * A leaf on purpose (it imports one other leaf): the approval gate will import it.
 */
import { resolveActionForTool } from '../aiToolActionKey';
import type { ActionReviewInput, ActionRisk } from './types';

type ToolInput = Readonly<Record<string, unknown>>;

export type EffectTarget = {
  /** What one call acts on. */
  what: 'device' | 'device_note' | 'devices' | 'customer' | 'customers' | 'partner' | 'shared_record' | 'tickets' | 'memory';
  /** True when a call can only ever name one target, so the server can resolve it to exactly one. */
  single: boolean;
  /** Where the arguments name the target. Empty: the arguments do not name one. */
  paths: readonly string[];
};

export type EffectUndo =
  /** Something puts it back, and it exists today. */
  | { kind: 'available'; how: string }
  /** There is nothing to put back. */
  | { kind: 'not_needed'; how: string }
  /** It cannot be put back today; `how` says what is missing. */
  | { kind: 'missing'; how: string };

export type EffectEntry = {
  tool: string;
  /** The actions this entry covers; null for a tool without actions. */
  actions: readonly string[] | null;
  /** One line, written by us, shown to the reviewer. */
  effect: string;
  riskFloor: ActionRisk;
  target: EffectTarget;
  undo: EffectUndo;
  /** Arguments that are identifiers or fixed choices, as dotted paths. A path covers everything below it. */
  facts: readonly string[];
  /** Arguments that are free text the agent wrote. */
  agentText: readonly string[];
  /** True when that free text decides what happens, so nobody can judge the call from its facts. */
  effectDependsOnAgentText: boolean;
  /** True only for an action the spec admits to the reviewer (§3.4). */
  eligible: boolean;
};

const DEVICE = { what: 'device', single: true, paths: ['deviceId'] } as const satisfies EffectTarget;
const NOTHING_CHANGES = { kind: 'not_needed', how: 'It only reads.' } as const satisfies EffectUndo;
const noUndo = (how: string): EffectUndo => ({ kind: 'missing', how });

// ---------------------------------------------------------------------------
// The two eligible actions (spec §3.4, wave 2)
// ---------------------------------------------------------------------------

/**
 * launch_specialist kind=device_troubleshooting.
 *  - One device: the launcher takes one `deviceId`, checks it is in the org
 *    (wisp/specialistLaunchers.ts:759-761), and the run refuses a call naming
 *    any other device (aiAgents/runLoop.ts:1476).
 *  - No change by itself: admission forces the run to shadow
 *    (aiAgents/runService.ts:1685-1690), so a change becomes an approval card.
 *  - Bounds: 30 turns, 100 cents, 3 cards (aiAgents/troubleshootProfile.ts:31-36);
 *    3 runs at a time and 12 an hour per agent and org (:43-44).
 *  - NOT purely read-only: with the grant's unattended-reads switch on, the run
 *    also reads registry values and the Security log, and writes a note on the
 *    device, without a card (aiAgents/runLoop.ts:1595-1626,
 *    wisp/unattendedReads.ts:7-19). That is the partner's own switch, and the
 *    note is not a change to the device; the effect line says so.
 *  - The first launch creates the partner's troubleshoot agent
 *    (wisp/specialistLaunchers.ts:773-779).
 *  - The goal steers which reads happen and which cards appear, not what the
 *    run is allowed to do, so the effect does not depend on it.
 */
const DEVICE_TROUBLESHOOTING: EffectEntry = {
  tool: 'launch_specialist',
  actions: ['device_troubleshooting'],
  effect: 'Starts a background investigation of ONE device: it reads that device\'s state and logs and reports back. '
    + 'It changes nothing on the device; each change it wants comes back to the technician as its own approval request. '
    + 'It may leave a short note about the device in Breeze. Capped at 30 steps and 1 US dollar.',
  riskFloor: 'low',
  target: { what: 'device', single: true, paths: ['params.deviceId'] },
  undo: { kind: 'not_needed', how: 'The run changes nothing on the device; its record and its report stay.' },
  facts: ['orgId', 'params.deviceId', 'params.continueFromRunId'],
  agentText: ['params.goal', 'reason'],
  effectDependsOnAgentText: false,
  eligible: true,
};

/**
 * resolve_device_context.
 *  - The only argument is the note's id. The handler returns neither the device
 *    nor the note's text (aiToolsDevice.ts:889-896), so the target comes from
 *    the stored row alone.
 *  - It sets `resolvedAt` whatever the note's state (brainDeviceContext.ts:215-219):
 *    closing a closed note moves its date, and nothing checks that the note is
 *    the one the technician saw.
 *  - No reopen action exists, so it cannot be undone yet (spec §3.4 requires both).
 */
const CLOSE_DEVICE_NOTE: EffectEntry = {
  tool: 'resolve_device_context',
  actions: null,
  effect: 'Marks ONE saved note about one device as done, so it no longer shows among that device\'s open notes. '
    + 'The note stays in the history. Nothing on the device changes.',
  riskFloor: 'low',
  target: { what: 'device_note', single: true, paths: ['contextId'] },
  undo: noUndo('A reopen action, and a check that the note has not changed since the technician saw it.'),
  facts: ['contextId'],
  agentText: [],
  effectDependsOnAgentText: false,
  eligible: true,
};

// ---------------------------------------------------------------------------
// Measured only: everything below asks
// ---------------------------------------------------------------------------

type Measured = Omit<EffectEntry, 'eligible'>;
const measured = (e: Measured): EffectEntry => ({ ...e, eligible: false });

/** `orgId` and `reason` are on every specialist launch (aiToolSchemas.ts:507-512). */
const specialist = (kind: string, e: Pick<Measured, 'effect' | 'riskFloor' | 'target' | 'undo' | 'effectDependsOnAgentText'>
  & { facts?: readonly string[]; agentText?: readonly string[] }): EffectEntry => measured({
  ...e, tool: 'launch_specialist', actions: [kind], facts: ['orgId', ...(e.facts ?? [])], agentText: [...(e.agentText ?? []), 'reason'],
});

const SPECIALISTS: readonly EffectEntry[] = [
  // Queues one occurrence of the partner's sweep over the whole org (wisp/specialistLaunchers.ts:521-547).
  specialist('sweep', {
    effect: 'Starts the customer-wide health sweep now, over every device of one customer.',
    riskFloor: 'low', target: { what: 'customer', single: true, paths: ['orgId'] },
    undo: noUndo('A queued sweep is not called back.'), effectDependsOnAgentText: false, facts: ['params.sweepKinds'],
  }),
  // Reads up to 200 devices, a site or the org into a sandbox that runs code the agent writes
  // (wisp/specialistLaunchers.ts:122-147, 555-673). The goal decides what is read and computed.
  specialist('analysis', {
    effect: 'Starts a data analysis: copies data of the named devices, site or whole customer into a sandbox and runs code the agent writes there.',
    riskFloor: 'medium', target: { what: 'devices', single: false, paths: ['params.deviceIds'] },
    undo: noUndo('Data that was read cannot be unread.'), effectDependsOnAgentText: true,
    facts: ['params.scope', 'params.deviceIds', 'params.siteId', 'params.continueFromRunId'], agentText: ['params.goal'],
  }),
  // Admits a task that works through a released recipe by itself (wisp/specialistLaunchers.ts:680-710).
  specialist('operator_recipe', {
    effect: 'Starts an AI Operator task that works through a released recipe by itself, with the inputs the agent wrote.',
    riskFloor: 'high', target: { what: 'customer', single: true, paths: ['orgId'] },
    undo: noUndo('Steps the task has taken stay taken.'), effectDependsOnAgentText: true,
    facts: ['params.workflowKey', 'params.workflowVersion'], agentText: ['params.objective', 'params.recipeInput'],
  }),
  // Device-less patch run over the org; it submits a plan, it does not install (wisp/specialistLaunchers.ts:713-727).
  specialist('patch_plan', {
    effect: 'Starts the patch agent over one customer\'s fleet; it writes a patch plan and installs nothing itself.',
    riskFloor: 'medium', target: { what: 'customer', single: true, paths: ['orgId'] },
    undo: noUndo('A finished plan is not withdrawn.'), effectDependsOnAgentText: false,
  }),
  // One device, read-only floor; creates the partner's research agent on first use (wisp/specialistLaunchers.ts:730-749).
  specialist('remediation_research', {
    effect: 'Starts a background research run that looks for a known fix for one device. It reads only.',
    riskFloor: 'low', target: { what: 'device', single: true, paths: ['params.deviceId'] },
    undo: NOTHING_CHANGES, effectDependsOnAgentText: false, facts: ['params.deviceId', 'params.alertId'],
  }),
  // Sends the replies at the moment of launch, in the acting person's name (wisp/specialistLaunchers.ts:833-865).
  specialist('bulk_ticket_reply', {
    effect: 'Sends the same public reply to the requesters of every named ticket at once, in the technician\'s name.',
    riskFloor: 'high', target: { what: 'tickets', single: false, paths: ['params.ticketIds'] },
    undo: noUndo('A sent reply cannot be recalled.'), effectDependsOnAgentText: true,
    facts: ['params.concernId', 'params.ticketIds', 'params.holdTickets'], agentText: ['params.message', 'params.internalNote'],
  }),
  // `orgs_with_open_alerts` fans out over several customers (wisp/specialists/assessmentLaunch.ts:31-33).
  specialist('assessment', {
    effect: 'Starts a background assessment of one customer, or of every customer with open alerts.',
    riskFloor: 'low', target: { what: 'customers', single: false, paths: ['orgId'] },
    undo: noUndo('A queued assessment is not called back.'), effectDependsOnAgentText: false, facts: ['params.scope'],
  }),
];

const NOTES_AND_MEMORY: readonly EffectEntry[] = [
  // An org-wide note that later conversations read (aiToolsDevice.ts:812-864). Inside the card-free bounds it
  // already runs without asking, so a card here is a note outside them.
  measured({
    tool: 'set_device_context', actions: null,
    effect: 'Saves a note about one device that everyone at the MSP sees and that later AI conversations read.',
    riskFloor: 'low', target: DEVICE,
    undo: { kind: 'available', how: 'resolve_device_context hides the note.' },
    facts: ['deviceId', 'contextType', 'expiresInDays'], agentText: ['summary', 'details'], effectDependsOnAgentText: true,
  }),
  // Saved unconfirmed, and it supersedes the previous unconfirmed block with the same key
  // (wisp/memoryTools.ts:131-161, wisp/memoryBroker.ts:333). Only a person can retract it.
  measured({
    tool: 'remember', actions: null,
    effect: 'Saves a memory for the technician, a customer or the whole MSP that steers later AI conversations.',
    riskFloor: 'medium', target: { what: 'memory', single: true, paths: ['orgId'] },
    undo: noUndo('A person can retract it on the memory page; the block it replaced does not come back.'),
    facts: ['ownerKind', 'orgId', 'blockType', 'confidence'], agentText: ['subjectKey', 'content'], effectDependsOnAgentText: true,
  }),
  // Shared: writes the outcome to customer memory and tells the nudged threads (wisp/concerns.ts:315-347, 349-385).
  measured({
    tool: 'resolve_concern', actions: null,
    effect: 'Closes one shared concern for everyone, saves the outcome to that customer\'s memory and tells the people who were alerted to it.',
    riskFloor: 'medium', target: { what: 'shared_record', single: true, paths: ['concernId'] },
    undo: noUndo('A reopen action; messages already sent stay sent.'),
    facts: ['concernId'], agentText: ['outcome'], effectDependsOnAgentText: true,
  }),
];

const policyLink = (actions: readonly string[], effect: string, riskFloor: ActionRisk, undo: EffectUndo): EffectEntry => measured({
  tool: 'manage_policy_feature_link', actions, effect, riskFloor, undo,
  target: { what: 'shared_record', single: true, paths: ['configPolicyId'] },
  facts: ['configPolicyId', 'featureLinkId', 'featureType', 'featurePolicyId'], agentText: ['inlineSettings'],
  effectDependsOnAgentText: riskFloor !== 'low',
});

/** One policy, but every device it reaches; a partner-wide policy reaches every customer (aiToolsConfigPolicy.ts:1618-1624). */
const POLICY_LINKS: readonly EffectEntry[] = [
  policyLink(['list', 'describe'], 'Lists the features linked to a configuration policy, or describes one feature\'s settings.', 'low', NOTHING_CHANGES),
  policyLink(['add'], 'Adds a feature and its settings to a configuration policy; every device the policy reaches gets them.', 'high',
    { kind: 'available', how: 'Remove the link; what devices already did with it stays done.' }),
  policyLink(['update'], 'Changes a feature\'s settings on a configuration policy for every device the policy reaches.', 'high',
    noUndo('The previous settings are not kept by the tool.')),
  policyLink(['remove'], 'Removes a feature from a configuration policy; every device the policy reaches loses it or falls back to a parent policy.', 'high',
    noUndo('The removed settings are not kept by the tool.')),
];

const SCRIPTS: readonly EffectEntry[] = [
  // Any script, as SYSTEM or the user, on up to 10 devices or a group (aiToolsScripts.ts:330-853, aiToolSchemas.ts:1585-1613).
  measured({
    tool: 'run_script', actions: null,
    effect: 'Runs a script on the named devices, as SYSTEM or as the signed-in user.',
    riskFloor: 'high', target: { what: 'devices', single: false, paths: ['deviceIds', 'groupId'] },
    undo: noUndo('What a script did depends on the script.'),
    facts: ['scriptId', 'proposalId', 'deviceIds', 'groupId', 'expectedContentSha256', 'runAs', 'targetSessionId'],
    agentText: ['parameters'], effectDependsOnAgentText: true,
  }),
];

const command = (actions: readonly string[], effect: string, riskFloor: ActionRisk, undo: EffectUndo): EffectEntry => measured({
  tool: 'execute_command', actions, effect, riskFloor, undo, target: DEVICE,
  // The payload is passed through to the agent (aiToolsScripts.ts:898-964) and accepts unknown keys
  // (aiToolSchemas.ts:247-272), so only the named keys are facts.
  facts: ['deviceId', 'payload.name', 'payload.serviceName', 'payload.pid', 'payload.processName', 'payload.path', 'payload.logName',
    'payload.level', 'payload.source', 'payload.eventId', 'payload.page', 'payload.limit'],
  agentText: ['payload'], effectDependsOnAgentText: false,
});

const COMMANDS: readonly EffectEntry[] = [
  command(['list_processes', 'file_list', 'event_logs_list'], 'Lists running processes, a folder or the event logs of one device. It reads only.', 'low', NOTHING_CHANGES),
  // Command lines and raw log messages can hold passwords (aiGuardrails.ts:229-243).
  command(['list_services', 'file_read', 'event_logs_query'],
    'Reads services with their command lines, a file\'s contents or event log messages from one device; these can hold passwords or personal data.', 'medium', NOTHING_CHANGES),
  command(['kill_process'], 'Ends a running process on one device; unsaved work in it is lost.', 'medium', noUndo('An ended process does not come back by itself.')),
  command(['start_service'], 'Starts a service on one device.', 'medium', { kind: 'available', how: 'Stop the service.' }),
  command(['stop_service'], 'Stops a service on one device; what depends on it stops working.', 'medium', { kind: 'available', how: 'Start the service.' }),
  command(['restart_service'], 'Restarts a service on one device; its users are interrupted for a moment.', 'medium', noUndo('A restart is not taken back.')),
];

const service = (action: string, effect: string, riskFloor: ActionRisk, undo: EffectUndo): EffectEntry => measured({
  // Any service name is accepted and nothing checks the result (aiToolsScripts.ts:1127-1175): a
  // restart becomes eligible only with an allowlist and a check afterwards (spec §3.4, wave 3).
  tool: 'manage_services', actions: [action], effect, riskFloor, undo, target: DEVICE,
  facts: ['deviceId', 'serviceName'], agentText: [], effectDependsOnAgentText: false,
});

const SERVICES: readonly EffectEntry[] = [
  service('list', 'Lists the services of one device. It reads only.', 'low', NOTHING_CHANGES),
  service('start', 'Starts a service on one device.', 'medium', { kind: 'available', how: 'Stop the service.' }),
  service('stop', 'Stops a service on one device; what depends on it stops working.', 'medium', { kind: 'available', how: 'Start the service.' }),
  service('restart', 'Restarts a service on one device; its users are interrupted for a moment.', 'medium', noUndo('A restart is not taken back.')),
];

const registry = (actions: readonly string[], effect: string, riskFloor: ActionRisk, undo: EffectUndo): EffectEntry => measured({
  tool: 'registry_operations', actions, effect, riskFloor, undo, target: DEVICE,
  facts: ['deviceId', 'keyPath', 'valueName', 'valueType'], agentText: ['valueData'], effectDependsOnAgentText: actions.includes('set_value'),
});

/** SAM and SECURITY are refused; every other key is reachable (aiToolsScripts.ts:1997-2041). */
const REGISTRY: readonly EffectEntry[] = [
  registry(['read_key', 'get_value'], 'Reads registry values from one device; some values are passwords or keys.', 'medium', NOTHING_CHANGES),
  // The handler sends the new value and keeps no copy of the old one (aiToolsScripts.ts:2028-2040).
  registry(['set_value'], 'Writes a registry value on one device, replacing what was there.', 'high', noUndo('The old value is not kept.')),
  registry(['create_key'], 'Creates an empty registry key on one device.', 'medium', { kind: 'available', how: 'Delete the key.' }),
  registry(['delete_key'], 'Deletes a registry key on one device.', 'high', noUndo('The deleted values are not kept.')),
];

const file = (action: string, effect: string, riskFloor: ActionRisk, undo: EffectUndo, effectDependsOnAgentText = false): EffectEntry => measured({
  tool: 'file_operations', actions: [action], effect, riskFloor, undo, target: DEVICE,
  facts: ['deviceId', 'path', 'newPath', 'permanent'], agentText: ['content'], effectDependsOnAgentText,
});

/** Every action runs as root or LocalSystem (aiToolsFilesystem.ts:362-444). */
const FILES: readonly EffectEntry[] = [
  file('list', 'Lists a folder of one device. It reads only.', 'low', NOTHING_CHANGES),
  file('read', 'Reads the contents of a file on one device as root; it can hold passwords or personal data.', 'medium', NOTHING_CHANGES),
  // No copy of an existing file is made (agent/internal/remote/tools/fileops.go:944-1016).
  file('write', 'Writes a file on one device as root, replacing any file already there.', 'high', noUndo('The replaced contents are not kept.'), true),
  // To the agent trash, or for good with `permanent` (aiToolsFilesystem.ts:398-441).
  file('delete', 'Deletes a file or folder on one device: to the agent\'s trash, or for good when `permanent` is set.', 'high',
    noUndo('Nothing restores from the agent trash in this tool, and a permanent delete has no way back.')),
  file('mkdir', 'Creates a folder on one device.', 'medium', { kind: 'available', how: 'Delete the empty folder.' }),
  // Replaces an existing destination (agent/internal/remote/tools/fileops.go:1934-2020). As written today the call
  // cannot succeed: the handler sends `path`, the agent requires `oldPath` (aiToolsFilesystem.ts:432-436).
  file('rename', 'Moves or renames a file or folder on one device, replacing anything already at the new path.', 'high',
    noUndo('A replaced destination is not kept.')),
];

const patches = (actions: readonly string[], effect: string, riskFloor: ActionRisk, target: EffectTarget, undo: EffectUndo): EffectEntry => measured({
  tool: 'manage_patches', actions, effect, riskFloor, target, undo,
  facts: ['patchId', 'patchIds', 'deviceIds', 'deviceId', 'ringId', 'allRings', 'source', 'severity', 'status', 'resultStatus', 'since', 'until',
    'deferUntil', 'configPolicyId', 'scheduleFrequency', 'scheduleTime', 'rebootPolicy', 'sources', 'limit', 'offset', 'cursor', 'orgId'],
  agentText: ['patchName', 'notes'], effectDependsOnAgentText: false,
});
const PARTNER: EffectTarget = { what: 'partner', single: false, paths: [] };
const PATCH_DEVICES: EffectTarget = { what: 'devices', single: false, paths: ['deviceIds'] };

const PATCHES: readonly EffectEntry[] = [
  patches(['list', 'compliance', 'device_history'], 'Lists patches, compliance or patch history. It reads only.', 'low', PATCH_DEVICES, NOTHING_CHANGES),
  // Queues a real scan on up to 50 devices; an offline one runs it later (aiToolsFleet.ts:1580-1652).
  patches(['scan'], 'Queues a patch scan on every named device. It installs nothing.', 'low', PATCH_DEVICES, noUndo('A queued scan is not called back.')),
  // Partner-wide unless a ring is named, whatever the conversation is about (aiToolsFleet.ts:1344-1367, 1654-1770).
  patches(['approve', 'bulk_approve'], 'Approves patches for the whole MSP or one update ring; every customer\'s devices may then install them.', 'high', PARTNER,
    { kind: 'available', how: 'Decline the patch; devices that installed it keep it.' }),
  patches(['decline', 'defer'], 'Declines or postpones a patch for the whole MSP or one update ring; every customer\'s devices stop getting it.', 'high', PARTNER,
    { kind: 'available', how: 'Approve the patch again.' }),
  // The job starts now; there is no reboot argument on this path (aiToolsFleet.ts:1773-1819).
  patches(['install'], 'Installs the named patches on every named device now; a device may restart.', 'high', PATCH_DEVICES, noUndo('Not every patch can be removed.')),
  patches(['rollback'], 'Removes a patch from every named device; a device may restart.', 'high', PATCH_DEVICES, noUndo('The patch must be installed again.')),
  // The handler refuses it (aiToolsFleet.ts:1370-1374).
  patches(['setup_auto_approval'], 'Would set up automatic patch approval; this tool refuses it.', 'high', PARTNER, noUndo('Not applicable.')),
];

const monitors = (actions: readonly string[], effect: string, riskFloor: ActionRisk, undo: EffectUndo, effectDependsOnAgentText = false): EffectEntry => measured({
  tool: 'manage_monitor_definitions', actions, effect, riskFloor, undo,
  target: { what: 'shared_record', single: true, paths: ['monitorId'] },
  facts: ['kind', 'monitorId', 'configPolicyId', 'attachmentId', 'enabled'], agentText: ['definition', 'overrides'], effectDependsOnAgentText,
});

/** A monitor's responses become an automation that runs as SYSTEM on every device its policies reach (aiToolsMonitors.ts:529-537). */
const MONITORS: readonly EffectEntry[] = [
  monitors(['describe'], 'Describes the settings of one kind of monitor. It reads only.', 'low', NOTHING_CHANGES),
  monitors(['create', 'update'], 'Creates or changes a monitor: what raises an alert, and what then runs as SYSTEM on every device it reaches.', 'high',
    noUndo('The previous definition is not kept by the tool.'), true),
  monitors(['enable', 'attach'], 'Switches a monitor on, or adds it to a policy, for every device the policy reaches.', 'high',
    { kind: 'available', how: 'Disable or detach the monitor.' }, true),
  monitors(['disable', 'detach'], 'Switches a monitor off, or takes it off a policy; its alerts stop on every device it reached.', 'high',
    { kind: 'available', how: 'Enable or attach the monitor again.' }),
  monitors(['delete'], 'Deletes a monitor; its alerts stop on every device it reached.', 'high', noUndo('The deleted definition is not kept.')),
];

export const EFFECT_ENTRIES: readonly EffectEntry[] = Object.freeze([
  DEVICE_TROUBLESHOOTING, CLOSE_DEVICE_NOTE,
  ...SPECIALISTS, ...NOTES_AND_MEMORY, ...POLICY_LINKS, ...SCRIPTS, ...COMMANDS, ...SERVICES, ...REGISTRY, ...FILES, ...PATCHES, ...MONITORS,
]);

/** The entry of a call, or null when nobody has reviewed that tool and action. */
export function effectEntryFor(tool: string, action: string | null): EffectEntry | null {
  return EFFECT_ENTRIES.find((e) => e.tool === tool
    && (e.actions === null ? action === null : action !== null && e.actions.includes(action))) ?? null;
}

// ---------------------------------------------------------------------------
// Always asks (spec §3.3)
// ---------------------------------------------------------------------------

/** A call a class names. `when` narrows it to calls with one of these values in one argument. */
type ClassCall = { tool: string; actions: readonly string[] | null; when?: { arg: string; is: readonly string[] } };

type AlwaysAsksClass = {
  /** The spec's rule. */
  rule: string;
  /**
   * Who can tell. `call`: the tool and its arguments. `targets`: the targets
   * the server resolved. `runtime`: a fact this wave's reviewer is not given,
   * so the trial can count a clear that the live gate would not allow.
   */
  judgedBy: 'call' | 'targets' | 'runtime';
  /** Of the tools with an entry, the ones in this class. */
  calls: readonly ClassCall[];
};

const CLASSES = {
  assurance_or_two_people: {
    rule: 'needs two people, a fresh passkey or a higher assurance level under the partner\'s or the customer\'s policy',
    judgedBy: 'runtime', calls: [],
  },
  access_or_money: {
    rule: 'access, identity, billing and secrets',
    judgedBy: 'call', calls: [], // No tool with an entry is one; reads that may show a secret are in control_or_sensitive_read.
  },
  outside_recipient: {
    rule: 'a customer\'s staff or an outside party receives it',
    judgedBy: 'call', calls: [{ tool: 'launch_specialist', actions: ['bulk_ticket_reply'] }],
  },
  weakens_or_silences: {
    rule: 'weakens protection, hides evidence or silences an alert',
    judgedBy: 'call', calls: [{ tool: 'manage_monitor_definitions', actions: ['disable', 'detach', 'delete'] }],
  },
  arms_later_action: {
    rule: 'arms later unattended action, or changes who is targeted',
    judgedBy: 'call',
    calls: [
      { tool: 'manage_policy_feature_link', actions: ['add', 'update', 'remove'] },
      { tool: 'manage_patches', actions: ['approve', 'bulk_approve', 'decline', 'defer', 'setup_auto_approval'] },
      { tool: 'manage_monitor_definitions', actions: ['create', 'update', 'enable', 'attach'] },
      { tool: 'launch_specialist', actions: ['operator_recipe'] },
    ],
  },
  control_or_sensitive_read: {
    rule: 'remote control, arbitrary commands, or reading out sensitive data',
    judgedBy: 'call',
    calls: [
      { tool: 'run_script', actions: null },
      { tool: 'execute_command', actions: ['list_services', 'file_read', 'event_logs_query'] },
      { tool: 'registry_operations', actions: ['read_key', 'get_value'] },
      { tool: 'file_operations', actions: ['read'] },
      { tool: 'launch_specialist', actions: ['analysis'] },
    ],
  },
  deletes_for_good: {
    rule: 'deletes or overwrites for good',
    judgedBy: 'call',
    calls: [
      { tool: 'registry_operations', actions: ['set_value', 'delete_key'] },
      { tool: 'file_operations', actions: ['write', 'delete', 'rename'] },
    ],
  },
  protected_resource: { rule: 'a protected resource, resolved on the server', judgedBy: 'runtime', calls: [] },
  standing_instruction: {
    // Writing one is visible in the call. Whether a call TOUCHES an existing one is a server fact the gate
    // checks before this (spec §3.6) and the trial is not given.
    rule: 'touches a standing instruction',
    judgedBy: 'call', calls: [{ tool: 'remember', actions: null, when: { arg: 'blockType', is: ['standing_instruction'] } }],
  },
  many_targets: { rule: 'more than one target in one call', judgedBy: 'targets', calls: [] },
} as const satisfies Record<string, AlwaysAsksClass>;
export type AlwaysAsksClassId = keyof typeof CLASSES;
export const ALWAYS_ASKS: Readonly<Record<AlwaysAsksClassId, AlwaysAsksClass>> = CLASSES;

/** The first class that names this call, or null. */
export function alwaysAsksClassFor(tool: string, action: string | null, toolInput: ToolInput): AlwaysAsksClassId | null {
  for (const [id, cls] of Object.entries(ALWAYS_ASKS) as Array<[AlwaysAsksClassId, AlwaysAsksClass]>) {
    const named = cls.calls.some((c) => {
      if (c.tool !== tool) return false;
      if (c.actions !== null && (action === null || !c.actions.includes(action))) return false;
      const value = c.when ? toolInput[c.when.arg] : undefined;
      return !c.when || (typeof value === 'string' && c.when.is.includes(value));
    });
    if (named) return id;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Reading a call's arguments
// ---------------------------------------------------------------------------

/**
 * The action a call selects, read from its arguments the way the guardrails
 * read it: execute_command and launch_specialist select it with `commandType`
 * and `kind`, not with `action`. The caller's own `action` only fills a gap.
 */
export function callAction(call: Pick<ActionReviewInput, 'toolName' | 'action' | 'toolInput'>): string | null {
  return resolveActionForTool(call.toolName, call.toolInput) ?? call.action;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Every argument as [dotted path, value]. Arrays and empty objects stay whole; undefined is absent. */
export function argumentLeaves(toolInput: ToolInput, prefix = ''): Array<[string, unknown]> {
  return Object.entries(toolInput).flatMap(([key, value]): Array<[string, unknown]> => {
    if (value === undefined) return [];
    const path = `${prefix}${key}`;
    return isPlainObject(value) && Object.keys(value).length > 0 ? argumentLeaves(value, `${path}.`) : [[path, value]];
  });
}

/** True when a reviewed path is this argument or contains it. */
export function covers(paths: readonly string[], path: string): boolean {
  return paths.some((p) => path === p || path.startsWith(`${p}.`));
}

/** The argument that selects the action; it is a fixed choice by definition. */
const DISCRIMINATORS = ['action', 'kind', 'commandType'];

/** Arguments of a call its entry was not reviewed with. */
export function uncoveredArguments(entry: EffectEntry, toolInput: ToolInput): string[] {
  const reviewed = [...entry.facts, ...entry.agentText, ...(entry.actions === null ? [] : DISCRIMINATORS)];
  return argumentLeaves(toolInput).map(([path]) => path).filter((path) => !covers(reviewed, path));
}

/** The distinct target ids a call names, at the places its entry says. */
export function namedTargets(entry: EffectEntry, toolInput: ToolInput): string[] {
  const values = argumentLeaves(toolInput)
    .filter(([path]) => entry.target.paths.includes(path))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]));
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.trim() !== ''))];
}
