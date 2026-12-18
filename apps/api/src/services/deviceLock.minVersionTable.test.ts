/**
 * #14375: Lock's minimum agent version is read from the command minimum table
 * (`COMMAND_MIN_AGENT_VERSION.lock`) by both admission (`lockRefusal`) and
 * delivery (`lockDeliveryCancel`). Raising the table entry raises both.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('./commandMinVersion', () => ({ COMMAND_MIN_AGENT_VERSION: { lock: '0.200.0' } }));

import { lockDeliveryCancel, lockMinAgentVersion, lockRefusal } from './deviceLock';

describe('Lock minimum from the command minimum table (#14375)', () => {
  it('admission and delivery both use the table entry', () => {
    expect(lockMinAgentVersion()).toBe('0.200.0');
    const device = { osType: 'windows', agentVersion: '0.150.0' };
    expect(lockRefusal(device)).toMatchObject({ code: 'AGENT_UPGRADE_REQUIRED', minAgentVersion: '0.200.0' });
    expect(lockDeliveryCancel(device)).toMatchObject({
      reason: 'lock_no_longer_supported',
      detail: { minAgentVersion: '0.200.0' },
      error: "Lock cancelled: the device's agent no longer supports Lock (agent 0.150.0; Lock needs 0.200.0 or later), so the lock was never sent.",
    });
    expect(lockRefusal({ osType: 'linux', agentVersion: '0.200.0' })).toBeNull();
    expect(lockDeliveryCancel({ osType: 'linux', agentVersion: '0.200.0' })).toBeNull();
  });
});
