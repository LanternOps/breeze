/** What the device lists of a report hand to the run dialog (#15666). */
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { summary, uuid } from './list/deviceListTestKit';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import type { ScriptTarget } from './useScriptRun';

const open = vi.hoisted(() => vi.fn());
vi.mock('./useScriptRun', () => ({ useScriptRun: () => ({ open, dialogs: null }) }));

import { useListDeviceActions } from './useListDeviceActions';

const actionsOf = (context: DeviceListContext) => renderHook(() => useListDeviceActions({ context, scopeKey: 'a' })).result.current;
const opened = () => open.mock.calls[0]![0] as ScriptTarget[];

beforeEach(() => open.mockReset());

describe('useListDeviceActions', () => {
  it('hands over the site of the ticked rows', () => {
    actionsOf({ scope: 'all' }).handlers['run-script']!([summary(1), summary(2, { siteId: null, displayName: 'Desk' })]);
    expect(opened()).toMatchObject([
      { id: uuid(1), hostname: 'host-1', orgId: 'org-1', siteId: 'site-1' },
      { id: uuid(2), hostname: 'Desk', orgId: 'org-1', siteId: null },
    ]);
  });

  it('claims no site for a matching device that the list never showed', () => {
    void actionsOf({ scope: 'org', orgId: 'org-1' }).onMatchingTargets('run-script', {
      deviceIds: [uuid(1), uuid(2)], knownRows: [summary(1)],
    } as never);
    expect(opened()[0]).toMatchObject({ siteId: 'site-1' });
    expect(opened()[1]).toEqual({ id: uuid(2), hostname: uuid(2), os: '', orgId: 'org-1' });
  });
});
