import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import { installErrorText } from './installRefusal';

const refused = (why: string) => `software_install dispatch refused for device 11111111-1111-4111-8111-111111111111: ${why}`;

describe('installErrorText', () => {
  it.each([
    [refused('Device is decommissioned, cannot execute command'), 'The device is decommissioned, so nothing was sent to it.'],
    [refused('Device is quarantined, cannot execute command'), 'The device is quarantined, so nothing was sent to it.'],
    [refused('Device is offline, cannot execute command'), 'The device was offline, so nothing was sent to it.'],
    [refused('Device not found'), 'The device was not found, so nothing was sent to it.'],
    [refused('This device is waiting to be assigned to an organization and can only receive removal commands'), 'The device is not assigned to an organization yet, so nothing was sent to it.'],
    [refused('This device belongs to an organization or partner that is not active; it can only receive removal and stop commands'), "The device's organization or partner is not active, so nothing was sent to it."],
    [refused('Command cancelled before delivery (device_lifecycle)'), 'The device could no longer take installs when its turn came, so nothing was sent to it.'],
    [refused('Command cancelled before delivery (requester_inactive)'), 'The user who created the deployment is no longer active, so nothing was sent to the device.'],
    [refused('Command cancelled before delivery (device_moved_org)'), 'The device was moved to another organization, so nothing was sent to it.'],
    [refused('TRUST_PROBATION'), 'The partner account is not allowed to run commands on devices, so nothing was sent to this one.'],
    [refused('Command cancelled before delivery (trust_denied)'), 'The partner account is not allowed to run commands on devices, so nothing was sent to this one.'],
  ])('%s', (raw, text) => {
    expect(installErrorText(raw)).toBe(text);
  });

  it.each([
    'Insufficient disk space',
    'Package manager unavailable: winget is not installed',
    refused('Device is on fire, cannot execute command'),
    refused('Command cancelled before delivery (some_new_reason)'),
    'toString',
  ])('leaves a text it does not know as it is: %s', (raw) => {
    expect(installErrorText(raw)).toBe(raw);
  });
});
