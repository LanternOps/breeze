import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import HelperTab from './HelperTab';

const saveMock = vi.hoisted(() => vi.fn(async () => ({ id: 'link-1' })));

vi.mock('./useFeatureLink', () => ({
  useFeatureLink: () => ({
    save: saveMock,
    remove: vi.fn(async () => true),
    saving: false,
    error: null,
    clearError: vi.fn(),
  }),
}));

import type { FeatureTabProps, FeatureLink } from './types';

const baseProps: FeatureTabProps = {
  policyId: 'policy-1',
  existingLink: undefined,
  linkedPolicyId: null,
  onLinkChanged: vi.fn(),
};

const helperLink = (enabled: boolean): FeatureLink => ({
  id: 'link-1',
  featureType: 'helper',
  featurePolicyId: null,
  inlineSettings: { enabled },
});

describe('HelperTab', () => {
  it('no switch is squeezed beside a long text', () => {
    render(<HelperTab {...baseProps} />);
    expect(screen.getAllByRole('switch')).toHaveLength(4);
    for (const control of screen.getAllByRole('switch')) expect(control).toHaveClass('shrink-0');
  });

  // OD-11 (#10190): a helper policy being created deploys Breeze Assist unless
  // the technician turns it off. Existing links keep what they store.
  it('defaults deploy on for a new helper policy and saves enabled: true', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} />);
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes.every((c) => !c.disabled)).toBe(true);
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect(call[1].inlineSettings.enabled).toBe(true);
  });

  it('exposes the deploy toggle as a named switch with its state (on for a new policy, off for a stored off)', () => {
    const { unmount } = render(<HelperTab {...baseProps} />);
    expect(screen.getByRole('switch', { name: 'Deploy Breeze Assist to devices' }).getAttribute('aria-checked')).toBe('true');
    unmount();
    render(<HelperTab {...baseProps} existingLink={helperLink(false)} />);
    expect(screen.getByRole('switch', { name: 'Deploy Breeze Assist to devices' }).getAttribute('aria-checked')).toBe('false');
  });

  it('names the endpoint messaging switch, the portal URL and the lifecycle select (#12858)', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    expect(screen.getByRole('switch', { name: 'Endpoint messaging' })).toBe(screen.getByTestId('helper-endpoint-messaging'));
    expect(screen.getByLabelText('Custom Portal URL').tagName).toBe('INPUT');
    expect(screen.getByTestId('helper-lifecycle-mode')).toHaveAccessibleName();
  });

  it('shows deploy off when a link without settings arrives after the first render', () => {
    const { rerender } = render(<HelperTab {...baseProps} />);
    rerender(<HelperTab {...baseProps} existingLink={{ ...helperLink(false), inlineSettings: null }} />);
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes.every((c) => c.disabled)).toBe(true);
  });

  it('shows deploy off for an existing link that does not decide enabled', () => {
    render(<HelperTab {...baseProps} existingLink={{ ...helperLink(false), inlineSettings: { showOpenPortal: true } }} />);
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes.every((c) => c.disabled)).toBe(true);
  });

  it('keeps tray-menu options visible but disabled when deploy is off (#1863)', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(false)} />);

    // The toggles are discoverable (rendered), not hidden...
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    // The three menu items. The tray icon itself is always shown (#8138).
    expect(checkboxes.length).toBe(3);
    // ...but disabled until deploy is enabled, with a hint explaining why.
    expect(checkboxes.every((c) => c.disabled)).toBe(true);
    expect(screen.getByText(/Enable "Deploy Breeze Assist to devices" above/i)).toBeTruthy();
  });

  it('shows a "Saved (not deployed)" badge when a link exists but deploy is off', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(false)} />);
    expect(screen.getByText('Saved (not deployed)')).toBeTruthy();
    expect(screen.queryByText('Set here')).toBeNull();
  });

  it('shows "Set here" and enables the toggles when deploy is on', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    expect(screen.getByText('Set here')).toBeTruthy();
    expect(screen.queryByText('Saved (not deployed)')).toBeNull();
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes.every((c) => !c.disabled)).toBe(true);
  });

  // #13137: a stored off wins over a broader policy, and branding is the only part that inherits.
  it('says what Deploy off does, and only while it is off', () => {
    const { unmount } = render(<HelperTab {...baseProps} existingLink={helperLink(false)} />);
    expect(screen.getByTestId('helper-deploy-off-note').textContent).toMatch(/even where a parent or broader policy deploys it/);
    fireEvent.click(screen.getByTestId('helper-deploy'));
    expect(screen.queryByTestId('helper-deploy-off-note')).toBeNull();
    unmount();
    render(<HelperTab {...baseProps} parentLink={helperLink(false)} />);
    expect(screen.getByTestId('helper-deploy-off-note')).toBeTruthy();
  });

  it('warns about Endpoint messaging while Deploy is off, and still lets it be turned off', () => {
    render(<HelperTab {...baseProps} existingLink={{ ...helperLink(false), inlineSettings: { enabled: false, endpointMessaging: { enabled: true } } }} />);
    expect(screen.getByTestId('helper-messaging-note').textContent).toMatch(/Start chat does not work/);
    fireEvent.click(screen.getByTestId('helper-endpoint-messaging'));
    expect(screen.queryByTestId('helper-messaging-note')).toBeNull();
  });

  it('has no messaging warning while Deploy is on, and says that only branding inherits', () => {
    render(<HelperTab {...baseProps} existingLink={{ ...helperLink(true), inlineSettings: { enabled: true, endpointMessaging: { enabled: true } } }} />);
    expect(screen.queryByTestId('helper-messaging-note')).toBeNull();
    expect(screen.getByTestId('helper-branding').textContent).toMatch(/Only branding inherits field by field/);
  });

  it('has no tray-icon toggle — the tray icon is always shown (#8138)', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    expect(screen.queryByTestId('helper-show-tray-icon')).toBeNull();
  });

  it('does not re-save a legacy showTrayIcon key from an existing link (#8138)', async () => {
    saveMock.mockClear();
    render(
      <HelperTab
        {...baseProps}
        existingLink={{
          ...helperLink(true),
          inlineSettings: { enabled: true, showTrayIcon: false },
        }}
      />,
    );

    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [
      unknown,
      { inlineSettings: Record<string, unknown> },
    ];
    expect(call[1].inlineSettings).not.toHaveProperty('showTrayIcon');
    expect(call[1].inlineSettings.enabled).toBe(true);
  });

  it('renders the lifecycle-mode select defaulting to auto', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    const select = screen.getByTestId('helper-lifecycle-mode') as HTMLSelectElement;
    expect(select).toBeTruthy();
    expect(select.value).toBe('auto');
  });

  it('includes lifecycleMode in the saved inlineSettings when set to on-demand', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    fireEvent.change(screen.getByTestId('helper-lifecycle-mode'), {
      target: { value: 'on-demand' },
    });
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [
      unknown,
      { inlineSettings: Record<string, unknown> },
    ];
    expect(call[1].inlineSettings.lifecycleMode).toBe('on-demand');
  });

  it('omits lifecycleMode from the saved inlineSettings when left on auto', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [
      unknown,
      { inlineSettings: Record<string, unknown> },
    ];
    expect('lifecycleMode' in call[1].inlineSettings).toBe(false);
  });

  it('has an Endpoint messaging toggle that defaults off and saves endpointMessaging.enabled', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    const toggle = screen.getByTestId('helper-endpoint-messaging');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('Endpoint messaging')).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect(call[1].inlineSettings.endpointMessaging).toStrictEqual({ enabled: true });
  });

  it('saves endpointMessaging.enabled false by default and reads a stored true', async () => {
    saveMock.mockClear();
    const { unmount } = render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect(call[1].inlineSettings.endpointMessaging).toStrictEqual({ enabled: false });
    unmount();

    render(
      <HelperTab
        {...baseProps}
        existingLink={{ ...helperLink(true), inlineSettings: { enabled: true, endpointMessaging: { enabled: true } } }}
      />,
    );
    expect(screen.getByTestId('helper-endpoint-messaging').getAttribute('aria-checked')).toBe('true');
  });

  it('omits the reply switch and saves only enabled for new policies', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} />);
    expect(screen.queryByTestId('helper-allow-user-reply')).toBeNull();
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect(call[1].inlineSettings.endpointMessaging).toStrictEqual({ enabled: false });
  });

  it.each([false, true])('preserves stored allowUserReply=%s when deploy changes', async (allowUserReply) => {
    saveMock.mockClear();
    const endpointMessaging = { enabled: true, allowUserReply };
    const stored = JSON.stringify(endpointMessaging);
    render(
      <HelperTab
        {...baseProps}
        existingLink={{ ...helperLink(true), inlineSettings: { enabled: true, endpointMessaging } }}
      />,
    );
    fireEvent.click(screen.getByTestId('helper-deploy'));
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect(call[1].inlineSettings.enabled).toBe(false);
    expect(JSON.stringify(call[1].inlineSettings.endpointMessaging)).toBe(stored);
    expect(screen.queryByTestId('helper-allow-user-reply')).toBeNull();
  });

  // #5080: `featurePolicyId` means a standalone entity id — Breeze Assist is
  // inline settings, so it must never carry the parent CONFIG policy's id.
  it('sends featurePolicyId: null even when a parent config policy is linked', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} linkedPolicyId="parent-1" />);
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { featurePolicyId: string | null }];
    expect(call[1].featurePolicyId).toBeNull();
  });
  describe('branding', () => {
    const lastPayload = () => {
      const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
      return call[1].inlineSettings;
    };
    const type = (field: string, value: string) =>
      fireEvent.change(screen.getByTestId(`helper-branding-${field}`), { target: { value } });

    it('renders text and colour fields and no asset, URL, CSS or HTML field', () => {
      render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
      const ids = Array.from(
        screen.getByTestId('helper-branding').querySelectorAll('[data-testid^="helper-branding-"]'),
      ).map((e) => e.getAttribute('data-testid'));
      expect(ids).toEqual(
        [
          'displayName', 'companyName', 'welcomeTitle', 'welcomeMessage',
          'supportLabel', 'portalLabel', 'primaryColor', 'accentColor',
        ].map((f) => `helper-branding-${f}`),
      );
    });

    it('omits branding from the payload when every field is blank', async () => {
      saveMock.mockClear();
      render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
      type('displayName', 'x');
      type('displayName', '');
      fireEvent.click(screen.getByText('Save'));
      await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect('branding' in lastPayload()).toBe(false);
    });

    it('saves only filled fields; blank fields are omitted (inherit)', async () => {
      saveMock.mockClear();
      render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
      type('displayName', 'Example Assist');
      type('primaryColor', '#1A3C8F');
      fireEvent.click(screen.getByText('Save'));
      await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(lastPayload().branding).toEqual({ displayName: 'Example Assist', primaryColor: '#1A3C8F' });
      expect(Object.keys(lastPayload())).not.toEqual(
        expect.arrayContaining(['logoUrl', 'customCss', 'html']),
      );
    });

    it('loads stored branding and drops unknown stored keys on the next save', async () => {
      saveMock.mockClear();
      render(
        <HelperTab
          {...baseProps}
          existingLink={{
            ...helperLink(true),
            inlineSettings: { enabled: true, branding: { companyName: 'Contoso', logoUrl: 'https://x/y.png' } },
          }}
        />,
      );
      expect((screen.getByTestId('helper-branding-companyName') as HTMLInputElement).value).toBe('Contoso');
      fireEvent.click(screen.getByText('Save'));
      await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
      expect(lastPayload().branding).toEqual({ companyName: 'Contoso' });
    });

    it('shows the inherited value and its source for a blank field on an own override', () => {
      render(
        <HelperTab
          {...baseProps}
          existingLink={helperLink(true)}
          parentLink={{ ...helperLink(true), id: 'p', inlineSettings: { enabled: true, branding: { displayName: 'Parent Assist' } } }}
        />,
      );
      expect(screen.getByText(/Inherited from parent policy: Parent Assist/)).toBeTruthy();
    });

    it('counts length by code points: 60 emoji pass, 61 fail and block save', async () => {
      saveMock.mockClear();
      render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
      type('displayName', '😀'.repeat(60));
      expect(screen.queryByTestId('helper-branding-displayName-error')).toBeNull();
      type('displayName', '😀'.repeat(61));
      expect(screen.getByTestId('helper-branding-displayName-error')).toBeTruthy();
      fireEvent.click(screen.getByText('Save'));
      await new Promise((r) => setTimeout(r, 20));
      expect(saveMock).not.toHaveBeenCalled();
    });

    it.each([
      ['red'],
      ['#FFF'],
      ['#12345G'],
      ['#1A3C8F80'],
      ['rgb(0,0,0)'],
    ])('rejects non-strict colour %s', (value) => {
      render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
      type('accentColor', value);
      expect(screen.getByTestId('helper-branding-accentColor-error')).toBeTruthy();
    });

    it('rejects an unreadable colour and control or bidi characters', () => {
      render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
      type('primaryColor', '#808080');
      expect(screen.getByTestId('helper-branding-primaryColor-error')).toBeTruthy();
      type('welcomeTitle', 'Hi\u202Ethere');
      expect(screen.getByTestId('helper-branding-welcomeTitle-error')).toBeTruthy();
      // welcomeMessage is a textarea, the only field that can carry a line break.
      type('welcomeMessage', 'Hi\nthere');
      expect(screen.getByTestId('helper-branding-welcomeMessage-error')).toBeTruthy();
    });
  });
});

// #13240 W02: the Assist side of the policy (assistant switch, first tab) and
// the two existing switches named for what they now govern in Assist.
describe('HelperTab — Assist', () => {
  it('saves assistantEnabled and firstTab into inline settings', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    const assistant = screen.getByRole('switch', { name: 'Assistant' });
    expect(assistant.getAttribute('aria-checked')).toBe('true');
    const firstTab = screen.getByRole('combobox', { name: 'Tab that opens first' }) as HTMLSelectElement;
    expect(firstTab.value).toBe('home');
    expect(Array.from(firstTab.options).map((o) => o.value)).toEqual(['home', 'assistant', 'requests', 'computer']);

    fireEvent.click(assistant);
    fireEvent.change(firstTab, { target: { value: 'computer' } });
    expect(assistant.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect(call[1].inlineSettings.assistantEnabled).toBe(false);
    expect(call[1].inlineSettings.firstTab).toBe('computer');
  });

  it('reads stored values, defaults an absent or unknown firstTab to home, and keeps assistant on when absent', () => {
    const { unmount } = render(
      <HelperTab
        {...baseProps}
        existingLink={{ ...helperLink(true), inlineSettings: { enabled: true, assistantEnabled: false, firstTab: 'requests' } }}
      />,
    );
    expect(screen.getByRole('switch', { name: 'Assistant' }).getAttribute('aria-checked')).toBe('false');
    expect((screen.getByRole('combobox', { name: 'Tab that opens first' }) as HTMLSelectElement).value).toBe('requests');
    unmount();
    render(
      <HelperTab {...baseProps} existingLink={{ ...helperLink(true), inlineSettings: { enabled: true, firstTab: 'files' } }} />,
    );
    expect(screen.getByRole('switch', { name: 'Assistant' }).getAttribute('aria-checked')).toBe('true');
    expect((screen.getByRole('combobox', { name: 'Tab that opens first' }) as HTMLSelectElement).value).toBe('home');
  });

  it('disables the Assist controls while deploy is off', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(false)} />);
    expect((screen.getByRole('switch', { name: 'Assistant' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('combobox', { name: 'Tab that opens first' }) as HTMLSelectElement).disabled).toBe(true);
  });

  it('relabels the two existing switches', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    expect(screen.getByText('Requests in Assist')).toBeTruthy();
    expect(screen.getByText('This computer tab')).toBeTruthy();
    expect(screen.queryByText('Request Support')).toBeNull();
    expect(screen.queryByText('Device Info')).toBeNull();
  });

  it('describes what the two switches do today', () => {
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    // Requests drives the Send a request item in the Assist icon menu; the
    // Requests tab does not exist yet.
    const requests = screen.getByText(/Send a request/);
    expect(requests.textContent).not.toMatch(/Requests tab/);
    // The tray item opens the request form where requests are available
    // (AppShell `show-send-request`), and the Assistant tab otherwise.
    expect(requests.textContent).toMatch(/opens the request form/);
    expect(requests.textContent).toMatch(/Assistant tab/);
    // This computer hides the tab, not the contact card on Home.
    const computer = screen.getByText(/This computer tab in Assist/);
    expect(computer.textContent).not.toMatch(/contact/i);
  });
});

// #13240 W03: custom tray links (#9849).
describe('HelperTab — custom links', () => {
  it('saves customLinks into inline settings, trimmed, and omits an empty list', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add link' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Link 1 label' }), { target: { value: ' Status ' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Link 1 address' }), { target: { value: 'https://status.example.com' } });
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect(call[1].inlineSettings.customLinks).toEqual([{ label: 'Status', url: 'https://status.example.com' }]);

    saveMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Status' }));
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const again = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect('customLinks' in again[1].inlineSettings).toBe(false);
  });

  it('does not save while a link is invalid', async () => {
    saveMock.mockClear();
    render(
      <HelperTab
        {...baseProps}
        existingLink={{ ...helperLink(true), inlineSettings: { enabled: true, customLinks: [{ label: 'Old', url: 'http://a.example' }] } }}
      />,
    );
    expect((screen.getByRole('textbox', { name: 'Link 1 address' }) as HTMLInputElement).value).toBe('http://a.example');
    fireEvent.click(screen.getByText('Save'));
    await new Promise((r) => setTimeout(r, 20));
    expect(saveMock).not.toHaveBeenCalled();
  });
});

// #13240 W03: the first-run notice, default off.
describe('HelperTab — first-run notice', () => {
  it('saves firstRunNotice into inline settings', async () => {
    saveMock.mockClear();
    render(<HelperTab {...baseProps} existingLink={helperLink(true)} />);
    const notice = screen.getByRole('switch', { name: 'First-run notice' });
    expect(notice.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(notice);
    expect(notice.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByText('Save'));
    await vi.waitFor(() => expect(saveMock).toHaveBeenCalled());
    const call = saveMock.mock.calls[0] as unknown as [unknown, { inlineSettings: Record<string, unknown> }];
    expect(call[1].inlineSettings.firstRunNotice).toBe(true);
  });

  it('reads a stored firstRunNotice and is disabled while deploy is off', () => {
    const { unmount } = render(
      <HelperTab {...baseProps} existingLink={{ ...helperLink(true), inlineSettings: { enabled: true, firstRunNotice: true } }} />,
    );
    expect(screen.getByRole('switch', { name: 'First-run notice' }).getAttribute('aria-checked')).toBe('true');
    unmount();
    render(<HelperTab {...baseProps} existingLink={helperLink(false)} />);
    expect((screen.getByRole('switch', { name: 'First-run notice' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
