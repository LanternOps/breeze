import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n, loadLocale } from '@/lib/i18n';
import SiteDetailsTab from './SiteDetailsTab';
import { useSiteDraft } from './useSiteDraft';
import { fetchWithAuth } from '@/stores/auth';
import { showToast } from '@/components/shared/Toast';

vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/ContactResponsibilitiesCard', () => ({
  default: () => <div data-testid="contact-responsibilities-card" />,
}));

const fetchMock = vi.mocked(fetchWithAuth);

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';

// The API stores address/contact as nested JSONB. Saving must round-trip that
// shape — a flat payload gets silently stripped by the route's Zod validation.
const SITE = {
  id: SITE_ID,
  orgId: ORG_ID,
  name: 'Main Office',
  // A zone the old hardcoded lists lacked (#2856): a save must not rewrite it to UTC.
  timezone: 'Pacific/Chatham',
  status: 'active',
  deviceCount: 4,
  address: {
    line1: '123 Market Street',
    line2: 'Suite 500',
    city: 'San Francisco',
    state: 'CA',
    postalCode: '94107',
    country: 'United States',
  },
  contact: { name: 'Alex Morgan', email: 'alex@company.com', phone: '+1 (555) 123-4567' },
};

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERROR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

function mockPatchEcho() {
  fetchMock.mockImplementation(async (_input, init) => json(JSON.parse(String(init?.body))));
}

const patchBody = () => {
  const call = fetchMock.mock.calls.find(([url, init]) => String(url) === `/orgs/sites/${SITE_ID}` && init?.method === 'PATCH');
  return call ? JSON.parse(String(call[1]?.body)) : undefined;
};

// The page owns the draft; this host does the same so the tab is exercised as it ships.
type HostProps = Partial<React.ComponentProps<typeof SiteDetailsTab>>;
function Host({ onSaved, ...over }: HostProps) {
  const d = useSiteDraft(SITE);
  return (
    <>
      <SiteDetailsTab
        site={SITE}
        canWrite
        isPartnerScope
        draft={d.draft}
        onFieldChange={d.setField}
        onSaved={(next, at) => {
          d.markSaved(next, at);
          onSaved?.(next, at);
        }}
        {...over}
      />
      <span data-testid="host-status">{d.hasUnsavedChanges ? 'Unsaved changes' : d.lastSavedAt ? `Saved at ${d.lastSavedAt}` : ''}</span>
    </>
  );
}
const renderTab = (over: HostProps = {}) => render(<Host {...over} />);

describe('SiteDetailsTab', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.mocked(showToast).mockClear();
  });

  it('populates the form from the nested address/contact the API returns', () => {
    renderTab();
    expect(screen.getByPlaceholderText('123 Market Street')).toHaveValue('123 Market Street');
    expect(screen.getByPlaceholderText('San Francisco')).toHaveValue('San Francisco');
    expect(screen.getByPlaceholderText('CA')).toHaveValue('CA');
    expect(screen.getByPlaceholderText('Alex Morgan')).toHaveValue('Alex Morgan');
    expect(screen.getByPlaceholderText('alex@company.com')).toHaveValue('alex@company.com');
  });

  it('links the site name input to its label (#7158 a11y)', () => {
    renderTab();
    expect(screen.getByLabelText('Site name')).toHaveValue('Main Office');
  });

  it('every address and contact input has an associated label (#14565)', () => {
    renderTab();
    const fields: Array<[string, string]> = [
      ['Address line 1', '123 Market Street'],
      ['Address line 2', 'Suite 500'],
      ['City', 'San Francisco'],
      ['State/Region', 'CA'],
      ['Postal code', '94107'],
      ['Country', 'United States'],
      ['Name', 'Alex Morgan'],
      ['Email', 'alex@company.com'],
      ['Phone', '+1 (555) 123-4567'],
    ];
    for (const [label, value] of fields) {
      expect(screen.getByLabelText(label, { selector: 'input' })).toHaveValue(value);
    }
  });

  it('Save shows only with sites:write, and the form is read-only without it', () => {
    const { unmount } = renderTab({ canWrite: false });
    expect(screen.queryByTestId('site-details-save')).toBeNull();
    expect(screen.getByPlaceholderText('San Francisco')).toBeDisabled();
    // The form says why it takes no input.
    expect(screen.getByRole('note')).toHaveTextContent('You can view this site but not change it.');
    unmount();
    renderTab();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByTestId('site-details-save')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('San Francisco')).toBeEnabled();
  });

  it('Save goes through runAction and PATCHes /orgs/sites/:id with a nested payload', async () => {
    mockPatchEcho();
    const onSaved = vi.fn();
    renderTab({ onSaved });
    fireEvent.change(screen.getByPlaceholderText('San Francisco'), { target: { value: 'Oakland' } });
    fireEvent.click(screen.getByTestId('site-details-save'));

    await waitFor(() => expect(patchBody()).toBeTruthy());
    const body = patchBody();
    expect(body.address).toEqual({
      line1: '123 Market Street',
      line2: 'Suite 500',
      city: 'Oakland',
      state: 'CA',
      postalCode: '94107',
      country: 'United States',
    });
    expect(body.contact).toEqual({ name: 'Alex Morgan', email: 'alex@company.com', phone: '+1 (555) 123-4567' });
    expect(body).not.toHaveProperty('city');
    // runAction confirms the success with a toast (#5313)
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    // the saved site goes back to the record, keeping the loaded device count
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: SITE_ID, deviceCount: 4 }), expect.any(String)));
  });

  it('an MFA-required refusal surfaces through runAction and shows no saved claim', async () => {
    fetchMock.mockResolvedValue(json({ error: 'MFA required' }, false, 403));
    const onSaved = vi.fn();
    renderTab({ onSaved });
    fireEvent.change(screen.getByPlaceholderText('San Francisco'), { target: { value: 'Oakland' } });
    fireEvent.click(screen.getByTestId('site-details-save'));

    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByTestId('host-status')).not.toHaveTextContent(/Saved at/);
  });

  it('claims no save on open, only after one (#13035)', async () => {
    mockPatchEcho();
    renderTab();
    expect(screen.getByTestId('host-status')).toHaveTextContent('');
    fireEvent.change(screen.getByPlaceholderText('San Francisco'), { target: { value: 'Oakland' } });
    expect(screen.getByTestId('host-status')).toHaveTextContent('Unsaved changes');
    fireEvent.click(screen.getByTestId('site-details-save'));
    await waitFor(() => expect(screen.getByTestId('host-status')).toHaveTextContent(/Saved at/));
  });

  it('writes the time of the save in the language of the user', async () => {
    mockPatchEcho();
    const onSaved = vi.fn();
    const time = vi.spyOn(Date.prototype, 'toLocaleTimeString');
    await act(async () => { await loadLocale('de-DE'); await i18n.changeLanguage('de-DE'); });
    try {
      renderTab({ onSaved });
      fireEvent.click(screen.getByTestId('site-details-save'));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(time.mock.calls.map(([locale]) => locale)).toEqual(['de-DE']);
    } finally {
      time.mockRestore();
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });

  it('renders a stored zone the old hardcoded list lacked, and round-trips it untouched', async () => {
    mockPatchEcho();
    renderTab();
    expect(screen.getByTestId('site-detail-timezone-trigger')).toHaveTextContent('Pacific/Chatham');
    fireEvent.change(screen.getByPlaceholderText('San Francisco'), { target: { value: 'Oakland' } });
    fireEvent.click(screen.getByTestId('site-details-save'));
    await waitFor(() => expect(patchBody()?.timezone).toBe('Pacific/Chatham'));
  });

  it('marks the form dirty and PATCHes a newly picked zone', async () => {
    mockPatchEcho();
    renderTab();
    fireEvent.click(screen.getByTestId('site-detail-timezone-trigger'));
    fireEvent.change(screen.getByTestId('site-detail-timezone-search'), { target: { value: 'paris' } });
    fireEvent.click(screen.getByTestId('site-detail-timezone-option-Europe/Paris'));
    fireEvent.click(screen.getByTestId('site-details-save'));
    await waitFor(() => expect(patchBody()?.timezone).toBe('Europe/Paris'));
  });

  it('"All contacts" links to the organization contact list for partner scope only (#3258 W04)', () => {
    const { unmount } = renderTab({ isPartnerScope: true });
    expect(screen.getByTestId('site-detail-all-contacts-link')).toHaveAttribute(
      'href',
      `/settings/organizations/${ORG_ID}#contacts`,
    );
    unmount();
    renderTab({ isPartnerScope: false });
    expect(screen.queryByTestId('site-detail-all-contacts-link')).toBeNull();
  });

  // A fieldset is as wide as its widest word unless it is told otherwise.
  it('a long time zone does not make the cards wider than the page', () => {
    renderTab();
    const field = screen.getByTestId('site-detail-timezone-trigger');
    expect(field.closest('fieldset')).toHaveClass('min-w-0');
    expect(field.closest('.grid')).toHaveClass('grid-cols-1');
  });
});
