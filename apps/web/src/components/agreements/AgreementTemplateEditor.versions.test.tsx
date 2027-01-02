import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth, handleSessionExpired: vi.fn() }));
const denied = vi.hoisted(() => ({ value: '' }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: (r: string, a: string) => `${r}:${a}` !== denied.value }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../common/RichTextEditor', () => ({
  default: ({ value, onChange, testId }: { value: string; onChange: (v: string) => void; testId: string }) => (
    <textarea data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

import AgreementTemplateEditor from './AgreementTemplateEditor';

const version = (n: number, patch: object = {}) => ({
  id: `v${n}`, templateId: 'tpl-1', ownerScope: 'partner', orgId: null, partnerId: 'p1', versionNumber: n, status: 'published',
  sourceType: 'authored', bodyHtml: `<p>List text ${n}</p>`, mime: null, byteSize: null, sha256: null, declaredVariables: [],
  publishedAt: '2026-02-03T10:00:00Z', createdBy: 'u1', createdAt: '2026-01-02T10:00:00Z', ...patch,
});
const VERSIONS = [
  version(4, { status: 'draft', publishedAt: null }),
  version(3, { sourceType: 'uploaded', bodyHtml: null, mime: 'application/pdf' }),
  version(2),
  version(1, { createdBy: null }),
];
const template = { id: 'tpl-1', ownerScope: 'partner', orgId: null, partnerId: 'p1', name: 'MSA', description: null, status: 'active', createdBy: 'u1', createdAt: '', updatedAt: '', versions: VERSIONS };
const BASE = '/contracts/contract-templates/tpl-1';
let answer: Record<string, () => Response | Promise<Response>>;
const paths = () => fetchWithAuth.mock.calls.map(([url]) => String(url));

beforeEach(() => {
  denied.value = '';
  window.location.hash = '';
  answer = {
    [BASE]: () => Response.json({ data: template }),
    [`${BASE}/versions/v1`]: () => Response.json({ data: version(1, { createdBy: null, bodyHtml: '<p>Text of one {{client.name}}</p>' }) }),
    [`${BASE}/versions/v2`]: () => Response.json({ data: version(2, { bodyHtml: '<p>Text of two</p>' }) }),
    [`${BASE}/versions/v4`]: () => Response.json({ data: version(4, { bodyHtml: '<p>Text of four</p>' }) }),
    [`${BASE}/versions/v3/file`]: () => new Response('%PDF'),
    '/users/u1': () => Response.json({ id: 'u1', name: 'Alex Doe' }),
  };
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => answer[url]?.() ?? Response.json({}, { status: 404 }));
  showToast.mockReset();
});
afterEach(() => vi.restoreAllMocks());

const editor = async () => {
  render(<AgreementTemplateEditor templateId="tpl-1" />);
  return screen.findByTestId('template-body-editor') as Promise<HTMLTextAreaElement>;
};
const open = (n: number) => fireEvent.click(screen.getByTestId(`template-version-open-v${n}`));

describe('older versions of an agreement template', () => {
  it('opens a written version for reading and leaves the draft in the editor', async () => {
    const text = await editor();
    fireEvent.change(text, { target: { value: '<p>Unsaved</p>' } });
    open(2);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Text of two')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Version 2');
    expect(dialog).toHaveTextContent('Published');
    expect(await within(dialog).findByText('Alex Doe')).toBeInTheDocument();
    expect(dialog).toHaveTextContent(/not the version being edited/i);
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    expect(window.location.hash).toBe('#version=v2');
    expect(text.value).toBe('<p>Unsaved</p>');
    expect(paths().filter((p) => p === BASE)).toHaveLength(1);
    fireEvent.click(within(dialog).getByTestId('template-version-close'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.location.hash).toBe('');
    expect(text.value).toBe('<p>Unsaved</p>');
  });

  it('draws the text the way the preview does, with its variables as they were written', async () => {
    await editor();
    open(1);
    const body = await screen.findByTestId('template-version-text');
    expect(body).toHaveTextContent('Text of one {{client.name}}');
    expect(body).toHaveClass('prose', 'dark:prose-invert');
  });

  it('says that the version the editor started from is the saved text', async () => {
    await editor();
    open(4);
    expect(await screen.findByRole('dialog')).toHaveTextContent(/the text in the editor started from this version/i);
  });

  it('opens from a link', async () => {
    window.location.hash = '#version=v2';
    await editor();
    expect(await screen.findByText('Text of two')).toBeInTheDocument();
  });

  it('keeps the preview in the address, beside the open version', async () => {
    window.location.hash = '#preview=1';
    render(<AgreementTemplateEditor templateId="tpl-1" />);
    expect(await screen.findByTestId('template-preview')).toBeInTheDocument();
    open(2);
    expect(window.location.hash).toBe('#preview=1&version=v2');
    fireEvent.click(await screen.findByTestId('template-version-close'));
    fireEvent.click(screen.getByTestId('template-preview-toggle'));
    expect(screen.queryByTestId('template-preview')).toBeNull();
    expect(window.location.hash).toBe('');
    fireEvent.click(screen.getByTestId('template-preview-toggle'));
    expect(screen.getByTestId('template-preview')).toBeInTheDocument();
    expect(window.location.hash).toBe('#preview=1');
  });

  it('takes only its own part of the address away when it is closed', async () => {
    window.location.hash = '#other=1&version=v1';
    await editor();
    fireEvent.click(await screen.findByTestId('template-version-close'));
    expect(window.location.hash).toBe('#other=1');
  });

  it('says so when the linked version is not one of this template', async () => {
    window.location.hash = '#version=gone';
    await editor();
    expect(await screen.findByRole('dialog')).toHaveTextContent('This template has no such version.');
    expect(paths().some((p) => p.includes('/versions/'))).toBe(false);
  });

  it('never shows the answer for a version that is no longer open', async () => {
    let late!: (r: Response) => void;
    answer[`${BASE}/versions/v2`] = () => new Promise((resolve) => { late = resolve; });
    await editor();
    open(2);
    await waitFor(() => expect(late).toBeDefined());
    act(() => { window.location.hash = '#version=v1'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(await screen.findByText(/Text of one/)).toBeInTheDocument();
    await act(async () => { late(Response.json({ data: version(2, { bodyHtml: '<p>Text of two</p>' }) })); });
    expect(screen.queryByText('Text of two')).toBeNull();
    expect(screen.getByText(/Text of one/)).toBeInTheDocument();
  });

  it('says that the text could not be read, and reads it again', async () => {
    const good = answer[`${BASE}/versions/v2`]!;
    answer[`${BASE}/versions/v2`] = () => Response.json({ error: 'down' }, { status: 500 });
    await editor();
    open(2);
    await screen.findByTestId('template-version-error');
    answer[`${BASE}/versions/v2`] = good;
    fireEvent.click(within(screen.getByTestId('template-version-error')).getByRole('button'));
    expect(await screen.findByText('Text of two')).toBeInTheDocument();
  });

  it('names no author that is not recorded, and asks nothing the person may not read', async () => {
    denied.value = 'users:read';
    await editor();
    open(2);
    expect(await screen.findByTestId('template-version-author')).toHaveTextContent('Not shown to you');
    expect(paths()).not.toContain('/users/u1');
  });

  describe('an uploaded version', () => {
    const urls = () => {
      const create = vi.fn(() => 'blob:x');
      const revoke = vi.fn();
      Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
      return { create, revoke, click: vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {}) };
    };

    it('downloads the file on a press and gives the blob address back', async () => {
      const { create, revoke, click } = urls();
      const later = vi.spyOn(window, 'setTimeout');
      await editor();
      open(3);
      const button = await screen.findByTestId('template-version-download');
      expect(paths()).not.toContain(`${BASE}/versions/v3/file`);
      fireEvent.click(button);
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('MSA v3.pdf');
      expect(create).toHaveBeenCalledTimes(1);
      expect(revoke).not.toHaveBeenCalled();
      (later.mock.calls.find(([, wait]) => wait === 60_000)![0] as () => void)();
      expect(revoke).toHaveBeenCalledWith('blob:x');
    });

    it('drops a file that arrives after the version was closed', async () => {
      const { create } = urls();
      let late!: (r: Response) => void;
      answer[`${BASE}/versions/v3/file`] = () => new Promise((resolve) => { late = resolve; });
      await editor();
      open(3);
      fireEvent.click(await screen.findByTestId('template-version-download'));
      await waitFor(() => expect(late).toBeDefined());
      fireEvent.click(screen.getByTestId('template-version-close'));
      await act(async () => { late(new Response('%PDF')); });
      expect(create).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
    });

    it('says that the file could not be read', async () => {
      answer[`${BASE}/versions/v3/file`] = () => Response.json({ error: 'gone' }, { status: 404 });
      await editor();
      open(3);
      fireEvent.click(await screen.findByTestId('template-version-download'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    });
  });
});
