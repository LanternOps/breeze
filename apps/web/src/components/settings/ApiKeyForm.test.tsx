import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { applyLocale } from '../../lib/i18n';
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import ApiKeyForm from './ApiKeyForm';

const noop = () => {};

function fillNameAndScopes() {
  fireEvent.change(screen.getByPlaceholderText('My API Key'), { target: { value: 'CI key' } });
  fireEvent.click(screen.getByText('Select all'));
}

describe('ApiKeyForm — fleet-view org picker', () => {
  it('shows the org selector when organizations are provided (fleet view, no org context)', () => {
    render(
      <ApiKeyForm
        isOpen
        onSubmit={vi.fn()}
        onCancel={noop}
        organizations={[{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Beta' }]}
      />,
    );
    expect(screen.getByTestId('api-key-org-select')).toBeTruthy();
  });

  it('says what an empty rate limit means', () => {
    render(<ApiKeyForm isOpen onSubmit={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByLabelText('Rate Limit (requests per hour)')).toHaveAccessibleDescription('Optional. Left empty, the key may make 1,000 requests an hour.');
  });

  it('blocks submit with an error when no org is picked, instead of posting an org-less key', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ApiKeyForm
        isOpen
        onSubmit={onSubmit}
        onCancel={noop}
        organizations={[{ id: 'org-1', name: 'Acme' }]}
      />,
    );
    fillNameAndScopes();
    fireEvent.click(screen.getByText('Create Key'));

    await waitFor(() =>
      expect(screen.getByText('Pick the organization this key belongs to')).toBeTruthy(),
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits with the chosen orgId once an org is selected', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <ApiKeyForm
        isOpen
        onSubmit={onSubmit}
        onCancel={noop}
        organizations={[{ id: 'org-1', name: 'Acme' }]}
      />,
    );
    fillNameAndScopes();
    fireEvent.change(screen.getByTestId('api-key-org-select'), { target: { value: 'org-1' } });
    fireEvent.click(screen.getByText('Create Key'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ orgId: 'org-1', name: 'CI key' });
  });

  it('omits the org selector (and orgId) when an org is already in context', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    expect(screen.queryByTestId('api-key-org-select')).toBeNull();

    fillNameAndScopes();
    fireEvent.click(screen.getByText('Create Key'));

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).not.toHaveProperty('orgId');
  });
});

describe('ApiKeyForm — MCP tool domains (#6156)', () => {
  const checkScope = (name: RegExp) => {
    const box = screen.getByText(name).closest('label')!.querySelector('input')!;
    fireEvent.click(box);
  };
  const AI_READ = /^AI: Read$/;
  const DEVICES_READ = /^Devices: Read$/;

  it('picker hidden without ai:* scopes', () => {
    render(<ApiKeyForm isOpen onSubmit={vi.fn()} onCancel={noop} />);
    expect(screen.queryByTestId('mcp-domains-all')).toBeNull();
    checkScope(DEVICES_READ);
    expect(screen.queryByTestId('mcp-domains-all')).toBeNull();
  });

  it('picker shown after checking ai:read', () => {
    render(<ApiKeyForm isOpen onSubmit={vi.fn()} onCancel={noop} />);
    checkScope(AI_READ);
    expect(screen.getByTestId('mcp-domains-all')).toBeTruthy();
    expect(screen.queryByTestId('mcp-domains-reconnect-note')).toBeNull();
  });

  it('submits mcpDomains null by default and the list when selected', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fireEvent.change(screen.getByPlaceholderText('My API Key'), { target: { value: 'k1' } });
    checkScope(AI_READ);
    fireEvent.click(screen.getByText('Create Key'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ mcpDomains: null });
    unmount();

    const onSubmit2 = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit2} onCancel={noop} />);
    fireEvent.change(screen.getByPlaceholderText('My API Key'), { target: { value: 'k2' } });
    checkScope(AI_READ);
    fireEvent.click(screen.getByTestId('mcp-domains-selected'));
    // Zero boxes ticked: submit is blocked.
    expect((screen.getByText('Create Key') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('mcp-domain-tickets'));
    fireEvent.click(screen.getByText('Create Key'));
    await waitFor(() => expect(onSubmit2).toHaveBeenCalledTimes(1));
    expect(onSubmit2.mock.calls[0][0]).toMatchObject({ mcpDomains: ['tickets'] });
  });

  it('submits null when a narrowed selection is followed by unchecking every ai:* scope', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fireEvent.change(screen.getByPlaceholderText('My API Key'), { target: { value: 'k3' } });
    checkScope(AI_READ);
    checkScope(DEVICES_READ);
    fireEvent.click(screen.getByTestId('mcp-domains-selected'));
    fireEvent.click(screen.getByTestId('mcp-domain-tickets'));
    checkScope(AI_READ);
    expect(screen.queryByTestId('mcp-domains-all')).toBeNull();
    fireEvent.click(screen.getByText('Create Key'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ mcpDomains: null });
  });
});

describe('ApiKeyForm — expiration date (#9654)', () => {
  // The API validates expiresAt with z.string().datetime() (mirrored here; the
  // route schema lives in apps/api). A bare "YYYY-MM-DD" from
  // <input type="date"> fails it, so every dated key used to be rejected.
  const apiExpiresAt = z.string().datetime();

  // A zone west of UTC, so local-day and UTC-day arithmetic disagree (a UTC
  // runner cannot tell them apart). "Now" is 22:30 MDT on 2026-10-18, which is
  // already 2026-10-19 in UTC.
  const originalTz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = 'America/Denver';
    // Fail loudly rather than silently run in the runner's zone.
    expect(new Date(Date.UTC(2026, 0, 15)).getTimezoneOffset()).toBe(420);
  });
  afterAll(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-19T04:30:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  function pickExpiry(value: string) {
    fireEvent.click(screen.getByLabelText('Never expires'));
    fireEvent.change(screen.getByTestId('api-key-expires-at'), { target: { value } });
  }

  async function submittedExpiry(onSubmit: ReturnType<typeof vi.fn>) {
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    return onSubmit.mock.calls[0][0].expiresAt as string | null;
  }

  it('submits the picked date as an ISO datetime at the end of that day in the user timezone', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fillNameAndScopes();
    pickExpiry('2099-06-30');
    fireEvent.click(screen.getByText('Create Key'));

    const sent = await submittedExpiry(onSubmit);
    expect(apiExpiresAt.safeParse(sent).success).toBe(true);
    // 23:59:59.999 MDT (UTC-6) on the 30th.
    expect(sent).toBe('2099-07-01T05:59:59.999Z');
  });

  it("uses the user's local today for the picker min and accepts it (key lives to end of today)", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fillNameAndScopes();
    pickExpiry('2026-10-18');
    // Local day, not the UTC day (2026-10-19).
    expect((screen.getByTestId('api-key-expires-at') as HTMLInputElement).min).toBe('2026-10-18');
    fireEvent.click(screen.getByText('Create Key'));

    expect(await submittedExpiry(onSubmit)).toBe('2026-10-19T05:59:59.999Z');
  });

  it('blocks a date in the past instead of posting an already-expired key', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fillNameAndScopes();
    pickExpiry('2026-10-17');
    const input = screen.getByTestId('api-key-expires-at') as HTMLInputElement;
    // The picker greys the day out (`min`); the form refuses it, with its own reason (`noValidate`).
    expect(input.validity.rangeUnderflow).toBe(true);
    fireEvent.submit(input.form!);

    await waitFor(() =>
      expect(screen.getByText('Expiration date must be today or later')).toBeTruthy(),
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('still submits null when "Never expires" stays checked', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fillNameAndScopes();
    fireEvent.click(screen.getByText('Create Key'));

    expect(await submittedExpiry(onSubmit)).toBeNull();
  });

  it('submits null when a date was picked and "Never expires" is re-checked', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fillNameAndScopes();
    pickExpiry('2099-06-30');
    fireEvent.click(screen.getByLabelText('Never expires'));
    fireEvent.click(screen.getByText('Create Key'));

    expect(await submittedExpiry(onSubmit)).toBeNull();
  });
});

describe('ApiKeyForm — MCP tool list mode (#12429)', () => {
  it('is offered, and posted, only while an ai:* scope is selected', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} mcpToolListDefault="full" />);
    fireEvent.change(screen.getByPlaceholderText('My API Key'), { target: { value: 'CI key' } });
    expect(screen.queryByTestId('mcp-tool-list-mode')).toBeNull();

    fireEvent.click(screen.getByText('AI: Read'));
    fireEvent.change(screen.getByTestId('mcp-tool-list-mode'), { target: { value: 'progressive' } });
    fireEvent.click(screen.getByText('Create Key'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ mcpToolListMode: 'progressive' });

    // Dropping the last ai:* scope drops the field and the value with it.
    fireEvent.click(screen.getByText('AI: Read'));
    fireEvent.click(screen.getByText('Devices: Read'));
    expect(screen.queryByTestId('mcp-tool-list-mode')).toBeNull();
    fireEvent.click(screen.getByText('Create Key'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1]![0]).not.toHaveProperty('mcpToolListMode');
  });

  it('posts null when left on inherit, and names the default it inherits', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} mcpToolListDefault="progressive" />);
    fillNameAndScopes();
    expect(screen.getByText('Inherit (deployment default: Progressive)')).toBeTruthy();
    expect(screen.getByTestId('mcp-tool-list-effective').textContent).toContain('Progressive — deployment default');
    fireEvent.click(screen.getByText('Create Key'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({ mcpToolListMode: null });
  });
});

describe('ApiKeyForm scopes', () => {
  it('offers only the scopes that open something', () => {
    render(<ApiKeyForm isOpen isAdmin onSubmit={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText('AI: Read')).toBeInTheDocument();
    expect(screen.getByText('Change the custom field values of devices')).toBeInTheDocument();
    for (const gone of [/^Scripts:/, /^Alerts:/, /^Reports:/, /^Users:/]) expect(screen.queryByText(gone)).toBeNull();
  });
});

describe('ApiKeyForm: the errors are in the language of the person', () => {
  beforeEach(async () => { await applyLocale('de-DE'); });
  afterEach(async () => { await applyLocale('en'); });
  const submit = () => fireEvent.submit(screen.getByTestId('api-key-expires-at').closest('form')!);
  const field = (label: RegExp) => screen.getByLabelText(label);

  it('names what is missing', async () => {
    const onSubmit = vi.fn();
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fireEvent.click(field(/Läuft nie ab/));
    fireEvent.change(field(/Ratenlimit/), { target: { value: '0' } });
    submit();
    expect(await screen.findByText('Geben Sie einen Namen ein')).toBeInTheDocument();
    expect(screen.getByText('Wählen Sie ein Ablaufdatum oder „Läuft nie ab“')).toBeInTheDocument();
    expect(screen.getByText('Das Ratenlimit muss mindestens 1 sein')).toBeInTheDocument();
    expect(screen.getByText('Wählen Sie mindestens eine Berechtigung')).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('names what is wrong, and the form itself is not in English either', async () => {
    render(<ApiKeyForm isOpen onSubmit={vi.fn()} onCancel={noop} initialValues={{ name: 'x'.repeat(101), expiresAt: '2020-01-01' }} />);
    submit();
    expect(await screen.findByText('Der Name darf höchstens 100 Zeichen lang sein')).toBeInTheDocument();
    expect(screen.getByText('Das Ablaufdatum muss heute oder später sein')).toBeInTheDocument();
    expect(screen.queryByText(/Create API Key|Create a new API key/)).toBeNull();
  });
});

describe('ApiKeyForm: a refused Create says what is missing', () => {
  const create = () => fireEvent.click(screen.getByText('Create Key'));
  const orgs = [{ id: 'org-1', name: 'Acme' }];

  it('puts the focus into the first wrong field, with its reason', async () => {
    const onSubmit = vi.fn();
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} organizations={orgs} />);
    create();
    const name = screen.getByLabelText(/^Name/);
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveAccessibleDescription('Enter a name');
    expect(screen.getAllByRole('alert').map((one) => one.textContent)).toEqual([
      'Enter a name', 'Pick the organization this key belongs to', 'Select at least one scope',
    ]);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('goes on to the next wrong field, and to the same one at every press', async () => {
    render(<ApiKeyForm isOpen onSubmit={vi.fn()} onCancel={noop} organizations={orgs} />);
    create();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'CI key' } });
    expect(screen.queryByText('Enter a name')).toBeNull();
    for (let press = 0; press < 2; press += 1) {
      screen.getByText('Create Key').focus();
      create();
      const org = screen.getByTestId('api-key-org-select');
      await waitFor(() => expect(org).toHaveFocus());
      expect(org).toHaveAttribute('aria-invalid', 'true');
      expect(org).toHaveAccessibleDescription('Pick the organization this key belongs to');
    }
    fireEvent.change(screen.getByTestId('api-key-org-select'), { target: { value: 'org-1' } });
    create();
    const scope = screen.getByRole('checkbox', { name: /^Devices: Read/ });
    await waitFor(() => expect(scope).toHaveFocus());
    expect(scope).toHaveAccessibleDescription('Select at least one scope');
    expect(screen.getByRole('group', { name: /^Scopes/ })).toContainElement(scope);
    fireEvent.click(scope);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(scope).not.toHaveAttribute('aria-invalid');
  });

  it('ties the reason to the expiration and to the rate limit, whose hint stays', async () => {
    render(<ApiKeyForm isOpen onSubmit={vi.fn()} onCancel={noop} />);
    fillNameAndScopes();
    fireEvent.click(screen.getByLabelText('Never expires'));
    fireEvent.change(screen.getByLabelText(/^Rate Limit/), { target: { value: '0' } });
    create();
    const expires = screen.getByTestId('api-key-expires-at');
    await waitFor(() => expect(expires).toHaveFocus());
    expect(expires).toHaveAccessibleDescription('Pick an expiration date, or choose “Never expires”');
    fireEvent.click(screen.getByLabelText('Never expires'));
    create();
    const rate = screen.getByLabelText(/^Rate Limit/);
    await waitFor(() => expect(rate).toHaveFocus());
    expect(rate).toHaveAttribute('aria-invalid', 'true');
    expect(rate).toHaveAccessibleDescription(/^The rate limit must be 1 or more Optional\. Left empty/);
  });

  // The browser refused these itself before: the form now names every reason in one way.
  it.each([['a fraction', '1.5', false], ['text that is no number', '', true]])('takes no rate limit with %s', async (_what, value, badInput) => {
    const onSubmit = vi.fn();
    render(<ApiKeyForm isOpen onSubmit={onSubmit} onCancel={noop} />);
    fillNameAndScopes();
    const rate = screen.getByLabelText(/^Rate Limit/) as HTMLInputElement;
    if (badInput) Object.defineProperty(rate, 'validity', { configurable: true, value: { badInput: true } });
    fireEvent.change(rate, { target: { value } });
    create();
    await waitFor(() => expect(rate).toHaveFocus());
    expect(rate).toHaveAccessibleDescription(/^Enter a whole number, 1 or more/);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
