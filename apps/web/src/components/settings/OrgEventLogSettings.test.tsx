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
    expect(await screen.findByText('Failed to save event log settings')).toBeInTheDocument();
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

describe('OrgEventLogSettings: the partner forwards the logs', () => {
  const ALL = ['enabled', 'elasticsearchUrl', 'elasticsearchApiKey', 'elasticsearchUsername', 'elasticsearchPassword', 'indexPrefix'];
  const lock = (...fields: string[]) => fields.map((field) => `eventLogs.${field}`);
  const PARTNER = { enabled: true, elasticsearchUrl: 'https://partner.test:9200', elasticsearchApiKey: '********', indexPrefix: 'msp-logs' };

  beforeEach(() => {
    fetchMock.mockReset();
    loadWith({ enabled: false });
  });

  it('shows forwarding as on, with the destination that is used and where it is set', async () => {
    render(<OrgEventLogSettings orgId={PAGE_ORG} locked={lock('enabled', 'elasticsearchUrl', 'elasticsearchApiKey', 'indexPrefix')} effective={PARTNER} canOpenPartnerSettings />);
    expect(await screen.findByRole('checkbox', { name: /Forward event logs/ })).toBeChecked();
    expect(screen.getByDisplayValue('https://partner.test:9200')).toBeDisabled();
    expect(screen.getByDisplayValue('msp-logs')).toBeDisabled();
    expect(screen.getByPlaceholderText('Saved in Partner settings')).toBeDisabled();
    expect(screen.getByTestId('org-event-logs-partner-note')).toHaveTextContent(/go to the destination set in Partner settings/);
    expect(screen.getByRole('link', { name: 'Open Event Logs in Partner settings' })).toHaveAttribute('href', '/settings/partner#event-logs');
    expect(screen.queryByText(/Turn on forwarding above/)).toBeNull();
    // A shared destination keeps the indices of the organizations apart.
    expect(screen.getByText(`Logs are written to indices named msp-logs-org-${PAGE_ORG}-YYYY.MM.DD.`)).toBeInTheDocument();
  });

  it('shows an error with Retry, not the own destination, when it is not known what the partner set', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://own.test:9200' });
    const retry = vi.fn();
    render(<OrgEventLogSettings orgId={PAGE_ORG} locked={[]} partnerUnread onRetryPartner={retry} />);
    expect(await screen.findByTestId('org-event-logs-partner-error')).toHaveTextContent('whether your partner forwards the event logs');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByDisplayValue('https://own.test:9200')).toBeNull();
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
    fireEvent.click(screen.getByTestId('org-event-logs-partner-error-retry'));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it('waits while it is being read what the partner set', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://own.test:9200' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} locked={[]} partnerUnread partnerLoading />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(await screen.findByTestId('org-event-logs-partner-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('org-event-logs-partner-error')).toBeNull();
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull();
  });

  it('tells a person of the organization only that the provider forwards the logs', async () => {
    const { container } = render(<OrgEventLogSettings orgId={PAGE_ORG} locked={lock(...ALL)} effective={{ ...PARTNER, elasticsearchUsername: 'msp-writer' }} />);
    expect(await screen.findByTestId('org-event-logs-provider-note')).toHaveTextContent(
      'Your service provider forwards the event logs of this organization. There is nothing to set here.',
    );
    for (const control of ['button', 'textbox', 'checkbox', 'radio', 'link']) expect(screen.queryAllByRole(control)).toEqual([]);
    expect(container.innerHTML).not.toMatch(/partner\.test|msp-logs|msp-writer|Partner settings|Username|API Key/);
  });

  it('offers nothing to change or save, also when the partner left some fields empty', async () => {
    const onDirty = vi.fn();
    render(<OrgEventLogSettings orgId={PAGE_ORG} locked={lock('enabled', 'elasticsearchUrl')} effective={{ enabled: true, elasticsearchUrl: 'https://partner.test:9200' }} canOpenPartnerSettings onDirty={onDirty} />);
    await screen.findByDisplayValue('https://partner.test:9200');
    expect(screen.getByRole('button', { name: /save/i })).toBeDisabled();
    for (const control of [...screen.getAllByRole('textbox'), ...screen.getAllByRole('radio'), screen.getByRole('checkbox')]) expect(control).toBeDisabled();
    expect(screen.getByPlaceholderText('Not set')).toBeInTheDocument();
    expect(onDirty).not.toHaveBeenCalled();
  });

  it('shows the user name of a partner destination with basic authentication', async () => {
    render(<OrgEventLogSettings orgId={PAGE_ORG} locked={lock(...ALL)} effective={{ enabled: true, elasticsearchUrl: 'https://partner.test:9200', elasticsearchUsername: 'msp-writer', elasticsearchPassword: '********' }} canOpenPartnerSettings />);
    expect(await screen.findByDisplayValue('msp-writer')).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'Username / Password' })).toBeChecked();
    expect(screen.getByPlaceholderText('Saved in Partner settings')).toBeDisabled();
  });

  it('never shows the destination of the organization as the one in force', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://own.test:9200', elasticsearchUsername: 'own', elasticsearchPassword: '********', indexPrefix: 'own-logs' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} locked={lock('enabled', 'elasticsearchUrl', 'elasticsearchApiKey')} effective={{ enabled: true, elasticsearchUrl: 'https://partner.test:9200', elasticsearchApiKey: '********' }} canOpenPartnerSettings />);
    await screen.findByDisplayValue('https://partner.test:9200');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    for (const own of ['https://own.test:9200', 'own', 'own-logs']) expect(screen.queryByDisplayValue(own)).toBeNull();
  });

});

describe('one name for event logs', () => {
  it('is the name of the tab, in the title, the menu and the partner settings', async () => {
    const en = (await import('../../locales/en/settings.json')).default;
    expect(en.orgEventLogSettings.title).toBe(en.orgSettingsPage.nav.eventLogs);
    expect(en.orgEventLogSettings.title).toBe(en.partnerSettingsPage.tabs.eventLogs.label);
    expect(JSON.stringify([en.orgEventLogSettings.toasts, en.orgEventLogSettings.errors, en.orgEventLogSettings.enable, en.partnerEventLogs])).not.toMatch(/log forwarding|log shipping|ship event logs/i);
    expect(en.orgSettingsPage.nav.eventLogsDescription).not.toMatch(/retention/i);
  });

  it('and is the same in every language', () => {
    const files = import.meta.glob<{ default: { orgEventLogSettings: { title: string }; orgSettingsPage: { nav: { eventLogs: string } }; partnerSettingsPage: { tabs: { eventLogs: { label: string } } } } }>('../../locales/*/settings.json', { eager: true });
    expect(Object.keys(files)).toHaveLength(8);
    for (const [file, { default: texts }] of Object.entries(files)) {
      expect(new Set([texts.orgEventLogSettings.title, texts.orgSettingsPage.nav.eventLogs, texts.partnerSettingsPage.tabs.eventLogs.label]).size, file).toBe(1);
    }
  });
});

describe('OrgEventLogSettings: every field has its label', () => {
  beforeEach(() => { fetchMock.mockReset(); });

  it('the connection and the API key', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://logs.example.com:9200', elasticsearchApiKey: '********', indexPrefix: 'acme' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    const url = await screen.findByRole('textbox', { name: 'Log endpoint URL' });
    expect(url).toHaveValue('https://logs.example.com:9200');
    expect(url).toHaveAccessibleDescription(/^Base URL of an Elasticsearch/);
    const prefix = screen.getByRole('textbox', { name: 'Index prefix' });
    expect(prefix).toHaveValue('acme');
    expect(prefix).toHaveAccessibleDescription(/acme-YYYY\.MM\.DD/);
    const key = screen.getByLabelText('API Key', { selector: 'input[type="password"]' });
    expect(key).toHaveAttribute('placeholder', SAVED_PLACEHOLDER());
    expect(screen.getByRole('radiogroup', { name: 'Authentication' })).toContainElement(screen.getByRole('radio', { name: 'API Key' }));
  });

  it('the user name and the password', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://logs.example.com:9200', elasticsearchUsername: 'writer', elasticsearchPassword: '********', indexPrefix: 'acme' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    expect(await screen.findByRole('textbox', { name: 'Username' })).toHaveValue('writer');
    expect(screen.getByLabelText('Password')).toHaveAttribute('type', 'password');
  });
});

describe('OrgEventLogSettings: Save and the keyboard', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('keeps the focus while it saves, sends once, and has the failure read out', async () => {
    let answer!: (r: Response) => void;
    fetchMock.mockImplementation((_url, init) => (init?.method === 'PATCH'
      ? new Promise<Response>((resolve) => { answer = resolve; })
      : Promise.resolve(jsonResponse({ settings: { logForwarding: { enabled: true, elasticsearchUrl: 'https://es.example.com:9200', indexPrefix: 'breeze-logs' } } }))));
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    const save = await screen.findByRole('button', { name: /save/i });
    expect(save).not.toHaveAttribute('aria-disabled');
    save.focus();
    fireEvent.click(save);
    expect(save).toHaveTextContent('Saving');
    expect(save).toHaveAttribute('aria-disabled', 'true');
    expect(save).toHaveFocus();
    fireEvent.click(save);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);

    answer({ ok: false, status: 400, json: async () => ({ error: 'The address is not allowed' }) } as unknown as Response);
    expect(await screen.findByRole('alert')).toHaveTextContent('The address is not allowed');
    expect(save).toHaveFocus();
    expect(save).not.toHaveAttribute('aria-disabled');
  });
});

describe('OrgEventLogSettings: a lost connection', () => {
  const lost = () => Promise.reject(new TypeError('Failed to fetch'));
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('says in its own words that the settings were not read', async () => {
    fetchMock.mockImplementation(lost);
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    const error = await screen.findByTestId('org-log-forwarding-load-error');
    expect(error).toHaveTextContent('Failed to load settings');
    expect(error).not.toHaveTextContent('Failed to fetch');
  });

  it('says in its own words that they were not saved', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', indexPrefix: 'breeze-logs' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    await screen.findByDisplayValue('https://es.test:9200');
    fetchMock.mockImplementation(lost);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Failed to save settings$/);
  });

  it('still says why the server refused', async () => {
    loadWith({ enabled: true, elasticsearchUrl: 'https://es.test:9200', indexPrefix: 'breeze-logs' });
    render(<OrgEventLogSettings orgId={PAGE_ORG} />);
    await screen.findByDisplayValue('https://es.test:9200');
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: 'The address is not reachable' }) } as unknown as Response);
    fireEvent.click(screen.getByRole('button', { name: /save/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The address is not reachable');
  });
});
