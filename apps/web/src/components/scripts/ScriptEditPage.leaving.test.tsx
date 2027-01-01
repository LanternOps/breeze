/** Leaving the script editor with unsaved edits: the page's own links ask in the page, not with the browser's box. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { useAuthStore } from '../../stores/auth';
import { useUnsavedGuard } from '../settings/partnerSettings/useUnsavedGuard';
import ScriptEditPage from './ScriptEditPage';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<object>()), fetchWithAuth }));
vi.mock('@/lib/authScope', async (orig) => ({ ...(await orig<object>()), useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner' } }) }));
type FormProps = { onDirtyChange: (dirty: boolean) => void; discarded?: boolean };
let form: FormProps;
// The form with its real guard, and without its editor.
vi.mock('./ScriptForm', () => ({
  default: function Form(props: FormProps & { dirty?: boolean }) {
    form = props;
    useUnsavedGuard(dirty && !props.discarded, 'Leave? (browser)');
    return <a href="/devices/d1#scripts/e1">Run</a>;
  },
}));
let dirty = false;
const edit = () => { dirty = true; act(() => form.onDirtyChange(true)); };
const question = () => screen.queryByTestId('settings-discard-dialog');
// Stands for the browser and Astro's router: what reaches them leaves the page.
const left = vi.fn();
const onLeave = (e: MouseEvent) => {
  const link = (e.target as Element).closest('a');
  if (link && !e.defaultPrevented) left(link.getAttribute('href'));
  if (link) e.preventDefault(); // jsdom cannot go there
};

beforeEach(() => {
  dirty = false;
  left.mockReset();
  vi.mocked(navigateTo).mockReset();
  document.addEventListener('click', onLeave);
  vi.spyOn(window, 'confirm').mockReset().mockReturnValue(false);
  fetchWithAuth.mockReset().mockImplementation(async (url: string) => (url === '/scripts/s1'
    ? new Response(JSON.stringify({ id: 's1', name: 'Cleanup', language: 'bash', osTypes: ['linux'], content: 'echo hi', orgId: 'o1', partnerId: 'p1', isSystem: false }))
    : new Response('{}', { status: 404 })));
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  return () => document.removeEventListener('click', onLeave);
});
const show = async (scriptId?: string) => { render(<ScriptEditPage scriptId={scriptId} />); await screen.findByRole('link', { name: 'Run' }); };

describe('leaving the script editor through a link of the page', () => {
  it.each([
    ['s1', 'Scripts', '/scripts'],
    ['s1', 'Execution History', '/scripts/s1/executions'],
    ['s1', 'Run', '/devices/d1#scripts/e1'],
    [undefined, 'Scripts', '/scripts'],
  ])('script %s, "%s": asks in the page; Stay keeps the edits, Discard goes there', async (scriptId, name, href) => {
    await show(scriptId);
    edit();
    fireEvent.click(screen.getByRole('link', { name }));
    expect(question()).toBeInTheDocument();
    expect(window.confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(question()).toBeNull();
    expect(navigateTo).not.toHaveBeenCalled();
    expect(form.discarded).toBe(false);

    fireEvent.click(screen.getByRole('link', { name }));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith(href));
    expect(navigateTo).toHaveBeenCalledTimes(1);
    expect(form.discarded).toBe(true);
    expect(window.confirm).not.toHaveBeenCalled();
    expect(left).not.toHaveBeenCalled();
  });

  it('an open question keeps the place it was asked for, also when a copy is done meanwhile', async () => {
    let answer: (r: Response) => void = () => {};
    await show('s1');
    fetchWithAuth.mockImplementation((_url: string, init?: RequestInit) => (init?.method === 'POST'
      ? new Promise<Response>((resolve) => { answer = resolve; }) : Promise.resolve(new Response('{}', { status: 404 }))));
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/scripts/s1/clone', expect.anything()));
    edit();
    fireEvent.click(screen.getByRole('link', { name: 'Scripts' }));
    expect(question()).toBeInTheDocument();
    await act(async () => answer(new Response(JSON.stringify({ id: 's9' }), { status: 201 })));
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/scripts'));
    expect(navigateTo).toHaveBeenCalledTimes(1);
  });

  it('without edits, and into a new tab, the link works as it always does', async () => {
    await show('s1');
    fireEvent.click(screen.getByRole('link', { name: 'Scripts' }));
    expect(left).toHaveBeenLastCalledWith('/scripts');
    edit();
    fireEvent.click(screen.getByRole('link', { name: 'Scripts' }), { ctrlKey: true });
    expect(left).toHaveBeenCalledTimes(2);
    expect(question()).toBeNull();
  });
});
