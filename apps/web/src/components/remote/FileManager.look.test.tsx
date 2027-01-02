import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FileManager from './FileManager';
import { expectReadable } from '../../testUtils/themeContrast';

const mockFetchWithAuth = vi.fn();
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: (...args: unknown[]) => mockFetchWithAuth(...args),
  registerOrgIdProvider: vi.fn(),
}));

const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

beforeEach(() => {
  mockFetchWithAuth.mockReset();
  mockFetchWithAuth.mockImplementation(async (url: string) => {
    const { pathname } = new URL(url, 'http://x');
    if (pathname.endsWith('/trash')) return answer({ data: [{ trashId: 't1', originalPath: '/A/old.txt', deletedAt: '2026-12-01T10:00:00Z', isDirectory: false, sizeBytes: 1 }] });
    if (pathname.endsWith('/files')) return answer({ data: [{ name: 'a1.txt', path: '/A/a1.txt', type: 'file', size: 1 }], path: '/A' });
    return answer({ data: [] });
  });
});

const open = async () => {
  render(<FileManager deviceId="device-1" deviceHostname="host-1" initialPath="/A" osType="linux" />);
  return screen.findByText('a1.txt');
};
const button = (name: string | RegExp) => screen.getByRole('button', { name });

// jsdom has no layout. In a browser of 360 px "Upload" reached to 443 px and "Empty Trash" to 399, and the card cut them.
describe('the File Browser on a phone', () => {
  it('wraps the buttons of its head and keeps each as wide as its words', async () => {
    await open();
    const row = button('Upload').parentElement!;
    expect(row).toHaveClass('flex-wrap', '[&>button]:shrink-0');
    expect(row.parentElement).toHaveClass('flex-wrap', 'gap-2');
  });

  it('wraps the buttons of the trash in the same way', async () => {
    await open();
    fireEvent.click(button('Trash'));
    expect((await screen.findByRole('button', { name: 'Empty Trash' })).parentElement).toHaveClass('flex-wrap', '[&>button]:shrink-0');
  });
});

describe('the File Browser can be read in light and dark mode', () => {
  it.each(['Trash', /^Activity/])('the pressed button %s', async (name) => {
    await open();
    fireEvent.click(button(name));
    expectReadable(String(name), button(name).className, [], ['card']);
  });

  it('the menu of a file', async () => {
    fireEvent.contextMenu(await open());
    const items = ['Copy To', 'Move To', 'Delete', 'Download'].map((name) => screen.getAllByRole('button', { name }).at(-1)!);
    const menu = items[0]!.parentElement!;
    expect(menu).toHaveClass('fixed', 'bg-popover');
    for (const item of items) {
      expect(item.parentElement).toBe(menu);
      expectReadable(item.textContent!, item.className, [menu.className], ['card']);
    }
    for (const el of [menu, ...menu.querySelectorAll('*')]) expect(el.getAttribute('class') ?? '').not.toMatch(/-(gray|red)-\d/);
  });
});
