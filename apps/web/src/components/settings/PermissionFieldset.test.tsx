import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import PermissionFieldset from './PermissionFieldset';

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
});
