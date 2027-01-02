import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import '@/lib/i18n';
import PermissionFieldset, { ReadOnlyNote } from './PermissionFieldset';

/** The look itself is measured in `styles/globals.lockedFields.test.ts`. */
describe('PermissionFieldset', () => {
  it('a field that cannot be changed gets the look of a locked one, an open one does not', () => {
    const form = (allowed: boolean) => <PermissionFieldset allowed={allowed} className="contents"><input aria-label="Name" /></PermissionFieldset>;
    const { rerender } = render(form(false));
    const field = screen.getByLabelText('Name');
    expect(field).toBeDisabled();
    expect(field.closest('.locked-fields')).not.toBeNull();
    rerender(form(true));
    // The same field: no typed text is lost when the answer about the permission arrives.
    expect(screen.getByLabelText('Name')).toBe(field);
    expect(field).toBeEnabled();
    expect(field.closest('.locked-fields')).toBeNull();
  });

  it('leaves its distance to the form around it: a margin of its own would win over `space-y-*`', () => {
    render(<PermissionFieldset allowed><input aria-label="Name" /></PermissionFieldset>);
    expect(screen.getByRole('group').className).not.toMatch(/(^|\s)-?m[trblxyse]?-/);
  });
});

describe('ReadOnlyNote', () => {
  it('says its own sentence about settings, or the one it is given', () => {
    const { rerender } = render(<ReadOnlyNote allowed={false} />);
    expect(screen.getByTestId('settings-read-only')).toHaveTextContent(/settings/);
    rerender(<ReadOnlyNote allowed={false} text="This script belongs to your provider." />);
    expect(screen.getByTestId('settings-read-only').textContent).toBe('This script belongs to your provider.');
    rerender(<ReadOnlyNote allowed text="This script belongs to your provider." />);
    expect(screen.queryByTestId('settings-read-only')).toBeNull();
  });
});
