/** What the admin pages show while and after they read again: the newest answer, and what a success has proven. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'operator-1' }, tokens: null };
  const useAuthStore = Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
    setState: vi.fn(),
    subscribe: () => () => {},
  });
  return { fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args), useAuthStore, registerOrgIdProvider: vi.fn() };
});
vi.mock('../../stores/orgStore', async () => {
  const { create } = await import('zustand');
  return { useOrgStore: create(() => ({ currentOrgId: 'org 1', organizations: [{ id: 'org 1', name: 'Example Customer' }], sites: [] })) };
});
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

import AccountDeletionRequestDetail from './AccountDeletionRequestDetail';
import { parseAuditHash } from '../audit/auditFilterParams';
import AiKillSwitch from './AiKillSwitch';
import LlmProviderCatalog from './LlmProviderCatalog';
import OrgConnectedAppsPage from './OrgConnectedAppsPage';
import ThirdPartyCatalog from './ThirdPartyCatalog';
import UserDevicesPage from './UserDevicesPage';
import {
  answer, blockedApp, catalogEntry, connectedApp, deletionRequest, deletionUrl, hold, killState, noContent, phone, provider, serve, pressRowAction, writesOf,
} from './adminPagesTestServer';

const settle = (answerIt: () => void) => act(async () => answerIt());
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const MAY_BE_OLD = 'This could not be refreshed. What is shown may be out of date.';

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  window.history.replaceState(null, '', '/');
});

describe('a late answer does not overwrite a newer one', () => {
  const stopAi = async () => {
    serve(fetchWithAuth, {}, () => answer({ data: { killed: true, epoch: 5 } }));
    render(<AiKillSwitch />);
    fireEvent.click(await screen.findByTestId('ai-kill-switch-toggle'));
    type(/^Reason/, 'Checked by hand');
    const reads = hold(fetchWithAuth, '/admin/ai-kill-state');
    fireEvent.click(screen.getByTestId('ai-kill-switch-refresh'));
    fireEvent.click(screen.getByTestId('ai-kill-switch-confirm-submit'));
    await waitFor(() => expect(reads).toHaveLength(2));
    return reads;
  };
  const stopped = { data: { ...killState, killed: true, epoch: 5 } };
  const badge = () => screen.queryByTestId('ai-kill-switch-status-badge');

  it('a stopped AI is not shown as active by an older read', async () => {
    const [older, newer] = await stopAi();
    await settle(() => newer!.answer(stopped));
    expect(badge()).toHaveTextContent('Unattended AI actions killed');
    await settle(() => older!.answer({ data: killState }));
    expect(badge()).toHaveTextContent('Unattended AI actions killed');
  });

  it('nor while the newer read is still under way', async () => {
    const [older, newer] = await stopAi();
    await settle(() => older!.answer({ data: killState }));
    expect(badge()).toBeNull();
    expect(screen.getByText('Loading kill switch state…')).toBeInTheDocument();
    await settle(() => newer!.answer(stopped));
    expect(badge()).toHaveTextContent('Unattended AI actions killed');
  });

  it('and its failure is not told', async () => {
    const [older, newer] = await stopAi();
    await settle(() => newer!.answer(stopped));
    await settle(() => older!.fail());
    expect(badge()).toHaveTextContent('Unattended AI actions killed');
    expect(screen.queryByText('Failed to fetch')).toBeNull();
  });

  const second = { ...provider, entryId: 'entry-2', slug: 'second', name: 'Second AI' };
  const delistSecond = async () => {
    serve(fetchWithAuth, { '/admin/llm-provider-catalog': [provider, second] });
    render(<LlmProviderCatalog />);
    fireEvent.click(await screen.findByTestId('llm-catalog-row-entry-2-delist'));
    const reads = hold(fetchWithAuth, '/admin/llm-provider-catalog');
    fireEvent.click(screen.getByTestId('llm-catalog-refresh'));
    fireEvent.click(screen.getByTestId('llm-catalog-delist-confirm'));
    await waitFor(() => expect(reads).toHaveLength(2));
    return reads;
  };
  const delisted = [provider, { ...second, status: 'delisted' }];

  it('a delisted provider is not shown as listed by an older read', async () => {
    const [older, newer] = await delistSecond();
    await settle(() => newer!.answer(delisted));
    expect(await screen.findByTestId('llm-catalog-row-entry-2-status')).toHaveTextContent('Delisted');
    await settle(() => older!.answer([provider, second]));
    expect(screen.getByTestId('llm-catalog-row-entry-2-status')).toHaveTextContent('Delisted');
  });

  it('nor while the newer read is still under way, and its failure is not told', async () => {
    const [older, newer] = await delistSecond();
    await settle(() => older!.fail());
    expect(screen.getByText('Loading catalog…')).toBeInTheDocument();
    expect(screen.queryByTestId('llm-catalog-error')).toBeNull();
    await settle(() => newer!.answer(delisted));
    expect(await screen.findByTestId('llm-catalog-row-entry-2-status')).toHaveTextContent('Delisted');
  });

  it('the models to map come from the newest read as well', async () => {
    serve(fetchWithAuth);
    const reads = hold(fetchWithAuth, '/admin/ai-models');
    render(<LlmProviderCatalog />);
    await waitFor(() => expect(reads).toHaveLength(1));
    fireEvent.click(screen.getByTestId('llm-catalog-refresh'));
    await waitFor(() => expect(reads).toHaveLength(2));
    await settle(() => reads[1]!.answer({ models: [{ modelId: 'model-new', lifecycle: 'available' }] }));
    await settle(() => reads[0]!.answer({ error: 'Too late' }, 500));
    expect(screen.queryByTestId('llm-catalog-models-error')).toBeNull();
    fireEvent.click(screen.getByTestId('llm-catalog-row-entry-1-add-revision'));
    expect(await screen.findByTestId('llm-catalog-modelmap-model-new')).toBeInTheDocument();
  });

  const phones = [phone, { ...phone, id: 'device/2', deviceId: 'install-2', model: 'Second Phone' }];
  const blocked = (p: typeof phone) => ({ ...p, status: 'blocked', blockedAt: '2026-12-01T10:00:00Z', blockedReason: 'Lost' });
  const blockOne = async (model: string) => {
    fireEvent.click(within(screen.getByText(model).closest('li')!).getByRole('button', { name: `Block this device: ${model}` }));
    type(/^Reason/, 'Lost');
    fireEvent.click(screen.getByTestId('user-device-block-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  };

  it.each([
    ['answers', (read: { answer: (b: unknown) => void }) => read.answer({ devices: [blocked(phones[0]!), phones[1]] })],
    ['fails', (read: { fail: () => void }) => read.fail()],
  ] as const)('a second phone that was blocked gets no Block action back when the older read %s', async (_how, late) => {
    serve(fetchWithAuth, { '/admin/users/user%2F1/mobile-devices': { devices: phones } }, noContent);
    render(<UserDevicesPage userId="user/1" />);
    await screen.findByText('Second Phone');
    const reads = hold(fetchWithAuth, '/admin/users/user%2F1/mobile-devices');
    await blockOne('Example Phone');
    await blockOne('Second Phone');
    await waitFor(() => expect(reads).toHaveLength(2));
    await settle(() => reads[1]!.answer({ devices: phones.map(blocked) }));
    await settle(() => late(reads[0]!));
    expect(screen.queryByRole('button', { name: /^Block this device/ })).toBeNull();
    expect(screen.getAllByText('Blocked', { selector: 'span' })).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('what a success proves is on the row at once, and stays when the read after it fails', () => {
  interface Case { title: string; page: () => React.ReactElement; url: string; before: unknown; after: unknown; written: () => Response; open: string; confirm: string; gone: string; shows: string; name: string }
  const apps = '/admin/orgs/org%201/oauth-clients';
  const CASES: Case[] = [
    {
      title: 'a blocked phone', page: () => <UserDevicesPage userId="user/1" />, url: '/admin/users/user%2F1/mobile-devices',
      before: { devices: [phone] }, after: { devices: [{ ...phone, status: 'blocked', blockedAt: '2026-12-01T10:00:00Z' }] }, written: noContent,
      open: 'Block this device: Example Phone', confirm: 'user-device-block-confirm', gone: 'Block this device: Example Phone', shows: 'Blocked', name: 'Example Phone',
    },
    {
      title: 'a blocked app', page: () => <OrgConnectedAppsPage />, url: apps, before: { clients: [connectedApp] }, after: { clients: [blockedApp] },
      written: () => answer({ blockedAt: '2026-12-01T10:00:00Z', blockedUntil: null }, 201),
      open: 'Block org-wide: Example App', confirm: 'connected-app-block-confirm', gone: 'Block org-wide: Example App', shows: 'Blocked', name: 'Example App',
    },
    {
      title: 'an unblocked app', page: () => <OrgConnectedAppsPage />, url: apps, before: { clients: [blockedApp] }, after: { clients: [connectedApp] }, written: noContent,
      open: 'Unblock: Example App', confirm: 'connected-app-unblock-confirm', gone: 'Unblock: Example App', shows: 'Allowed', name: 'Example App',
    },
  ];
  const run = async (c: Case) => {
    serve(fetchWithAuth, { [c.url]: c.before }, c.written);
    render(c.page());
    fireEvent.click(await screen.findByRole('button', { name: c.open }));
    if (screen.queryByLabelText(/^Reason/)) type(/^Reason/, 'Lost');
    const reads = hold(fetchWithAuth, c.url);
    fireEvent.click(screen.getByTestId(c.confirm));
    await waitFor(() => expect(reads).toHaveLength(1));
    return reads;
  };
  const expectProven = (c: Case) => {
    expect(screen.getByText(c.name)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: c.gone })).toBeNull();
    expect(screen.getByText(c.shows, { selector: 'span' })).toBeInTheDocument();
  };

  it.each(CASES.map((c) => [c.title, c] as const))('%s', async (_title, c) => {
    const reads = await run(c);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expectProven(c);

    await settle(() => reads[0]!.answer({ error: 'Down' }, 503));
    expectProven(c);
    expect(screen.getByRole('alert')).toHaveTextContent(MAY_BE_OLD);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(reads).toHaveLength(2));
    expectProven(c);
    await settle(() => reads[1]!.fail());
    expectProven(c);
    expect(screen.getByRole('alert')).toHaveTextContent(MAY_BE_OLD);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(reads).toHaveLength(3));
    await settle(() => reads[2]!.answer(c.after));
    expectProven(c);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(CASES.map((c) => [c.title, c] as const))('%s: a read that is refused takes the rows away', async (_title, c) => {
    const reads = await run(c);
    await settle(() => reads[0]!.answer({ error: 'No' }, 403));
    expect(screen.queryByText(c.name)).toBeNull();
    expect(screen.queryByText(MAY_BE_OLD)).toBeNull();
  });

  it('the reason that was typed is on the blocked phone', async () => {
    await run(CASES[0]!);
    expect(screen.getByText(/Lost/)).toBeInTheDocument();
  });
});

describe('the package catalog after a change', () => {
  const other = { ...catalogEntry, id: 'app-2', friendlyName: 'Second App', packageId: 'Second.App' };
  const open = async () => {
    let finish!: () => void;
    const reads = { '/third-party-catalog': { items: [catalogEntry, other], total: 7 }, '/third-party-catalog?limit=50&offset=0&search=second': { items: [other], total: 1 } };
    serve(fetchWithAuth, reads, () => new Promise((resolve) => { finish = () => resolve(answer({ success: true })); }));
    render(<ThirdPartyCatalog />);
    await screen.findByTestId('catalog-table-row-app-1');
    return () => settle(() => finish());
  };
  const search = async () => {
    act(() => { window.location.hash = '#q=second'; });
    await waitFor(() => expect(fetchWithAuth.mock.calls.at(-1)![0]).toBe('/third-party-catalog?limit=50&offset=0&search=second'));
    await waitFor(() => expect(screen.queryByTestId('catalog-table-row-app-1')).toBeNull());
  };
  const expectSearchShown = async () => {
    await waitFor(() => expect(screen.getByTestId('catalog-table-row-app-2')).toBeInTheDocument());
    expect(screen.queryByTestId('catalog-state-loading')).toBeNull();
    expect(fetchWithAuth.mock.calls.at(-1)![0]).toBe('/third-party-catalog?limit=50&offset=0&search=second');
  };

  it('a delete that ends after the search changed reads the search of now', async () => {
    const finish = await open();
    await pressRowAction('catalog', 'app-1', 'delete');
    fireEvent.click(screen.getByTestId('catalog-delete-confirm'));
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(1));
    await search();
    const before = fetchWithAuth.mock.calls.length;
    await finish();
    await waitFor(() => expect(fetchWithAuth.mock.calls.length).toBe(before + 1));
    await expectSearchShown();
  });

  it('so does a save', async () => {
    const finish = await open();
    await pressRowAction('catalog', 'app-1', 'edit');
    fireEvent.change(screen.getByTestId('catalog-editor-vendor'), { target: { value: 'Changed' } });
    fireEvent.click(screen.getByTestId('catalog-editor-submit'));
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(1));
    await search();
    const before = fetchWithAuth.mock.calls.length;
    await finish();
    await waitFor(() => expect(fetchWithAuth.mock.calls.length).toBe(before + 1));
    await expectSearchShown();
  });

  const deleteFirst = async () => {
    await pressRowAction('catalog', 'app-1', 'delete');
    fireEvent.click(screen.getByTestId('catalog-delete-confirm'));
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(1));
  };

  it('a deleted entry and the old total are gone when the read after it fails', async () => {
    const finish = await open();
    await deleteFirst();
    const reads = hold(fetchWithAuth, '/third-party-catalog');
    await finish();
    await waitFor(() => expect(reads).toHaveLength(1));
    await settle(() => reads[0]!.answer({ error: 'Down' }, 503));
    expect(await screen.findByTestId('catalog-stale')).toHaveTextContent(MAY_BE_OLD);
    expect(screen.queryByTestId('catalog-table-row-app-1')).toBeNull();
    expect(screen.getByTestId('catalog-table-row-app-2')).toBeInTheDocument();
    expect(screen.getByTestId('catalog-total')).toHaveTextContent(/^6$/);
  });

  it('an older read does not bring it back, and a failed read does not say that nothing is there', async () => {
    serve(fetchWithAuth);
    render(<ThirdPartyCatalog />);
    await pressRowAction('catalog', 'app-1', 'delete');
    const reads = hold(fetchWithAuth, '/third-party-catalog');
    fireEvent.click(screen.getByTestId('catalog-refresh'));
    fireEvent.click(screen.getByTestId('catalog-delete-confirm'));
    await waitFor(() => expect(reads).toHaveLength(2));
    await settle(() => reads[0]!.answer({ items: [catalogEntry], total: 1 }));
    await settle(() => reads[1]!.fail());
    expect(await screen.findByTestId('catalog-stale')).toHaveTextContent(MAY_BE_OLD);
    expect(screen.queryByTestId('catalog-table-row-app-1')).toBeNull();
    expect(screen.queryByTestId('catalog-empty')).toBeNull();
  });
});

describe('a deletion request that somebody else decided', () => {
  const decide = async (after: unknown, refusal = answer({ error: 'Request is already processing' }, 409)) => {
    serve(fetchWithAuth, {}, () => refusal);
    render(<AccountDeletionRequestDetail requestId="req/1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve and queue for processing' }));
    type(/^Type the user's email/, 'person@example.com');
    const reads = hold(fetchWithAuth, deletionUrl);
    fireEvent.click(screen.getByTestId('deletion-request-decision-confirm'));
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(1));
    if (after !== undefined) {
      await waitFor(() => expect(reads).toHaveLength(1));
      // Until it is known how the request stands, the decision cannot be sent again.
      expect(screen.getByTestId('deletion-request-decision-confirm')).toHaveAttribute('aria-disabled', 'true');
      await settle(() => (after === 404 ? reads[0]!.answer({ error: 'Request not found' }, 404) : after === 'down' ? reads[0]!.fail() : reads[0]!.answer(after)));
    }
    return reads;
  };
  const windowGone = () => waitFor(() => expect(screen.queryByTestId('deletion-request-decision-dialog')).toBeNull());

  it.each([['processing', 'Processing'], ['cancelled', 'Cancelled']])('closes the window, says so and shows it as %s', async (status, label) => {
    await decide({ ...deletionRequest, status, processedAt: '2026-12-02T10:00:00Z' });
    await windowGone();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: `Your decision was not saved: this request no longer waits for one. Status: ${label}.` });
    expect(screen.queryByRole('button', { name: 'Approve and queue for processing' })).toBeNull();
    expect(writesOf(fetchWithAuth)).toHaveLength(1);
  });

  it('closes the window when the request is gone', async () => {
    await decide(404, answer({ error: 'Request not found' }, 404));
    await windowGone();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: 'Your decision was not saved: this request no longer exists.' });
  });

  it.each([['still waits', deletionRequest], ['cannot be read', 'down']])('keeps the window with the reason when the request %s', async (_how, after) => {
    await decide(after);
    expect(await within(screen.getByTestId('deletion-request-decision-dialog')).findByRole('alert')).toHaveTextContent('Request is already processing');
    expect(screen.getByLabelText(/^Type the user's email/)).toHaveValue('person@example.com');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('a decision that was saved says only that', async () => {
    await decide(undefined, answer({ ...deletionRequest, status: 'processing' }));
    await windowGone();
    expect(showToast.mock.calls).toEqual([[{ type: 'success', message: 'Request approved and queued for processing.' }]]);
  });

  it('a second factor that is asked for reads nothing again and keeps the window', async () => {
    const reads = await decide(undefined, answer({ error: 'MFA required' }, 403));
    expect(await within(screen.getByTestId('deletion-request-decision-dialog')).findByRole('alert')).toHaveTextContent('MFA required');
    expect(reads).toHaveLength(0);
    fireEvent.click(screen.getByTestId('deletion-request-decision-confirm'));
    await waitFor(() => expect(writesOf(fetchWithAuth)).toHaveLength(2));
  });
});

it('the verification window names the provider, the revision and the endpoint it checks', async () => {
  const first = provider.revisions[0]!;
  serve(fetchWithAuth, { '/admin/llm-provider-catalog': [{ ...provider, revisions: [first, { ...first, revisionId: 'rev-2', revision: 2, baseUrl: 'https://second.example.com' }] }] });
  render(<LlmProviderCatalog />);
  fireEvent.click(await screen.findByTestId('llm-catalog-row-entry-1-toggle'));
  fireEvent.click(screen.getByTestId('llm-catalog-revision-rev-2-model-a-verify'));
  const facts = [...(await screen.findByTestId('llm-catalog-verify-modal')).querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
  expect(facts).toEqual([['Name', 'Example AI'], ['Revision', '2'], ['Base URL', 'https://second.example.com']]);
});

it("the page of a person's phones opens that person's audit events, not the whole log", async () => {
  serve(fetchWithAuth, { '/admin/users/user%2F1/mobile-devices': { devices: [phone] } }, noContent);
  render(<UserDevicesPage userId="user/1" />);
  const href = (await screen.findByRole('link', { name: "See this person's audit events" })).getAttribute('href')!;
  const [path, hash] = href.split('#');
  expect(path).toBe('/audit');
  expect(parseAuditHash(hash!)).toMatchObject({ filters: { userId: 'user/1', datePreset: 'any' }, page: 1 });
});
