import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

import ScriptList, { type Script } from './ScriptList';

function script(i: number, overrides: Partial<Script> = {}): Script {
  return {
    id: `script-${i}`,
    name: `Script ${i}`,
    language: 'bash',
    category: 'maintenance',
    osTypes: ['linux'],
    createdAt: '2026-02-09T10:00:00.000Z',
    updatedAt: '2026-02-09T10:00:00.000Z',
    ...overrides,
  };
}

const scripts: Script[] = Array.from({ length: 12 }, (_, i) => script(i + 1));

function setAllPermissions() {
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
}

// The list draws a table and phone cards; row controls repeat in both, so look in the table.
const inTable = () => within(screen.getByTestId('script-table'));

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

afterEach(() => { vi.useRealTimers(); });
beforeEach(() => {
  fetchMock.mockReset();
  showToastMock.mockReset();
  window.history.replaceState(null, '', '/scripts');
  window.localStorage.clear();
  setAllPermissions();
});

describe('ScriptList on the shared list', () => {
  it('draws the rows through ObjectList with a static source and numbered pages', async () => {
    render(<ScriptList scripts={scripts} />);
    expect(await screen.findByTestId('script-table-row-script-1')).toBeInTheDocument();
    expect(screen.getByTestId('script-table')).toBeInTheDocument();
    expect(screen.getByTestId('script-pager-range')).toHaveTextContent('1–12 of 12');
  });

  it('takes an old category link and rewrites it to the shared filter in the hash', async () => {
    const list = [script(1, { category: 'security' }), script(2), script(3)];
    window.history.replaceState(null, '', '/scripts#category=security');
    render(<ScriptList scripts={list} />);
    expect(await screen.findByTestId('script-table-row-script-1')).toBeInTheDocument();
    expect(screen.queryByTestId('script-table-row-script-2')).not.toBeInTheDocument();
    expect(window.location.hash).toMatch(/^#filters=/);
  });

  it('adopts a filter from the URL on load', async () => {
    window.history.replaceState(null, '', '/scripts#sq=Script%202');
    render(<ScriptList scripts={[script(1), script(2)]} />);
    expect(await screen.findByTestId('script-table-row-script-2')).toBeInTheDocument();
    expect(screen.queryByTestId('script-table-row-script-1')).not.toBeInTheDocument();
    expect((screen.getByTestId('script-search') as HTMLInputElement).value).toBe('Script 2');
  });

  it('sorts by a header, in the hash', async () => {
    render(<ScriptList scripts={[script(1, { name: 'Bravo' }), script(2, { name: 'Alpha' })]} />);
    fireEvent.click(await screen.findByTestId('script-table-sort-name'));
    const rows = screen.getAllByTestId(/^script-table-row-/).map((r) => r.getAttribute('data-testid'));
    expect(rows).toEqual(['script-table-row-script-2', 'script-table-row-script-1']);
    expect(window.location.hash).toContain('sort=name.asc');
  });

  it('says nothing matches, with a way back, when the filters hide every row', async () => {
    render(<ScriptList scripts={[script(1)]} />);
    fireEvent.change(await screen.findByTestId('script-search'), { target: { value: 'zzz' } });
    expect(await screen.findByTestId('script-state-no-match')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('script-state-clear-filters'));
    expect(await screen.findByTestId('script-table-row-script-1')).toBeInTheDocument();
  });

  it('keeps Run inline and Edit, Delete in the row menu', async () => {
    const user = userEvent.setup();
    const onRun = vi.fn();
    const onDelete = vi.fn();
    render(<ScriptList scripts={[script(1)]} onRun={onRun} onDelete={onDelete} />);
    await user.click(await inTable().findByTestId('script-inline-run-script-1'));
    await waitFor(() => expect(onRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'script-1' })));
    await user.click(inTable().getByTestId('script-menu-script-1'));
    expect(await screen.findByTestId('script-action-edit-script-1')).toHaveAttribute('href', '/scripts/script-1');
    expect(screen.getByTestId('script-action-runs-script-1')).toHaveAttribute('href', '/scripts/script-1/executions');
    await user.click(await screen.findByTestId('script-action-delete-script-1'));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'script-1' })));
  });

  it('shows Duplicate in the row menu only with a handler', async () => {
    const user = userEvent.setup();
    const onDuplicate = vi.fn();
    const { unmount } = render(<ScriptList scripts={[script(1, { name: 'Cleanup Temp Files' })]} />);
    await user.click(await inTable().findByTestId('script-menu-script-1'));
    expect(screen.queryByTestId('script-action-duplicate-script-1')).not.toBeInTheDocument();
    unmount();
    render(<ScriptList scripts={[script(1, { name: 'Cleanup Temp Files' })]} onDuplicate={onDuplicate} />);
    await user.click(await inTable().findByTestId('script-menu-script-1'));
    await user.click(await screen.findByTestId('script-action-duplicate-script-1'));
    await waitFor(() => expect(onDuplicate).toHaveBeenCalledWith(expect.objectContaining({ id: 'script-1' })));
  });

  it('does not let a system script be ticked, and says why', async () => {
    render(<ScriptList scripts={[script(1, { isSystem: true, orgId: null, partnerId: null }), script(2)]} />);
    const box = (await screen.findByTestId('script-table-select-script-1')) as HTMLInputElement;
    expect(box).toBeDisabled();
    expect(box.getAttribute('title') ?? box.getAttribute('aria-label') ?? '').toMatch(/read-only|System scripts/i);
    expect(screen.getByTestId('script-table-select-script-2')).not.toBeDisabled();
  });

  it('bulk Delete confirms as a destructive dialog and goes through POST /scripts/bulk', async () => {
    fetchMock.mockResolvedValue(json({
      batchId: 'b', total: 2, succeeded: 2, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {}, results: [],
    }));
    render(<ScriptList scripts={[script(1), script(2), script(3)]} />);
    fireEvent.click(await screen.findByTestId('script-table-select-script-1'));
    fireEvent.click(screen.getByTestId('script-table-select-script-2'));
    fireEvent.click(await screen.findByTestId('script-bulk-action-bulkDelete'));
    expect(fetchMock).not.toHaveBeenCalled();
    const dialog = await screen.findByTestId('script-bulk-delete-dialog');
    expect(within(dialog).getByText('Delete these 2 scripts?')).toBeInTheDocument();
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByTestId('script-bulk-delete-confirm'));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    vi.useRealTimers();
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ action: 'delete', ids: ['script-1', 'script-2'] });
  });

  it('Change category opens a dialog listing the categories', async () => {
    render(<ScriptList scripts={[script(1), script(2, { category: 'security' })]} />);
    fireEvent.click(await screen.findByTestId('script-table-select-script-1'));
    fireEvent.click(await screen.findByTestId('script-bulk-action-changeCategory'));
    await screen.findByTestId('script-bulk-category-dialog');
    const values = Array.from(document.querySelectorAll('#script-bulk-category-options option')).map((o) => (o as HTMLOptionElement).value);
    expect(values).toEqual(['maintenance', 'security']);
  });

  it('offers no bulk Delete to a viewer without scripts.delete', async () => {
    useAuthStore.setState({
      user: { id: 'u1', permissions: [{ resource: 'scripts', action: 'write' }] },
    } as never);
    render(<ScriptList scripts={[script(1)]} />);
    fireEvent.click(await screen.findByTestId('script-table-select-script-1'));
    expect(await screen.findByTestId('script-bulk-action-changeCategory')).toBeInTheDocument();
    expect(screen.queryByTestId('script-bulk-action-bulkDelete')).not.toBeInTheDocument();
  });
});

it('a long organization name leaves the name of the script whole', async () => {
  window.history.replaceState(null, '', '/scripts');
  const script: Script = {
    id: 'long', name: 'Restart the print spooler', language: 'bash', category: 'Other', osTypes: ['linux'], orgId: 'o-1', partnerId: null, isSystem: false,
    createdAt: '2026-02-09T10:00:00.000Z', updatedAt: '2026-02-09T10:00:00.000Z',
  };
  const org = 'The Very Long Name Of An Organization With Several Branches Ltd';
  render(<ScriptList scripts={[script]} organizations={[{ id: 'o-1', name: org }]} />);
  const table = within(await screen.findByTestId('script-table'));
  const name = table.getByTestId('script-name-long');
  // jsdom has no layout: the badge goes to a line of its own, and is what is cut there.
  expect(name.parentElement).toHaveClass('flex-wrap');
  expect(name).toHaveClass('max-w-full');
  const badge = table.getByTestId('scope-badge');
  expect(badge).toHaveClass('max-w-full');
  expect(badge).toHaveAttribute('title', org);
  expect(within(badge).getByText(org)).toHaveClass('truncate');
});

describe('ScriptList: the keyboard focus', () => {
  it('goes to the search after Clear filters', async () => {
    const user = userEvent.setup();
    render(<ScriptList scripts={[script(1)]} />);
    await user.click(await screen.findByTestId('script-search'));
    await user.keyboard('zzz');
    (await screen.findByTestId('script-state-clear-filters')).focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('script-table-row-script-1')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('script-search')).toHaveFocus());
  });
});

describe('ScriptList: what a row leads to', () => {
  const ran = script(1, { lastRunAt: '2026-02-09T10:00:00.000Z' });

  it('the name is a link to the script', async () => {
    render(<ScriptList scripts={[ran]} />);
    await screen.findByTestId('script-table');
    expect(inTable().getByRole('link', { name: 'Script 1' })).toHaveAttribute('href', '/scripts/script-1');
  });

  it('the last run is a link to the runs; without one there is none', async () => {
    render(<ScriptList scripts={[ran, script(2)]} />);
    await screen.findByTestId('script-table');
    expect(inTable().getByTestId('script-last-run-script-1')).toHaveAttribute('href', '/scripts/script-1/executions');
    expect(inTable().queryByTestId('script-last-run-script-2')).toBeNull();
    expect(inTable().getByText('Never')).toBeInTheDocument();
  });

  it('the row menu opens the runs', async () => {
    const user = userEvent.setup();
    render(<ScriptList scripts={[ran]} />);
    await user.click(await inTable().findByTestId('script-menu-script-1'));
    expect(await screen.findByTestId('script-action-runs-script-1')).toHaveTextContent('Execution History');
  });
});

describe('ScriptList: the organization', () => {
  const owned = [
    script(1, { orgId: 'o-b', partnerId: 'p' }), script(2, { orgId: 'o-a', partnerId: 'p' }), script(3, { orgId: null, partnerId: 'p' }),
  ];
  const organizations = [{ id: 'o-a', name: 'Alpha' }, { id: 'o-b', name: 'Bravo' }];
  const rows = () => screen.getAllByTestId(/^script-table-row-/).map((row) => row.getAttribute('data-testid')!.slice(-1));

  it('is a column that sorts by its name while all organizations are on screen', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    render(<ScriptList scripts={owned} organizations={organizations} />);
    fireEvent.click(await screen.findByTestId('script-table-sort-organization'));
    expect(rows()).toEqual(['2', '1', '3']); // Alpha, Bravo, Partner-wide
    expect(within(screen.getByTestId('script-table-row-script-1')).getAllByTestId('scope-badge')).toHaveLength(1);
  });

  it('its label has a largest width, so that the language after it stays in sight', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true } as never);
    const name = 'Association of Independent Municipal Waterworks, Northern Region';
    render(<ScriptList scripts={owned} organizations={[{ id: 'o-b', name }]} />);
    await screen.findByTestId('script-table');
    const badge = inTable().getByTitle(name);
    expect(badge).toHaveClass('max-w-full');
    expect(badge.closest('div')).toHaveClass('min-w-0', 'sm:max-w-[min(18rem,22vw)]');
  });

  it('is no column within one organization, where the name still says whose it is', async () => {
    useOrgStore.setState({ currentOrgId: 'o-a', allOrgs: false } as never);
    render(<ScriptList scripts={owned} organizations={organizations} />);
    await screen.findByTestId('script-table');
    expect(screen.queryByTestId('script-table-sort-organization')).toBeNull();
    expect(within(screen.getByTestId('script-table-row-script-3')).getAllByTestId('scope-badge')).toHaveLength(1);
  });
});
