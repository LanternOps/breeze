import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../deliverables/DeliverableTable', () => ({ default: () => <div /> }));

import ContractDeliverablesSection from './ContractDeliverablesSection';

it('lets the three buttons go under the title and under each other on a narrow screen', () => {
  render(<ContractDeliverablesSection contractId="c-1" orgId="org-1" contractIsDraft />);
  // jsdom has no layout; the width itself is measured in a browser.
  const buttons = screen.getByTestId('contract-deliverables-add').parentElement!;
  expect(buttons.children).toHaveLength(3);
  expect(buttons).toHaveClass('flex-wrap');
  expect(buttons.parentElement).toHaveClass('flex-wrap');
});
