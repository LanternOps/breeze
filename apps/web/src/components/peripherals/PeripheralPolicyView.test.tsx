import { render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { PeripheralPolicyView } from './PeripheralPolicyView';
import type { PeripheralPolicy } from './peripheralView';

it('the facts of a policy are a part that the keyboard can scroll', () => {
  const policy = { id: 'p1', name: 'USB storage', deviceClass: 'storage', action: 'block', isActive: true, targetType: 'organization', targetIds: {}, exceptions: [] } as unknown as PeripheralPolicy;
  render(<PeripheralPolicyView policy={policy} note="" onClose={vi.fn()} />);
  const facts = within(screen.getByTestId('peripheral-policy-view')).getByRole('region', { name: 'USB storage' });
  facts.focus();
  expect(facts).toHaveFocus();
});
