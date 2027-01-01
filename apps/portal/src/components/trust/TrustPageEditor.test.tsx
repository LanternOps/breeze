// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn(), previewToken: vi.fn(), unpublish: vi.fn() }));
vi.mock('@/lib/trustEditorApi', async (orig) => ({
  ...(await orig<typeof import('@/lib/trustEditorApi')>()),
  trustEditorApi: api,
}));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/basePath', () => ({ withBase: (p: string) => `/based${p}` }));

import { TrustPageEditor } from './TrustPageEditor';
import type { PortalTrustPageDraft } from '@/lib/trustEditorApi';

const PAGE: PortalTrustPageDraft = {
  securityContactEmail: 'sec@example.com',
  websiteUrl: 'https://example.com',
  hiddenControlIds: ['dns_filtering'],
  showPercentages: false,
  showDeviceCount: true,
  publishedAt: '2026-10-01T00:00:00.000Z',
  publicationRevision: 4,
  publicPath: '/trust/msp/acme',
};

const renderEditor = (page: PortalTrustPageDraft = PAGE) => render(<TrustPageEditor initialPage={page} orgName="Acme Dental" />);

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
});
afterEach(cleanup);

describe('TrustPageEditor (Trust Center W3d)', () => {
  it('renders the five fields', () => {
    renderEditor();
    expect((screen.getByTestId('trust-editor-email') as HTMLInputElement).value).toBe('sec@example.com');
    expect((screen.getByTestId('trust-editor-website') as HTMLInputElement).value).toBe('https://example.com');
    expect((screen.getByTestId('trust-editor-show-percentages') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('trust-editor-show-device-count') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('trust-editor-hide-dns_filtering') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('trust-editor-hide-endpoint_protection') as HTMLInputElement).checked).toBe(false);
  });

  it('Save sends only changed fields with the loaded revision', async () => {
    api.save.mockResolvedValue({ statusCode: 200, data: { data: { page: { ...PAGE, websiteUrl: 'https://example.org', publicationRevision: 5 } } } });
    renderEditor();
    fireEvent.change(screen.getByTestId('trust-editor-website'), { target: { value: 'https://example.org' } });
    fireEvent.click(screen.getByTestId('trust-editor-hide-endpoint_protection'));
    fireEvent.click(screen.getByTestId('trust-editor-save'));
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
    expect(api.save).toHaveBeenCalledWith({
      expectedRevision: 4,
      websiteUrl: 'https://example.org',
      hiddenControlIds: ['dns_filtering', 'endpoint_protection'],
    });
    await screen.findByTestId('trust-editor-saved');
  });

  it('does not call the API when nothing changed', async () => {
    renderEditor();
    fireEvent.click(screen.getByTestId('trust-editor-save'));
    await screen.findByText(/no changes to save/i);
    expect(api.save).not.toHaveBeenCalled();
  });

  it('shows the API error for a refused save', async () => {
    api.save.mockResolvedValue({ statusCode: 400, error: 'https URL required' });
    renderEditor();
    fireEvent.change(screen.getByTestId('trust-editor-website'), { target: { value: 'http://example.com' } });
    fireEvent.click(screen.getByTestId('trust-editor-save'));
    expect((await screen.findByTestId('trust-editor-error')).textContent).toContain('https URL required');
  });

  it('Preview opens /trust/preview/<token> via withBase', async () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    api.previewToken.mockResolvedValue({ statusCode: 200, data: { data: { token: 'tok', expiresInSeconds: 900, previewPath: '/trust/preview/tok' } } });
    renderEditor();
    fireEvent.click(screen.getByTestId('trust-editor-preview'));
    await waitFor(() => expect(open).toHaveBeenCalledWith('/based/trust/preview/tok', '_blank', 'noopener,noreferrer'));
    vi.unstubAllGlobals();
  });

  it('Unpublish requires typing the org name before confirm: true is sent', async () => {
    api.unpublish.mockResolvedValue({ statusCode: 200, data: { data: { page: { ...PAGE, publishedAt: null, publicationRevision: 5 } } } });
    renderEditor();
    fireEvent.click(screen.getByTestId('trust-editor-unpublish'));
    const confirm = screen.getByTestId('trust-editor-unpublish-confirm') as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('trust-editor-unpublish-name'), { target: { value: 'Acme' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(api.unpublish).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('trust-editor-unpublish-name'), { target: { value: 'Acme Dental' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(api.unpublish).toHaveBeenCalledTimes(1));
    await screen.findByText(/not published/i);
    expect(screen.queryByTestId('trust-editor-unpublish')).toBeNull();
  });

  it('an unpublished page offers no Unpublish', () => {
    renderEditor({ ...PAGE, publishedAt: null });
    expect(screen.queryByTestId('trust-editor-unpublish')).toBeNull();
  });

  it('says the provider publishes, and never offers Publish', () => {
    renderEditor();
    expect(screen.getByText(/Your provider publishes your changes/)).toBeTruthy();
    const buttons = screen.getAllByRole('button').map((b) => b.textContent?.trim() ?? '');
    expect(buttons.some((t) => /^publish/i.test(t))).toBe(false);
  });
});

describe('TrustPageEditor — review fixes', () => {
  it('a 409 whose reload fails keeps the form, and saving again reads the new version again', async () => {
    api.save.mockResolvedValue({ statusCode: 409, code: 'REVISION_MISMATCH', error: 'changed' });
    api.get.mockResolvedValueOnce({ statusCode: 500, error: 'boom' });
    renderEditor();
    fireEvent.change(screen.getByTestId('trust-editor-email'), { target: { value: 'me@example.com' } });
    fireEvent.click(screen.getByTestId('trust-editor-save'));
    const error = await screen.findByTestId('trust-editor-error');
    expect(error.textContent).toMatch(/your changes are still here/i);
    expect(error.textContent).not.toMatch(/reload/i); // reloading is what would lose them
    expect((screen.getByTestId('trust-editor-email') as HTMLInputElement).value).toBe('me@example.com');

    api.get.mockResolvedValueOnce({ statusCode: 200, data: { data: { page: { ...PAGE, publicationRevision: 6 } } } });
    fireEvent.click(screen.getByTestId('trust-editor-save'));
    await screen.findByTestId('trust-editor-conflict');
    expect((screen.getByTestId('trust-editor-email') as HTMLInputElement).value).toBe('me@example.com');
  });

  it('a 409 that is not a revision mismatch is shown as an error, with no reload', async () => {
    api.save.mockResolvedValue({ statusCode: 409, code: 'SOMETHING_ELSE', error: 'Conflict elsewhere' });
    renderEditor();
    fireEvent.change(screen.getByTestId('trust-editor-email'), { target: { value: 'me@example.com' } });
    fireEvent.click(screen.getByTestId('trust-editor-save'));
    expect((await screen.findByTestId('trust-editor-error')).textContent).toContain('Conflict elsewhere');
    expect(api.get).not.toHaveBeenCalled();
  });

  it('with no organization name, withdrawal falls back to typing UNPUBLISH', async () => {
    api.unpublish.mockResolvedValue({ statusCode: 200, data: { data: { changed: true, page: { ...PAGE, publishedAt: null } } } });
    render(<TrustPageEditor initialPage={PAGE} orgName="" />);
    fireEvent.click(screen.getByTestId('trust-editor-unpublish'));
    expect(screen.getByText('Type UNPUBLISH to confirm')).toBeTruthy();
    const confirm = screen.getByTestId('trust-editor-unpublish-confirm') as HTMLButtonElement;
    fireEvent.change(screen.getByTestId('trust-editor-unpublish-name'), { target: { value: 'UNPUBLISH' } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(api.unpublish).toHaveBeenCalledTimes(1));
  });

  it('withdrawing a page the provider already unpublished says so instead of "Withdrawn"', async () => {
    api.unpublish.mockResolvedValue({ statusCode: 200, data: { data: { changed: false, page: { ...PAGE, publishedAt: null, publicationRevision: 9 } } } });
    renderEditor();
    fireEvent.click(screen.getByTestId('trust-editor-unpublish'));
    fireEvent.change(screen.getByTestId('trust-editor-unpublish-name'), { target: { value: 'Acme Dental' } });
    fireEvent.click(screen.getByTestId('trust-editor-unpublish-confirm'));
    expect((await screen.findByTestId('trust-editor-already-withdrawn')).textContent).toMatch(/already/i);
    expect(screen.queryByTestId('trust-editor-withdrawn')).toBeNull();
  });
});

describe('TrustPageEditor — the provider saved meanwhile', () => {
  const value = (id: string) => (screen.getByTestId(`trust-editor-${id}`) as HTMLInputElement).value;
  const checked = (id: string) => (screen.getByTestId(`trust-editor-${id}`) as HTMLInputElement).checked;
  const type = (id: string, text: string) => fireEvent.change(screen.getByTestId(`trust-editor-${id}`), { target: { value: text } });
  const press = (id: string) => fireEvent.click(screen.getByTestId(`trust-editor-${id}`));
  const answer = (page: Partial<PortalTrustPageDraft>) => ({ statusCode: 200, data: { data: { page: { ...PAGE, ...page } } } });
  const refuseWith = (page: Partial<PortalTrustPageDraft>) => {
    api.save.mockResolvedValueOnce({ statusCode: 409, code: 'REVISION_MISMATCH', error: 'changed' });
    api.get.mockResolvedValueOnce(answer(page));
  };
  /** Presses Save and waits for its answer: the button is off while the request runs. */
  const saveAndSettle = async () => {
    const calls = api.save.mock.calls.length;
    press('save');
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(calls + 1));
    await waitFor(() => expect((screen.getByTestId('trust-editor-save') as HTMLButtonElement).disabled).toBe(false));
  };

  it('keeps every field the customer changed on top of the new version, and marks what the provider changed', async () => {
    renderEditor();
    type('website', 'https://mine.example.com');
    press('hide-endpoint_protection');
    refuseWith({ securityContactEmail: 'msp@example.com', showPercentages: true, hiddenControlIds: ['disk_encryption'], publicationRevision: 6 });
    await saveAndSettle();

    expect(value('website')).toBe('https://mine.example.com');
    expect(checked('hide-endpoint_protection')).toBe(true);
    expect(value('email')).toBe('msp@example.com');
    expect(checked('show-percentages')).toBe(true);
    expect(checked('hide-disk_encryption')).toBe(true);
    expect(checked('hide-dns_filtering')).toBe(false);
    for (const id of ['email', 'show-percentages', 'hide-disk_encryption', 'hide-dns_filtering']) {
      const mark = screen.getByTestId(`trust-editor-${id}-changed`);
      expect(mark).toHaveTextContent('Changed by your provider');
      expect(screen.getByTestId(`trust-editor-${id}`)).toHaveAccessibleDescription(/Changed by your provider/);
    }
    expect(screen.getByTestId('trust-editor-show-percentages')).toHaveAccessibleName('Show coverage percentages');
    for (const id of ['website', 'show-device-count', 'hide-endpoint_protection']) {
      expect(screen.queryByTestId(`trust-editor-${id}-changed`)).toBeNull();
    }
    const message = screen.getByTestId('trust-editor-conflict');
    expect(message).toHaveTextContent(/your changes are kept/i);
    // The Save button is at the foot; on a phone the message would be out of sight.
    expect(document.activeElement).toBe(message.parentElement);

    // The next save sends the customer's part only, on the new revision, and clears the marks.
    api.save.mockResolvedValueOnce(answer({ securityContactEmail: 'msp@example.com', websiteUrl: 'https://mine.example.com', publicationRevision: 7 }));
    await saveAndSettle();
    expect(api.save).toHaveBeenLastCalledWith({
      expectedRevision: 6,
      websiteUrl: 'https://mine.example.com',
      hiddenControlIds: ['disk_encryption', 'endpoint_protection'],
    });
    await screen.findByTestId('trust-editor-saved');
    expect(screen.queryByTestId('trust-editor-email-changed')).toBeNull();
  });

  it('the same field: shows the provider\'s value beside the customer\'s, and nothing is sent before a choice', async () => {
    renderEditor();
    type('email', 'me@example.com');
    refuseWith({ securityContactEmail: 'msp@example.com', publicationRevision: 6 });
    await saveAndSettle();
    expect(value('email')).toBe('me@example.com');
    expect(screen.getByTestId('trust-editor-email-theirs')).toHaveTextContent('msp@example.com');

    press('save');
    expect(await screen.findByTestId('trust-editor-choose')).toBeInTheDocument();
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(screen.getByTestId('trust-editor-email'));

    press('email-keep');
    expect(screen.queryByTestId('trust-editor-email-theirs')).toBeNull();
    expect(screen.queryByTestId('trust-editor-choose')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('trust-editor-email')); // the button under the finger is gone
    api.save.mockResolvedValueOnce(answer({ securityContactEmail: 'me@example.com', publicationRevision: 7 }));
    await saveAndSettle();
    expect(api.save).toHaveBeenLastCalledWith({ expectedRevision: 6, securityContactEmail: 'me@example.com' });
  });

  it('the same field: taking the provider\'s value leaves nothing to send', async () => {
    renderEditor();
    type('website', 'https://mine.example.com');
    refuseWith({ websiteUrl: null, publicationRevision: 6 });
    await saveAndSettle();
    expect(screen.getByTestId('trust-editor-website-theirs')).toHaveTextContent(/empty/i);
    press('website-take');
    expect(value('website')).toBe('');
    press('save');
    await screen.findByTestId('trust-editor-nochange');
    expect(api.save).toHaveBeenCalledTimes(1);
  });

  it('a second conflict: keeps the choice already made, and asks again only for a newer value', async () => {
    renderEditor();
    type('email', 'me@example.com');
    refuseWith({ securityContactEmail: 'msp@example.com', publicationRevision: 6 });
    await saveAndSettle();
    press('email-keep');

    refuseWith({ securityContactEmail: 'msp@example.com', showPercentages: true, publicationRevision: 8 });
    await saveAndSettle();
    expect(value('email')).toBe('me@example.com');
    expect(screen.queryByTestId('trust-editor-email-theirs')).toBeNull();
    expect(screen.getByTestId('trust-editor-show-percentages-changed')).toBeInTheDocument();

    refuseWith({ securityContactEmail: 'msp2@example.com', showPercentages: true, publicationRevision: 9 });
    await saveAndSettle();
    expect(value('email')).toBe('me@example.com');
    expect(screen.getByTestId('trust-editor-email-theirs')).toHaveTextContent('msp2@example.com');
    expect(screen.getByTestId('trust-editor-show-percentages-changed')).toBeInTheDocument(); // still not reviewed in a save
    press('email-keep');
    api.save.mockResolvedValueOnce(answer({ publicationRevision: 10 }));
    await saveAndSettle();
    expect(api.save).toHaveBeenLastCalledWith({ expectedRevision: 9, securityContactEmail: 'me@example.com' });
  });

  it.each([
    ['no answer at all', { error: 'Network error' }],
    ['a gateway timeout', { statusCode: 504, error: 'x' }],
  ])('a save whose answer is lost (%s) is not taken for a change by the provider', async (_name, lost) => {
    renderEditor();
    type('email', 'me@example.com');
    press('hide-endpoint_protection');
    api.save.mockResolvedValueOnce(lost);
    await saveAndSettle();
    expect(screen.getByTestId('trust-editor-error')).toHaveTextContent(/could not confirm/i);
    expect(value('email')).toBe('me@example.com');

    // It had arrived after all.
    refuseWith({ securityContactEmail: 'me@example.com', hiddenControlIds: ['dns_filtering', 'endpoint_protection'], publicationRevision: 5 });
    await saveAndSettle();
    expect(screen.getByTestId('trust-editor-saved')).toBeInTheDocument();
    expect(screen.queryByText('Changed by your provider')).toBeNull();
    press('save');
    await screen.findByTestId('trust-editor-nochange');
  });

  it('a lost answer, then another edit of the same field: the customer is not asked to choose between their own two values', async () => {
    renderEditor();
    type('email', 'first@example.com');
    api.save.mockResolvedValueOnce({ error: 'Network error' });
    await saveAndSettle();
    type('email', 'second@example.com');
    refuseWith({ securityContactEmail: 'first@example.com', websiteUrl: 'https://msp.example.com', publicationRevision: 6 });
    await saveAndSettle();
    expect(value('email')).toBe('second@example.com');
    expect(screen.queryByTestId('trust-editor-email-theirs')).toBeNull();
    expect(screen.getByTestId('trust-editor-website-changed')).toBeInTheDocument();
  });

  it('a late answer does not overwrite what was typed while the save was running', async () => {
    let finish!: (v: unknown) => void;
    api.save.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    renderEditor();
    type('email', 'me@example.com');
    press('save');
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
    press('save'); // a second click sends nothing
    type('website', 'https://late.example.com');
    finish(answer({ securityContactEmail: 'me@example.com', publicationRevision: 5 }));
    expect(await screen.findByTestId('trust-editor-saved')).toHaveTextContent(/not saved yet/i);
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(value('website')).toBe('https://late.example.com');
    expect(value('email')).toBe('me@example.com');
  });

  it('withdrawing the page keeps changes that are not saved yet', async () => {
    renderEditor();
    type('email', 'me@example.com');
    api.unpublish.mockResolvedValue(answer({ publishedAt: null, showPercentages: true, publicationRevision: 5 }));
    press('unpublish');
    type('unpublish-name', 'Acme Dental');
    press('unpublish-confirm');
    await screen.findByTestId('trust-editor-withdrawn');
    expect(value('email')).toBe('me@example.com');
    expect(screen.getByTestId('trust-editor-show-percentages-changed')).toBeInTheDocument();
  });

  it('a lost answer, then the change undone: asks for the version again instead of saying there is nothing to save', async () => {
    renderEditor();
    type('email', 'new@example.com');
    api.save.mockResolvedValueOnce({ error: 'Network error' });
    await saveAndSettle();
    type('email', 'sec@example.com'); // back to what was loaded, but the lost save had arrived
    api.get.mockResolvedValueOnce(answer({ securityContactEmail: 'new@example.com', publicationRevision: 5 }));
    press('save');
    await screen.findByTestId('trust-editor-conflict');
    expect(value('email')).toBe('sec@example.com');
    expect(screen.queryByTestId('trust-editor-email-theirs')).toBeNull();
    api.save.mockResolvedValueOnce(answer({ publicationRevision: 6 }));
    await saveAndSettle();
    expect(api.save).toHaveBeenLastCalledWith({ expectedRevision: 5, securityContactEmail: 'sec@example.com' });
  });

  it('a lost answer that had not arrived, then the change undone: really nothing to save', async () => {
    renderEditor();
    type('email', 'new@example.com');
    api.save.mockResolvedValueOnce({ error: 'Network error' });
    await saveAndSettle();
    type('email', 'sec@example.com');
    api.get.mockResolvedValueOnce(answer({}));
    press('save');
    await screen.findByTestId('trust-editor-nochange');
  });

  it('takes the mark off a field the customer then changes', async () => {
    renderEditor();
    type('website', 'https://mine.example.com');
    refuseWith({ securityContactEmail: 'msp@example.com', showPercentages: true, hiddenControlIds: [], publicationRevision: 6 });
    await saveAndSettle();
    type('email', 'me@example.com');
    press('show-percentages');
    press('hide-dns_filtering');
    expect(screen.queryByText('Changed by your provider')).toBeNull();

    refuseWith({ securityContactEmail: 'msp2@example.com', publicationRevision: 7 });
    await saveAndSettle();
    press('email-keep');
    expect(screen.queryByTestId('trust-editor-email-changed')).toBeNull();
  });

  it('does not take the focus from a field the customer is typing in', async () => {
    renderEditor();
    type('email', 'me@example.com');
    refuseWith({ showPercentages: true, publicationRevision: 6 });
    press('save');
    screen.getByTestId('trust-editor-website').focus();
    await screen.findByTestId('trust-editor-conflict');
    expect(document.activeElement).toBe(screen.getByTestId('trust-editor-website'));
  });

  it('brings every save result into view', async () => {
    renderEditor();
    type('email', 'me@example.com');
    api.save.mockResolvedValueOnce({ error: 'Network error' });
    await saveAndSettle();
    expect(document.activeElement).toBe(screen.getByTestId('trust-editor-error').parentElement);
    api.save.mockResolvedValueOnce(answer({ securityContactEmail: 'me@example.com', publicationRevision: 5 }));
    await saveAndSettle();
    expect(document.activeElement).toBe(screen.getByTestId('trust-editor-saved').parentElement);
  });
});
