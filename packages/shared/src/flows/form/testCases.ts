import type { FlowFormAction, FlowFormTarget, FlowFormTrigger, FlowFormValues } from './types';

/** Test fixtures only; not exported from the form index. */
export const SCRIPT = '33333333-3333-4333-8333-333333333333';
export const CHANNEL = '55555555-5555-4555-8555-555555555555';
export const CHANNEL_2 = '55555555-5555-4555-8555-5555555555bd';
export const GROUP = '44444444-4444-4444-8444-444444444444';
export const TRIGGER_A = '66666666-6666-4666-8666-66666666660a';
export const TRIGGER_B = '66666666-6666-4666-8666-66666666660b';
export const TRIGGER_C = '66666666-6666-4666-8666-66666666660c';

const schedule: FlowFormTrigger = { kind: 'schedule', cron: '0 2 * * *', timezone: 'UTC' };
const onGroup: FlowFormTarget = { kind: 'target', target: { type: 'groups', groupIds: [GROUP] } };
const script: FlowFormAction = { type: 'run_script', scriptId: SCRIPT, whenOffline: 'queue' };
const notify: FlowFormAction = { type: 'notify', channelId: CHANNEL, title: 'Done', message: 'Cleanup finished', severity: 'info' };
const alert: FlowFormAction = { type: 'create_alert', severity: 'high', title: 'Disk low', message: 'Disk low on {{item.name}}' };
const q = 60;

/** Every case round-trips through compile, decode and the recognizer without a values change. */
export const FORM_CASES: Array<[string, FlowFormValues]> = [
  ['scheduled script on a group', { name: 'Nightly cleanup', triggers: [schedule], quietPeriodMinutes: q, target: onGroup, actions: [script], onFailure: { mode: 'stop' } }],
  ['script with parameters, runAs and skip', {
    name: 'Params', description: 'Runs a script', triggers: [schedule], quietPeriodMinutes: q, target: onGroup,
    actions: [{ type: 'run_script', scriptId: SCRIPT, parameters: { LIMIT: 5, DRY: true, MODE: 'fast' }, runAs: 'user', whenOffline: 'skip' }],
    onFailure: { mode: 'stop' },
  }],
  ['event on the triggering device', {
    name: 'On alert', triggers: [{ kind: 'event', eventType: 'alert.triggered', filter: { severity: 'critical' } }], quietPeriodMinutes: q,
    target: { kind: 'trigger_device' }, actions: [script], onFailure: { mode: 'stop' },
  }],
  ['event with a notify-only action list', {
    name: 'Event notice', triggers: [{ kind: 'event', eventType: 'device.offline', filter: {} }], quietPeriodMinutes: q,
    target: { kind: 'trigger_device' }, actions: [notify], onFailure: { mode: 'stop' },
  }],
  ['schedule with a notify-only action list', {
    name: 'Weekly note', triggers: [schedule], quietPeriodMinutes: q, target: { kind: 'target', target: { type: 'all' } }, actions: [notify], onFailure: { mode: 'stop' },
  }],
  ['on demand script then notify (counts suffix)', {
    name: 'Manual', triggers: [], quietPeriodMinutes: q, target: onGroup, actions: [script, notify], onFailure: { mode: 'stop' },
  }],
  ['notify first then script', {
    name: 'Heads up', triggers: [schedule], quietPeriodMinutes: q, target: onGroup, actions: [notify, script], onFailure: { mode: 'stop' },
  }],
  ['script then script under continue', {
    name: 'Two scripts', triggers: [schedule], quietPeriodMinutes: q, target: onGroup, actions: [script, script], onFailure: { mode: 'continue' },
  }],
  ['script then alert under continue', {
    name: 'Alert after', triggers: [schedule], quietPeriodMinutes: q, target: onGroup, actions: [script, alert], onFailure: { mode: 'continue' },
  }],
  ['alert first then script', {
    name: 'Alert first', triggers: [schedule], quietPeriodMinutes: q, target: onGroup, actions: [alert, script], onFailure: { mode: 'stop' },
  }],
  ['alert then notify then alert (shared targets step)', {
    name: 'Alerts', triggers: [schedule], quietPeriodMinutes: q, target: onGroup, actions: [alert, notify, alert], onFailure: { mode: 'stop' },
  }],
  ['onFailure notify with two channels over two scripts', {
    name: 'Failure notices', triggers: [schedule], quietPeriodMinutes: q, target: onGroup, actions: [script, script, notify],
    onFailure: { mode: 'notify', channelIds: [CHANNEL, CHANNEL_2], notice: 'perDevice' },
  }],
  ['onFailure summary with two channels over two scripts', {
    name: 'Failure summary', triggers: [schedule], quietPeriodMinutes: q, target: onGroup, actions: [script, script, notify],
    onFailure: { mode: 'notify', channelIds: [CHANNEL, CHANNEL_2], notice: 'summary' },
  }],
  ['filter target', {
    name: 'Filter', triggers: [schedule], quietPeriodMinutes: q,
    target: { kind: 'target', target: { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } } },
    actions: [script], onFailure: { mode: 'stop' },
  }],
  ['webhook with a resolver (partner-wide)', {
    name: 'Hook', triggers: [{ kind: 'webhook', auth: 'hmac', orgResolver: { path: 'body.customer.id', system: 'psa' } }], quietPeriodMinutes: q,
    target: onGroup, actions: [script], onFailure: { mode: 'stop' },
  }],
  ['webhook with token auth', {
    name: 'Hook token', triggers: [{ kind: 'webhook', auth: 'token' }], quietPeriodMinutes: q, target: { kind: 'target', target: { type: 'all' } },
    actions: [notify], onFailure: { mode: 'stop' },
  }],
  ['webhook with a device path and a Breeze organization resolver', {
    name: 'Hook devices', triggers: [{ kind: 'webhook', auth: 'hmac', orgResolver: { path: 'body.org', kind: 'breeze_org_id' }, devicePath: 'body.devices' }],
    quietPeriodMinutes: q, target: onGroup, actions: [script], onFailure: { mode: 'stop' },
  }],
  ['schedule, event and webhook with stored ids on a group', {
    name: 'Every way',
    triggers: [
      { id: TRIGGER_A, kind: 'schedule', cron: '15 6 * * *', timezone: 'Europe/London' },
      { id: TRIGGER_B, kind: 'event', eventType: 'device.online', filter: {} },
      { id: TRIGGER_C, kind: 'webhook', auth: 'token' },
    ],
    quietPeriodMinutes: 90, target: onGroup, actions: [script, notify], onFailure: { mode: 'stop' },
  }],
  ['two event triggers on the triggering device, no quiet period', {
    name: 'Online or enrolled',
    triggers: [
      { kind: 'event', eventType: 'device.online', filter: {} },
      { kind: 'event', eventType: 'device.enrolled', filter: { siteName: 'HQ' } },
    ],
    quietPeriodMinutes: 0, target: { kind: 'trigger_device' }, actions: [script], onFailure: { mode: 'stop' },
  }],
  ['two schedules with a notify-only action list', {
    name: 'Twice a day',
    triggers: [schedule, { kind: 'schedule', cron: '0 14 * * 1-5', timezone: 'America/New_York' }],
    quietPeriodMinutes: 1440, target: { kind: 'target', target: { type: 'all' } }, actions: [notify], onFailure: { mode: 'stop' },
  }],
];
