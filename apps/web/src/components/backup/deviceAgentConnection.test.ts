import { describe, expect, it } from 'vitest';
import { deviceStartBlock } from './deviceAgentConnection';

describe('deviceStartBlock (#13805)', () => {
  it('is offline only when the agent is not connected', () => {
    expect(deviceStartBlock('offline')).toBe('offline');
    expect(deviceStartBlock('decommissioned')).toBe('offline');
  });

  it.each(['updating', 'maintenance', 'quarantined', 'pending'])('treats %s as not online, never offline', (status) => {
    expect(deviceStartBlock(status)).toBe('not_online');
  });

  it('does not block an online device, or one whose status is unknown to the tab', () => {
    expect(deviceStartBlock('online')).toBeNull();
    expect(deviceStartBlock(undefined)).toBeNull();
    expect(deviceStartBlock(null)).toBeNull();
  });
});
