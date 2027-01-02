/**
 * What each action of the admin pages sends: address, method, headers and body,
 * to the letter. Written against the pages before their windows changed.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('../../stores/orgStore', () => {
  const state = { currentOrgId: 'org 1', organizations: [{ id: 'org 1', name: 'Example Customer' }], sites: [] };
  const useOrgStore = Object.assign((select: (s: typeof state) => unknown) => select(state), {
    getState: () => state,
    subscribe: () => () => {},
  });
  return { useOrgStore };
});
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (...args: unknown[]) => showToast(...args) }));

import AccountDeletionRequestDetail from './AccountDeletionRequestDetail';
import AiKillSwitch from './AiKillSwitch';
import LlmProviderCatalog from './LlmProviderCatalog';
import OrgConnectedAppsPage from './OrgConnectedAppsPage';
import ThirdPartyCatalog from './ThirdPartyCatalog';
import TrustQueue from './TrustQueue';
import UserDevicesPage from './UserDevicesPage';
import { adminRow, adminRowAction } from './adminListTestKit';
import {
  answer, blockedApp, connectedApp, deletionRequest, deletionUrl, killState, listRow, noContent, partner, phone, price, pressRowAction, serve, writesOf,
} from './adminPagesTestServer';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

const server = (over: Record<string, unknown> = {}, written?: () => Response) => serve(fetchWithAuth, over, written);
const writes = () => writesOf(fetchWithAuth);
/** The one write, and nothing else in its options. */
async function sent(url: string, init: { method: string; headers?: Record<string, string>; body?: unknown }) {
  await waitFor(() => expect(writes()).toHaveLength(1));
  const [[sentUrl, sentInit]] = writes() as [[string, RequestInit]];
  expect(sentUrl).toBe(url);
  expect({ ...sentInit, ...('body' in sentInit ? { body: JSON.parse(String(sentInit.body)) } : {}) }).toEqual(init);
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const clickId = (id: string) => fireEvent.click(screen.getByTestId(id));
const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
/** Says yes in the page's question; nothing was sent before. */
async function sayYes(testId: string) {
  const yes = await screen.findByTestId(testId);
  expect(writes()).toEqual([]);
  fireEvent.click(yes);
}

beforeEach(() => {
  fetchWithAuth.mockReset();
  showToast.mockReset();
  window.location.hash = '';
  vi.spyOn(window, 'confirm').mockImplementation(() => { throw new Error('A browser window asked'); });
  vi.spyOn(window, 'prompt').mockImplementation(() => { throw new Error('A browser window asked'); });
});
afterEach(() => vi.restoreAllMocks());

describe('account deletion request', () => {
  const url = deletionUrl;
  const open = async () => {
    server({}, () => answer({ ...deletionRequest, status: 'processing' }));
    render(<AccountDeletionRequestDetail requestId="req/1" />);
    await screen.findByText('Leaving');
    expect(fetchWithAuth.mock.calls[0]![0]).toBe(url);
  };

  it('approve without a note sends the action alone', async () => {
    await open();
    click('Approve and queue for processing');
    type(screen.getByLabelText("Type the user's email to confirm"), ' person@example.com ');
    click('Approve');
    await sent(`${url}/process`, { method: 'POST', body: { action: 'approve' } });
  });

  it('approve with a note sends the note trimmed', async () => {
    await open();
    click('Approve and queue for processing');
    type(screen.getByLabelText("Type the user's email to confirm"), 'person@example.com');
    type(screen.getByLabelText(/^Note/), '  checked  ');
    click('Approve');
    await sent(`${url}/process`, { method: 'POST', body: { action: 'approve', adminNote: 'checked' } });
  });

  it('reject sends the note, and nothing before there is one', async () => {
    await open();
    click('More actions');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reject' }));
    type(screen.getByLabelText("Type the user's email to confirm"), 'person@example.com');
    click('Reject');
    expect(writes()).toEqual([]);
    type(screen.getByLabelText(/^Note/), ' still needed ');
    click('Reject');
    await sent(`${url}/process`, { method: 'POST', body: { action: 'reject', adminNote: 'still needed' } });
  });

  it('nothing is sent until the email matches', async () => {
    await open();
    click('Approve and queue for processing');
    type(screen.getByLabelText("Type the user's email to confirm"), 'someone@example.com');
    click('Approve');
    expect(writes()).toEqual([]);
  });
});

describe('AI kill switch', () => {
  it.each([[false, true], [true, false]])('from killed %s it asks for killed %s with the trimmed reason', async (killed, next) => {
    server({ '/admin/ai-kill-state': { data: { ...killState, killed } } }, () => answer({ data: { killed: next, epoch: 5 } }));
    render(<AiKillSwitch />);
    fireEvent.click(await screen.findByTestId('ai-kill-switch-toggle'));
    type(await screen.findByTestId('ai-kill-switch-confirm-reason'), '  incident 12  ');
    clickId('ai-kill-switch-confirm-submit');
    await sent('/admin/ai-kill-state', { method: 'POST', body: { killed: next, reason: 'incident 12' } });
  });
});

describe('LLM provider catalog', () => {
  const open = async (written?: () => Response) => {
    server({}, written);
    render(<LlmProviderCatalog />);
    await screen.findAllByText('Example AI');
  };

  it('delist', async () => {
    await open();
    clickId('llm-catalog-row-entry-1-delist');
    await sayYes('llm-catalog-delist-confirm');
    await sent('/admin/llm-provider-catalog/entry-1/status', { method: 'PATCH', body: { status: 'delisted' } });
  });

  it('a new revision', async () => {
    await open();
    clickId('llm-catalog-row-entry-1-add-revision');
    type(await screen.findByTestId('llm-catalog-revision-baseurl'), ' https://new.example.com ');
    fireEvent.change(screen.getByTestId('llm-catalog-revision-authmode'), { target: { value: 'bearer' } });
    type(screen.getByTestId('llm-catalog-revision-datanote'), ' kept for a day ');
    clickId('llm-catalog-modelmap-model-a-included');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-providermodel'), ' vendor/model ');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-input'), '1');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-output'), '2');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-cacheread'), '3');
    type(screen.getByTestId('llm-catalog-modelmap-model-a-cachewrite'), '4');
    clickId('llm-catalog-revision-submit');
    await sent('/admin/llm-provider-catalog/entry-1/revisions', {
      method: 'POST',
      body: { baseUrl: 'https://new.example.com', authMode: 'bearer', modelMap: { 'model-a': price }, dataNote: 'kept for a day' },
    });
  });

  it('a verification with the key typed for it', async () => {
    await open(() => answer({ passed: true, steps: [] }));
    clickId('llm-catalog-row-entry-1-toggle');
    fireEvent.click(await screen.findByTestId('llm-catalog-revision-rev-1-model-a-verify'));
    type(await screen.findByTestId('llm-catalog-verify-apikey'), ' typed-key ');
    clickId('llm-catalog-verify-submit');
    await sent('/admin/llm-provider-catalog/revisions/rev-1/verify', { method: 'POST', body: { modelId: 'model-a', apiKey: 'typed-key' } });
  });
});

describe('connected apps of an organization', () => {
  const url = '/admin/orgs/org%201/oauth-clients';
  const open = async (over: Record<string, unknown> = {}) => {
    server(over, noContent);
    render(<OrgConnectedAppsPage />);
    await screen.findByText('Example App');
    expect(fetchWithAuth.mock.calls[0]).toEqual([url]);
  };

  it('block sends the trimmed reason', async () => {
    await open();
    click('Block org-wide: Example App');
    type(screen.getByLabelText(/^Reason/), '  vendor review  ');
    click('Block org-wide');
    await sent(`${url}/client%2F1/block-globally`, { method: 'POST', body: { reason: 'vendor review' } });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });

  it('unblock sends no body', async () => {
    await open({ [url]: { clients: [blockedApp] } });
    click('Unblock: Example App');
    click('Unblock');
    await sent(`${url}/client%2F1/unblock-globally`, { method: 'POST' });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });
});

describe('a button in a row says what it acts on', () => {
  const names = (start: RegExp) => screen.getAllByRole('button', { name: start }).map((b) => b.getAttribute('aria-label') ?? b.textContent);

  it('the app, and its id where two have one name', async () => {
    const apps = [connectedApp, { ...connectedApp, clientId: 'client/2' }, { ...blockedApp, clientId: 'client/3', displayName: 'Other App' }];
    server({ '/admin/orgs/org%201/oauth-clients': { clients: apps } });
    render(<OrgConnectedAppsPage />);
    await screen.findByText('Other App');
    expect(names(/^(Block|Unblock)/)).toEqual([
      'Block org-wide: Example App (client/1)', 'Block org-wide: Example App (client/2)', 'Unblock: Other App',
    ]);
  });

  it('the phone, and its install ID where two are of one model', async () => {
    const phones = [phone, { ...phone, id: 'device/2', deviceId: 'install-2' }, { ...phone, id: 'device/3', deviceId: 'install-3', model: 'Other Phone' }];
    server({ '/admin/users/user%2F1/mobile-devices': { devices: phones } });
    render(<UserDevicesPage userId="user/1" />);
    await screen.findByText('Other Phone');
    expect(names(/^Block/)).toEqual([
      'Block this device: Example Phone (install-1)', 'Block this device: Example Phone (install-2)', 'Block this device: Other Phone',
    ]);
  });
});

describe('devices of a user', () => {
  it('block sends the trimmed reason', async () => {
    server({}, noContent);
    render(<UserDevicesPage userId="user/1" />);
    await screen.findByText('Example Phone');
    expect(fetchWithAuth.mock.calls).toEqual([['/admin/users/user%2F1/mobile-devices'], ['/users/user%2F1']]);
    click('Block this device: Example Phone');
    type(screen.getByLabelText(/^Reason/), '  lost phone  ');
    click('Block device');
    await sent('/admin/users/user%2F1/mobile-devices/device%2F1/block', { method: 'POST', body: { reason: 'lost phone' } });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
  });
});

describe('third-party catalog', () => {
  const open = async () => {
    server();
    render(<ThirdPartyCatalog />);
    await listRow('catalog', 'app-1');
  };
  const press = (action: string) => pressRowAction('catalog', 'app-1', action);
  const reads = () => fetchWithAuth.mock.calls.map(([url]) => url);

  it('reads the list, a search and the tested entries', async () => {
    await open();
    expect(reads()).toEqual(['/third-party-catalog?limit=50&offset=0']);
    type(screen.getByTestId('catalog-search'), ' fire fox ');
    await waitFor(() => expect(reads().at(-1)).toBe('/third-party-catalog?limit=50&offset=0&search=fire+fox'));
    clickId('catalog-filter-tested');
    await waitFor(() => expect(reads().at(-1)).toBe('/third-party-catalog?limit=50&offset=0&search=fire+fox&breezeTested=true'));
  });

  it('delete', async () => {
    await open();
    await press('delete');
    await sayYes('catalog-delete-confirm');
    await sent('/third-party-catalog/app-1', { method: 'DELETE' });
  });

  it('a test of the version that was typed', async () => {
    await open();
    await press('retest');
    type(screen.getByTestId('catalog-test-version'), ' 2.0 ');
    expect(writes()).toEqual([]);
    clickId('catalog-test-submit');
    await sent('/third-party-catalog/app-1/test', { method: 'POST', headers: JSON_HEADERS, body: { version: '2.0' } });
  });

  it('a new entry, empty texts as null', async () => {
    await open();
    clickId('catalog-add-button');
    type(screen.getByTestId('catalog-editor-packageId'), ' New.App ');
    type(screen.getByTestId('catalog-editor-vendor'), ' New ');
    type(screen.getByTestId('catalog-editor-friendlyName'), ' New App ');
    clickId('catalog-editor-submit');
    await sent('/third-party-catalog', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: { source: 'third_party', packageId: 'New.App', vendor: 'New', friendlyName: 'New App', defaultSeverity: 'unknown', breezeTested: false, notes: null, homepageUrl: null, osvEcosystem: null },
    });
  });

  it('a changed entry, whole', async () => {
    await open();
    await press('edit');
    type(screen.getByTestId('catalog-editor-severity'), 'critical');
    clickId('catalog-editor-tested');
    clickId('catalog-editor-submit');
    await sent('/third-party-catalog/app-1', {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: { source: 'third_party', packageId: 'Example.App', vendor: 'Example', friendlyName: 'Example App', defaultSeverity: 'critical', breezeTested: false, notes: 'Note', homepageUrl: 'https://example.com', osvEcosystem: null },
    });
  });
});

describe('partner trust queue', () => {
  const press = async (name: string) => fireEvent.click(adminRowAction(await adminRow('Example MSP'), name)!);
  const open = async (over: Partial<typeof partner> = {}) => {
    server({ '/admin/trust/queue': { partners: [{ ...partner, ...over }], nextCursor: null } }, () => answer({ success: true, trustState: 'trusted' }));
    render(<TrustQueue />);
    await adminRow('Example MSP');
  };
  /** Opens the window of the action and fills it in. */
  const answerWith = async (action: string, reason: string, email?: string) => {
    await press(action);
    type(await screen.findByTestId('trust-queue-action-reason'), reason);
    if (email !== undefined) type(screen.getByTestId('trust-queue-action-email'), email);
    expect(writes()).toEqual([]);
    clickId('trust-queue-action-confirm');
  };

  it('approve of a restricted partner sends the reason as typed, and the override', async () => {
    await open();
    await answerWith('Approve', ' looked at it ');
    await sayYes('trust-queue-override-confirm');
    await sent('/admin/partners/partner%2F1/trust/promote', { method: 'POST', headers: JSON_HEADERS, body: { reason: ' looked at it ', override: true } });
  });

  it('approve of another partner sends no override', async () => {
    await open({ trustState: 'probation' });
    await answerWith('Approve', 'looked at it');
    await sent('/admin/partners/partner%2F1/trust/promote', { method: 'POST', headers: JSON_HEADERS, body: { reason: 'looked at it' } });
  });

  it('restrict', async () => {
    await open();
    await answerWith('Restrict', 'needs a look');
    await sent('/admin/partners/partner%2F1/trust/restrict', { method: 'POST', headers: JSON_HEADERS, body: { reason: 'needs a look' } });
  });

  it('suspend sends the reason and the email of the admin, both as typed', async () => {
    await open();
    await answerWith('Suspend', ' confirmed by hand ', ' Admin@example.com ');
    await sent('/admin/partners/partner%2F1/suspend-for-abuse', { method: 'POST', headers: JSON_HEADERS, body: { reason: ' confirmed by hand ', confirmEmail: ' Admin@example.com ' } });
  });

  it('restore names every flag of the restriction', async () => {
    await open();
    await press('Restore');
    await sayYes('trust-queue-restore-confirm');
    await sent('/admin/partners/partner%2F1/trust/fraud-flag-restore', { method: 'POST', headers: JSON_HEADERS, body: { flagIds: ['f1', 'f2'] } });
  });
});
