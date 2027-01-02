import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { PathList } from './backupTabPrimitives';

it('the field for a path gives way to the button beside it on a phone', () => {
  render(<PathList items={[]} onAdd={vi.fn()} onRemove={vi.fn()} placeholder="C:\\Users" inputLabel="Folder" emptyLabel="None" />);
  expect(screen.getByRole('textbox', { name: 'Folder' })).toHaveClass('min-w-0', 'flex-1');
});
