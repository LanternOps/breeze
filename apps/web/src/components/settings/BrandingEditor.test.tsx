import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

import BrandingEditor from './BrandingEditor';
import { chooseFileByKeyboard, loadHiddenClass } from '../shared/form/fileFieldTestKit';

describe('BrandingEditor: a person without a mouse can upload', () => {
  let unloadHiddenClass: () => void;
  beforeEach(() => {
    unloadHiddenClass = loadHiddenClass();
    URL.createObjectURL = vi.fn(() => 'blob:http://localhost/abc');
    URL.revokeObjectURL = vi.fn();
  });
  afterEach(() => unloadHiddenClass());

  it.each([
    ['logoLight', 'Light mode logo'],
    ['logoDark', 'Dark mode logo'],
    ['favicon', 'Browser icon'],
  ])('reaches the upload for %s with Tab and is told which image it is', async (target, title) => {
    render(<BrandingEditor />);
    const input = await screen.findByTestId(`branding-upload-${target}`);
    await chooseFileByKeyboard(`branding-upload-${target}`, new File(['x'], `${target}.png`, { type: 'image/png' }));

    expect(input).toHaveAccessibleName('Upload');
    expect(input).toHaveAccessibleDescription(title);
    // The input itself cannot be seen, so its label shows where the focus is.
    expect(input.closest('label')).toHaveClass('focus-within:ring-2', 'focus-within:ring-ring');
    expect(await screen.findByText(new RegExp(`${target}\.png`))).toBeInTheDocument();
  });
});
