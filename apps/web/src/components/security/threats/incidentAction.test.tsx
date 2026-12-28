/** "Create incident" as a person uses it: the row's menu, the question, and what the row says afterwards. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FINDING_INCIDENT_SOURCE_TYPE, FINDING_KINDS, type FindingRow } from '@breeze/shared';

const { fetchWithAuth, showToast, flags } = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn(), flags: { ENABLE_EDR_INTEGRATIONS: true } }));
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get ENABLE_EDR_INTEGRATIONS() { return flags.ENABLE_EDR_INTEGRATIONS; },
}));
vi.mock('../../shared/Toast', () => ({ showToast }));

import { usePermissions } from '@/lib/permissions';
import { useAuthStore } from '@/stores/auth';
import { RowActions } from '../../shared/list/RowActions';
import { useIncidentAction } from './incidentAction';
import { exampleDetail, exampleRow } from './threatsTestKit';

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: String(status), json: async () => body }) as Response;
const signIn = (...actions: string[]) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: actions.map((action) => ({ resource: 'alerts', action })) } } as never);

/** What the two routes answer; a test puts its own in place. */
let detail: () => Promise<Response>;
let create: () => Promise<Response>;
const posts = () => fetchWithAuth.mock.calls.filter(([url]) => url === '/incidents');
const sent = () => JSON.parse(String((posts()[0]![1] as RequestInit).body)) as Record<string, unknown>;

const onChanged = vi.fn();
function Row({ row }: { row: FindingRow }) {
  const { actions, dialog, incidentOf } = useIncidentAction({ rowOf: (key) => (key === row.key ? row : undefined), onChanged });
  const { can } = usePermissions();
  const permits = (permission: string) => can(...(permission.split(':') as Parameters<typeof can>));
  return (
    <>
      <RowActions row={row} rowId={row.key} rowLabel={row.title} actions={actions} permits={permits} testId="t" />
      <output data-testid="incident">{incidentOf(row)?.id ?? ''}</output>
      {dialog}
    </>
  );
}
const menu = (row: FindingRow) => screen.queryByTestId(`t-menu-${row.key}`);
const entry = (row: FindingRow) => {
  if (!screen.queryByTestId(`t-action-create_incident-${row.key}`)) fireEvent.click(menu(row)!);
  return screen.getByTestId(`t-action-create_incident-${row.key}`);
};
/** The menu starts an action after the click, not in it. */
const ask = async (row: FindingRow) => {
  const create = entry(row);
  await act(async () => { fireEvent.click(create); });
};
const confirm = async (row: FindingRow) => {
  await ask(row);
  await act(async () => { fireEvent.click(screen.getByTestId('promotion-confirm')); });
};

beforeEach(() => {
  flags.ENABLE_EDR_INTEGRATIONS = true;
  signIn('read', 'write');
  detail = async () => answer({}, 500);
  create = async () => answer({ id: 'inc-1' }, 201);
  fetchWithAuth.mockImplementation(async (url: string) => (url === '/incidents' ? create() : detail()));
});

describe('creating an incident from a finding', () => {
  it.each(FINDING_KINDS)('%s: asks first, then sends its source, a classification and what the source wrote', async (kind) => {
    const row = exampleRow(kind);
    detail = async () => answer({ data: exampleDetail(row) });
    render(<Row row={row} />);
    await ask(row);
    expect(screen.getByTestId('promotion-dialog')).toHaveTextContent(row.title);
    expect(screen.getByTestId('promotion-dialog')).toHaveTextContent('Front desk');
    expect(fetchWithAuth).not.toHaveBeenCalled();

    await act(async () => { fireEvent.click(screen.getByTestId('promotion-confirm')); });
    expect(fetchWithAuth.mock.calls[0]![0]).toBe(`/security/findings/${kind}/${row.id}`);
    expect(sent()).toMatchObject({
      orgId: row.orgId, sourceType: FINDING_INCIDENT_SOURCE_TYPE[kind], sourceRef: row.incidentRef,
      classification: expect.stringMatching(/-/), summary: expect.stringMatching(/What to do about it\.$/),
    });
    for (const [, init] of fetchWithAuth.mock.calls) expect(init).toMatchObject({ orgIdOverride: row.orgId });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('incident')).toHaveTextContent('inc-1');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0]![0]).toMatchObject({ type: 'success' });
  });

  it.each([
    ['fails', async () => answer({}, 500)],
    ['is refused', async () => answer({}, 403)],
    ['has no route yet', async () => answer({}, 404)],
    ['gets no answer', async () => { throw new TypeError('Failed to fetch'); }],
    ['holds nothing', async () => answer({})],
  ])('is created without the texts when the read of them %s', async (_name, read) => {
    detail = read;
    const row = exampleRow('huntress');
    render(<Row row={row} />);
    await confirm(row);
    expect(sent().summary).toBe('Promoted from Huntress incident "Persistent foothold" on Front desk.');
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0]![0]).toMatchObject({ type: 'success' });
  });

  it('Cancel sends nothing', async () => {
    const row = exampleRow('s1');
    render(<Row row={row} />);
    await ask(row);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(screen.queryByTestId('promotion-dialog')).toBeNull();
  });

  it('is not offered again while it runs, nor afterwards', async () => {
    let finish!: (res: Response) => void;
    create = () => new Promise((resolve) => { finish = resolve; });
    const row = exampleRow('breeze');
    render(<Row row={row} />);
    await confirm(row);
    expect(entry(row)).toHaveAttribute('aria-disabled', 'true');
    expect(entry(row)).toHaveTextContent('The incident is being created');
    await act(async () => finish(answer({ id: 'inc-1' }, 201)));
    expect(entry(row)).toHaveAttribute('aria-disabled', 'true');
    expect(entry(row)).toHaveTextContent('This threat already has an incident');
    expect(posts()).toHaveLength(1);
  });
});

describe('who can create one, and for what', () => {
  it('without alerts:write the action is not there', () => {
    signIn('read');
    const row = exampleRow('breeze');
    render(<Row row={row} />);
    expect(menu(row)).toBeNull();
  });

  it.each(FINDING_KINDS)('with the EDR switch off only a Breeze row has it: %s', (kind) => {
    flags.ENABLE_EDR_INTEGRATIONS = false;
    const row = exampleRow(kind);
    render(<Row row={row} />);
    if (kind === 'breeze') expect(entry(row)).not.toHaveAttribute('aria-disabled', 'true');
    else expect(menu(row)).toBeNull();
  });

  it('a server that does not offer it for the row is never asked', () => {
    const row = exampleRow('breeze', { actions: [{ name: 'quarantine' }] });
    render(<Row row={row} />);
    expect(menu(row)).toBeNull();
  });

  it('a finding with an incident says so', () => {
    const row = exampleRow('edr', { incident: { id: 'inc-7' } });
    render(<Row row={row} />);
    expect(entry(row)).toHaveAttribute('aria-disabled', 'true');
    expect(entry(row)).toHaveTextContent('This threat already has an incident');
    expect(screen.getByTestId('incident')).toHaveTextContent('inc-7');
  });

  it('is an action of one row, not of the bar', () => {
    const seen: unknown[] = [];
    function Probe() {
      seen.push(...useIncidentAction({ rowOf: () => undefined, onChanged }).actions.map((action) => action.surfaces));
      return null;
    }
    render(<Probe />);
    expect(seen[0]).toEqual(['row']);
  });
});

describe('what the server refuses', () => {
  it('a 401 is left to the sign-in redirect', async () => {
    create = async () => answer({ error: 'Unauthorized' }, 401);
    const row = exampleRow('s1');
    render(<Row row={row} />);
    await confirm(row);
    expect(posts()).toHaveLength(1);
    expect(showToast).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('409 shows that there is one, and reads the list again', async () => {
    create = async () => answer({ error: 'This finding has already been promoted to an incident' }, 409);
    const row = exampleRow('s1');
    render(<Row row={row} />);
    await confirm(row);
    expect(entry(row)).toHaveTextContent('This threat already has an incident');
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0]![0]).toMatchObject({ type: 'info', message: 'This threat already has an incident' });
  });

  it.each([[404, { error: 'Finding not found', notFound: 'finding' }], [403, { error: 'Forbidden' }], [500, {}]])('a %i is told once, and it can be tried again', async (status, body) => {
    create = async () => answer(body, status);
    const row = exampleRow('huntress');
    render(<Row row={row} />);
    await confirm(row);
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(showToast.mock.calls[0]![0]).toMatchObject({ type: 'error' });
    expect(onChanged).not.toHaveBeenCalled();
    expect(entry(row)).not.toHaveAttribute('aria-disabled', 'true');
  });
});
