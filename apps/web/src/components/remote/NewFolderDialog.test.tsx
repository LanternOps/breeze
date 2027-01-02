import '@testing-library/jest-dom/vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import NewFolderDialog from './NewFolderDialog';

const cancel = () => screen.getByRole('button', { name: 'Cancel' });

describe('NewFolderDialog asks before it closes', () => {
  const setUp = () => {
    const onClose = vi.fn();
    const props = { open: true, parentPath: '/srv', existingNames: [], busy: false, onSubmit: vi.fn(), onClose };
    const { rerender } = render(<NewFolderDialog {...props} />);
    return { onClose, window: { named: 'New folder', onClose, cancel }, again: (over: object) => rerender(<NewFolderDialog {...props} {...over} />) };
  };

  it('with a typed name, and not without one', async () => {
    const { window } = setUp();
    expectClosesFreely(window);
    fireEvent.change(screen.getByTestId('new-folder-name'), { target: { value: 'reports' } });
    await expectAsks(window);
  });

  it('stays while the folder is made, and keeps the name after a refusal', () => {
    const { window, again } = setUp();
    fireEvent.change(screen.getByTestId('new-folder-name'), { target: { value: 'reports' } });
    again({ busy: true });
    expectStays(window);
    again({ busy: false });
    expect(screen.getByTestId('new-folder-name')).toHaveValue('reports');
  });
});
