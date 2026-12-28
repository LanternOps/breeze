import { describe, expect, it } from 'vitest';
import { buildActionPayload, buildFailureTargets, normalizeActionForForm } from './automationActionPayload';

const roundTrip = (action: unknown) => buildActionPayload(normalizeActionForForm(action));

describe('buildActionPayload', () => {
  const stored = [
    { type: 'run_script', scriptId: 's1', parameters: { a: 1 } },
    { type: 'send_notification', notificationChannelId: 'c1', title: 'T', message: 'M', severity: 'low' },
    { type: 'execute_command', command: 'ls', shell: 'bash' },
  ];

  it('each action keeps its own fields when the actions are reordered', () => {
    const reordered = stored.map(normalizeActionForForm).reverse().map(buildActionPayload);
    expect(reordered).toEqual([...stored].reverse());
  });

  it('keeps the restart options of a service command', () => {
    const restart = { type: 'execute_command', command: 'x', kind: 'restart_service', maxAttempts: 3, cooldownSeconds: 60 };
    expect(roundTrip(restart)).toEqual(restart);
  });

  it('sends the parameters the form holds, and none once another script took their place', () => {
    expect(buildActionPayload({ ...normalizeActionForForm(stored[0]), parameters: { days: 3 } })).toMatchObject({ parameters: { days: 3 } });
    const form = { ...normalizeActionForForm(stored[0]), scriptId: 's2', parameters: undefined };
    expect(buildActionPayload(form)).toEqual({ type: 'run_script', scriptId: 's2' });
  });

  it('sends the current field names for an action stored under the old ones', () => {
    expect(roundTrip({ type: 'run_script', script_id: 's1' })).toEqual({ type: 'run_script', scriptId: 's1' });
    expect(roundTrip({ type: 'send_notification', notification_channel_id: 'c1', title: 'T' }))
      .toEqual({ type: 'send_notification', notificationChannelId: 'c1', title: 'T' });
    expect(roundTrip({ type: 'create_alert', severity: 'high', message: 'M', title: 'T' }))
      .toEqual({ type: 'create_alert', alertSeverity: 'high', alertMessage: 'M', alertTitle: 'T' });
  });
});

describe('buildFailureTargets', () => {
  it('keeps whatever else was stored with the channels', () => {
    const stored = { channelIds: ['a', 'b'], emails: ['x@example.com'] };
    expect(buildFailureTargets(stored, 'a', ['b'])).toEqual(stored);
  });

  it('does not list a channel twice when another one becomes the first', () => {
    expect(buildFailureTargets({ channelIds: ['a', 'b', 'c'] }, 'b', ['b', 'c'])).toEqual({ channelIds: ['b', 'c'] });
  });

  it('clearing the first channel keeps the others', () => {
    expect(buildFailureTargets({ channelIds: ['a', 'b'] }, '', ['b'])).toEqual({ channelIds: ['b'] });
  });

  it('is undefined with nobody to notify, and holds the one chosen channel for a new job', () => {
    expect(buildFailureTargets(undefined, undefined, [])).toBeUndefined();
    expect(buildFailureTargets({ channelIds: ['a'] }, '', [])).toBeUndefined();
    expect(buildFailureTargets(undefined, 'a', [])).toEqual({ channelIds: ['a'] });
  });
});
