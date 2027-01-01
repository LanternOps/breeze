import { describe, expect, it } from 'vitest';
import { tabFromHash } from './DeviceDetails';

describe('a link to the Connections tab of a device', () => {
  it.each(['connections', 'connections&connections.q=443&connections.sort=pid.asc&connections.page=2'])('opens the tab: #%s', (hash) => {
    expect(tabFromHash(hash)).toBe('connections');
  });
});
