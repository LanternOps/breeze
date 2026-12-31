import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '../../lib/i18n';

import OrgEventLogSettings from './OrgEventLogSettings';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

// The header switcher sits on a DIFFERENT org than the one the settings page
// is editing (`/settings/organizations/<orgId>`): nothing here may read it.
const { SWITCHER_ORG, PAGE_ORG } = vi.hoisted(() => ({
  SWITCHER_ORG: 'org-switcher',
  PAGE_ORG: 'org-1',
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: () => ({ currentOrgId: SWITCHER_ORG }),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const SAVED_PLACEHOLDER = () => i18n.t('settings:orgEventLogSettings.authentication.savedSecretPlaceholder');

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: vi.fn().mockResolvedValue(body) } as unknown as Response;
}

function loadWith(logForwarding: Record<string, unknown>) {
  fetchMock.mockImplementation(async (_url, init) => {
    if (init?.method === 'PATCH') {
      return jsonResponse({ success: true, settings: { logForwarding } });
    }
    return jsonResponse({ settings: { logForwarding } });
  });
}

function patchBody(): Record<string, unknown> {
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH');
  expect(call).toBeDefined();
  return JSON.parse(String(call![1]!.body));
}

describe('OrgEventLogSettings: saved credentials', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('shows a saved API key as a placeholder instead of putting the marker in the field', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', elasticsearchApiKey: '********', indexPrefix: 'breeze-logs' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);

    const input = await screen.findByPlaceholderText(SAVED_PLACEHOLDER());
    expect(input).toHaveValue('');
    expect(screen.queryByDisplayValue('********')).toBeNull();
  });

  it('keeps the saved API key when the field is left untouched', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', elasticsearchApiKey: '********', indexPrefix: 'breeze-logs' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    await screen.findByPlaceholderText(SAVED_PLACEHOLDER());

    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(patchBody().elasticsearchApiKey).toBe('********'));
  });

  it('replaces the saved API key with a typed value', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', elasticsearchApiKey: '********', indexPrefix: 'breeze-logs' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    const input = await screen.findByPlaceholderText(SAVED_PLACEHOLDER());

    fireEvent.change(input, { target: { value: 'new-typed-key' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(patchBody().elasticsearchApiKey).toBe('new-typed-key'));
  });

  it('keeps a key typed while the save runs', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', elasticsearchApiKey: '********', indexPrefix: 'breeze-logs' });
    const onSaving = vi.fn();
    const onSaved = vi.fn();
    render(<OrgEventLogSettings orgId={PAGE_ORG} onSaving={onSaving} onSaved={onSaved} />);
    const input = await screen.findByPlaceholderText(SAVED_PLACEHOLDER());
    fireEvent.change(input, { target: { value: 'first' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(onSaving).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: 'second' } });
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(input).toHaveValue('second');
  });

  it('keeps a saved basic-auth password when left untouched', async () => {
    loadWith({
      enabled: true,
      elasticsearchUrl: 'https://es.test:9200',
      elasticsearchUsername: 'svc',
      elasticsearchPassword: '********',
      indexPrefix: 'breeze-logs',
    });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    const input = await screen.findByPlaceholderText(SAVED_PLACEHOLDER());
    expect(input).toHaveValue('');

    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => {
      const body = patchBody();
      expect(body.elasticsearchUsername).toBe('svc');
      expect(body.elasticsearchPassword).toBe('********');
    });
  });

  it('uses the ordinary placeholder when nothing is saved', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', indexPrefix: 'breeze-logs' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);

    await screen.findByPlaceholderText(i18n.t('settings:orgEventLogSettings.authentication.apiKeyPlaceholder'));
    expect(screen.queryByPlaceholderText(SAVED_PLACEHOLDER())).toBeNull();
  });
});

// Pre-release sweep (v0.118.2 → main): on `/settings/organizations/<B>#event-logs`
// with the header switcher on org A, the tab loaded and SAVED org A's log
// forwarding while the page named org B.
describe('OrgEventLogSettings: org scoping', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', indexPrefix: 'breeze-logs' });
  });

  it('loads and saves the org it is given, never the header switcher org', async () => {
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    await screen.findByDisplayValue('https://es.test:9200');

    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));

    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual([
      `/agents/org/${PAGE_ORG}/settings/log-forwarding`,
      `/agents/org/${PAGE_ORG}/settings/log-forwarding`,
    ]);
    expect(urls.some((u) => u.includes(SWITCHER_ORG))).toBe(false);
  });

  // The page re-posts the whole settings blob on its section saves, so it must
  // hear about this own-route write or its next save reverts it.
  it('reports a successful save to the page, and a failed one not at all', async () => {
    const onSaved = vi.fn();
    const { unmount } = render(<OrgEventLogSettings orgId={PAGE_ORG} onSaved={onSaved} />);
    await screen.findByDisplayValue('https://es.test:9200');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    unmount();

    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'PATCH'
        ? ({ ok: false, status: 400, json: vi.fn().mockResolvedValue({ error: 'nope' }) } as unknown as Response)
        : jsonResponse({ settings: { logForwarding: { enabled: true, elasticsearchUrl: 'https://es.test:9200' } } }),
    );
    const onFailedSave = vi.fn();
    render(<OrgEventLogSettings orgId={PAGE_ORG} onSaved={onFailedSave} />);
    await screen.findByDisplayValue('https://es.test:9200');
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await screen.findByText('nope');
    expect(onFailedSave).not.toHaveBeenCalled();
  });
});

describe('OrgEventLogSettings: settings that were not read', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('shows the error with Retry and no form, and Retry brings the stored values', async () => {
    let failing = true;
    fetchMock.mockImplementation(async () =>
      failing
        ? ({ ok: false, status: 500, json: vi.fn().mockResolvedValue({ error: 'Boom' }) } as unknown as Response)
        : jsonResponse({ settings: { logForwarding: { enabled: true, elasticsearchUrl: 'https://es.test:9200', indexPrefix: 'acme' } } }));
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);

    expect(await screen.findByTestId('org-log-forwarding-load-error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();

    failing = false;
    fireEvent.click(screen.getByTestId('org-log-forwarding-load-error-retry'));
    expect(await screen.findByDisplayValue('https://es.test:9200')).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.queryByTestId('org-log-forwarding-load-error')).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('counts an answer without the settings as not read', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    expect(await screen.findByTestId('org-log-forwarding-load-error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
  });

  it('a failed save keeps the form and what was typed', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', indexPrefix: 'breeze-logs' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    fireEvent.change(await screen.findByDisplayValue('https://es.test:9200'), { target: { value: 'https://new.test:9200' } });
    fetchMock.mockResolvedValue({ ok: false, status: 500, json: vi.fn().mockResolvedValue({}) } as unknown as Response);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(await screen.findByText('Failed to save log forwarding settings')).toBeInTheDocument();
    expect(screen.getByDisplayValue('https://new.test:9200')).toBeInTheDocument();
    expect(screen.queryByTestId('org-log-forwarding-load-error')).toBeNull();
  });
});

describe('OrgEventLogSettings: tells the page what is unsaved', () => {
  it('a value that is put back is not unsaved; a typed key is, until it is saved', async () => {
    fetchMock.mockReset();
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', elasticsearchApiKey: '********' });
    const onDirty = vi.fn();
    render(<OrgEventLogSettings orgId={PAGE_ORG} onDirty={onDirty} />);
    const url = await screen.findByDisplayValue('https://es.test:9200');
    expect(onDirty).not.toHaveBeenCalled();
    fireEvent.change(url, { target: { value: 'https://other.test' } });
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.change(url, { target: { value: 'https://es.test:9200' } });
    expect(onDirty).toHaveBeenLastCalledWith(false);

    fireEvent.change(screen.getByPlaceholderText(SAVED_PLACEHOLDER()), { target: { value: 'typed-key' } });
    expect(onDirty).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    await waitFor(() => expect(onDirty).toHaveBeenLastCalledWith(false));
  });
});
