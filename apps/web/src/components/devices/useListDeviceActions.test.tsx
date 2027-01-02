/** What the device lists of a report hand to the run dialog (#15666). */
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { summary, uuid } from './list/deviceListTestKit';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import type { ScriptTarget } from './useScriptRun';

const { open, connect } = vi.hoisted(() => ({ open: vi.fn(), connect: vi.fn() }));
vi.mock('../remote/useDeviceConnect', () => ({ useDeviceConnect: () => ({ open: connect, dialog: null }) }));
vi.mock('./useScriptRun', () => ({ useScriptRun: () => ({ open, dialogs: null }) }));

import { useListDeviceActions } from './useListDeviceActions';

const actionsOf = (context: DeviceListContext) => renderHook(() => useListDeviceActions({ context, scopeKey: 'a' })).result.current;
const opened = () => open.mock.calls[0]![0] as ScriptTarget[];

beforeEach(() => { open.mockReset(); connect.mockReset(); });

describe('useListDeviceActions', () => {
  it('hands over the site of the ticked rows', () => {
    actionsOf({ scope: 'all' }).handlers['run-script']!([summary(1), summary(2, { siteId: null, displayName: 'Desk' })]);
    expect(opened()).toMatchObject([
      { id: uuid(1), hostname: 'host-1', orgId: 'org-1', siteId: 'site-1' },
      { id: uuid(2), hostname: 'Desk', orgId: 'org-1', siteId: null },
    ]);
  });

  it('connects to the device of the row', () => {
    const { handlers } = actionsOf({ scope: 'all' });
    handlers.connect!([summary(1)]);
    handlers['connect-with']!([summary(2)]);
    expect(connect.mock.calls).toEqual([[expect.objectContaining({ id: uuid(1) })], [expect.objectContaining({ id: uuid(2) }), 'choose']]);
  });
});
