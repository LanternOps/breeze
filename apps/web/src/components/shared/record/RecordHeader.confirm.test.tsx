/** What is confirmed, by whom, and what Confirm runs. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FlowSummaryDto } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { i18n } from '@/lib/i18n';
import { buildDeviceActions, DEVICE_ACTION_IDS } from '@/components/devices/list/deviceActions';
import { useFlowListActions } from '@/components/flows/flowListActions';
import type { ObjectAction } from '../list/types';
import * as shell from './index';
import { RecordHeader } from './RecordHeader';
import type { RecordAction } from './types';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../Toast', () => ({ showToast }));
vi.mock('@/lib/authScope', () => ({ useJwtClaims: () => ({ status: 'unresolved' }) }));

const base = (id: string, run = vi.fn(async () => undefined)) => ({
  id,
  label: id,
  appliesTo: () => true as const,
  surfaces: ['record' as const],
  run,
});
const header = (actions: RecordAction<object>[], title = 'Baseline') => (
  <RecordHeader
    kind="policy"
    id="rec-1"
    record={{}}
    spec={{ title, scope: { orgId: null }, actions }}
    can={() => true}
    testId="rec"
  />
);
const choose = (testId: string) => {
  fireEvent.click(screen.getByTestId('rec-more'));
  fireEvent.click(within(screen.getByRole('menu')).getByTestId(testId));
};
const confirm = () => act(async () => void fireEvent.click(screen.getByTestId('rec-confirm')));

beforeEach(() => showToast.mockClear());

describe('confirmation follows `confirm`, not the colour', () => {
  it("a destructive action with tone 'default' is confirmed in its own words (Deactivate of a policy)", async () => {
    const run = vi.fn(async () => undefined);
    const message = 'The policies based on it keep its settings.';
    render(header([{ ...base('Deactivate', run), confirm: 'destructive', tone: 'default', confirmation: { title: 'Deactivate policy?', message } }]));
    fireEvent.click(screen.getByTestId('rec-more'));
    const item = screen.getByTestId('rec-action-Deactivate');
    expect(item.className).not.toContain('text-destructive');
    fireEvent.click(item);
    expect(run).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Deactivate policy?' })).toBeInTheDocument();
    expect(screen.getByTestId('rec-confirm-dialog')).toHaveTextContent(message);
    await confirm();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("'warning' is confirmed in the warning form, and may be the button in front", async () => {
    const run = vi.fn(async () => undefined);
    render(header([{ ...base('Enable', run), primary: true, confirm: 'warning', confirmation: { message: '3 devices are affected.' } }]));
    fireEvent.click(screen.getByTestId('rec-action-Enable'));
    expect(run).not.toHaveBeenCalled();
    expect(screen.getByTestId('rec-confirm-dialog')).toHaveTextContent('3 devices are affected.');
    expect(screen.getByTestId('rec-confirm').className).toContain('bg-warning');
    await confirm();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a primary link that is confirmed is no plain link', () => {
    render(header([{ ...base('Go'), run: undefined, href: '/go', primary: true, confirm: 'warning', confirmation: { message: 'Sure?' } }]));
    expect(screen.queryByRole('link', { name: 'Go' })).toBeNull();
    fireEvent.click(screen.getByTestId('rec-action-Go'));
    expect(screen.getByTestId('rec-confirm')).toBeInTheDocument();
  });

  it('the type asks who confirms', () => {
    const a = base('x');
    // @ts-expect-error a confirmed action says who confirms it
    const unsaid: RecordAction<object> = { ...a, confirm: 'destructive' };
    // @ts-expect-error a warning has no general sentence, so it needs a message
    const wordless: RecordAction<object> = { ...a, confirm: 'warning', confirmation: {} };
    // @ts-expect-error the destructive colour is not a confirmation
    const red: RecordAction<object> = { ...a, tone: 'destructive' };
    // @ts-expect-error a registry action does not say whether its `run` asks first
    const registry: RecordAction<object> = a as ObjectAction<object, never>;
    expect([unsaid, wordless, red, registry]).toHaveLength(4);
  });
});

describe('registry actions as they are', () => {
  const row = { id: 'rec-1', name: 'Nightly', status: 'draft', definitionVersion: 4 } as FlowSummaryDto;
  function Flow() {
    const { actions, element } = useFlowListActions({ rowFor: () => row, refresh: () => undefined });
    return (
      <>
        <RecordHeader
          kind="site"
          id={row.id}
          record={row}
          spec={{
            title: row.name,
            scope: { orgId: null },
            actions: actions.map((a) => shell.recordAction(a, { confirmation: 'own', surfaces: ['record'] })),
          }}
          can={() => true}
          testId="rec"
        />
        {element}
      </>
    );
  }

  it("Delete draft of a flow opens the registry's dialog, and only that one", () => {
    render(<Flow />);
    choose('rec-action-delete_draft');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByTestId('flow-delete-draft-confirm')).toBeInTheDocument();
    expect(screen.queryByTestId('rec-confirm')).toBeNull();
  });

  const device = { id: 'rec-1', class: 'agent', status: 'online', orgId: 'org-1', siteId: null };
  /** A device the action applies to. */
  const suited: Record<string, object> = {
    'permanent-delete': { status: 'decommissioned' },
    restore: { status: 'decommissioned' },
    'maintenance-off': { status: 'maintenance' },
    wake: { status: 'offline', wakeAvailability: { show: true } },
  };
  const registry = (run: () => Promise<void>) =>
    buildDeviceActions({
      t: i18n.getFixedT('en', ['devices', 'common']) as never,
      can: () => true,
      handlers: Object.fromEntries(DEVICE_ACTION_IDS.map((id) => [id, run])),
      messagingEnabled: true,
    }).filter((a) => a.surfaces.includes('record'));
  const confirmed = registry(async () => undefined).filter((a) => a.confirm === 'destructive').map((a) => a.id);

  it('the device registry has actions to confirm on the record', () => {
    expect(confirmed).toEqual(expect.arrayContaining(['reboot', 'shutdown', 'decommission', 'permanent-delete']));
  });

  it.each(confirmed)('%s of a device: its own dialog is the only one, or the shell asks once', async (id) => {
    const run = vi.fn(async () => undefined);
    const record = { ...device, ...suited[id] };
    const action = registry(run).find((a) => a.id === id)!;
    const at = (confirmation: 'own' | object) => (
      <RecordHeader
        kind="device"
        id="rec-1"
        record={record as never}
        spec={{ title: 'ws-01', scope: { orgId: null }, actions: [shell.recordAction(action as never, { confirmation })] }}
        can={() => true}
        testId="rec"
      />
    );
    const own = render(at('own'));
    choose(`rec-action-${id}`);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
    own.unmount();
    render(at({}));
    choose(`rec-action-${id}`);
    expect(run).toHaveBeenCalledTimes(1);
    await confirm();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('an action the registry does not confirm runs at once, whoever would confirm it', () => {
    const run = vi.fn(async () => undefined);
    const plain: ObjectAction<object, never> = { ...base('Copy', run), confirm: 'none' };
    render(header([shell.recordAction(plain, { confirmation: {} })]));
    choose('rec-action-Copy');
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('Confirm runs the action as it is then', () => {
  const remove = (over: object = {}) => ({ ...base('Delete'), confirm: 'destructive' as const, confirmation: {}, ...over });

  it('runs the present action, not the one the dialog was opened for', async () => {
    const [before, now] = [vi.fn(async () => undefined), vi.fn(async () => undefined)];
    const view = render(header([remove({ run: before })]));
    choose('rec-action-Delete');
    view.rerender(header([remove({ run: now })]));
    await confirm();
    expect(before).not.toHaveBeenCalled();
    expect(now).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['gone', [], 'Delete is no longer available for Baseline.'],
    ['disabled', [remove({ blockedReason: 'A run is under way' })], 'Delete did not run: A run is under way'],
  ])('an action that is %s by then does not run; the dialog closes and says why', async (_n, later, words) => {
    const run = vi.fn(async () => undefined);
    const view = render(header([remove({ run })]));
    choose('rec-action-Delete');
    view.rerender(header(later));
    expect(screen.getByTestId('rec-confirm')).toBeInTheDocument();
    await confirm();
    expect(run).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByTestId('rec-confirm')).toBeNull());
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: words });
  });
});
