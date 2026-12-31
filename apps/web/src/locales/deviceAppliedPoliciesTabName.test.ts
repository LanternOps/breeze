import { describe, expect, it } from 'vitest';

import devices from './en/devices.json';
import policies from './en/policies.json';

// #12522: "Configuration" read as system configuration, not applied policies.
describe('device page applied policies tab name', () => {
  it('names the tab after the policies it shows', () => {
    expect(devices.deviceDetails.config).toBe('Applied policies');
  });

  it('uses the same name where another page points at the tab', () => {
    expect(JSON.stringify(policies)).toContain("Open a device's Applied policies tab");
    expect(JSON.stringify(policies)).not.toContain("device's Configuration tab");
  });
});
