import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('../../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })),
  useAuthStore: Object.assign((select: (s: unknown) => unknown) => select({ user: null }), { getState: () => ({ tokens: null }) }),
}));

import { BlockCard } from './QuoteBlockCard';

it('a pricing section says that its catalog opens, from the button and from the tab, and from nothing else', () => {
  const onOpenCatalog = vi.fn();
  const block = { id: 'b-1', quoteId: 'q-1', orgId: 'org-1', blockType: 'line_items', content: {}, sortOrder: 0, createdAt: '2026-06-01T00:00:00Z' };
  const props = {
    block, quoteId: 'q-1', orgId: 'org-1', lines: [], currency: 'EUR', taxRate: null, catalog: [], catalogStatus: 'loading',
    isPending: () => false, isLineSelected: () => false, moveTargets: [], canWrite: true, canCatalogWrite: true, onOpenCatalog,
  } as unknown as ComponentProps<typeof BlockCard>;
  render(<BlockCard {...props} />);
  fireEvent.click(screen.getByTestId('quote-block-add-line-toggle-b-1'));
  fireEvent.click(screen.getByTestId('quote-block-add-ai-lookup-b-1'));
  expect(onOpenCatalog).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId('quote-line-mode-b-1-catalog'));
  expect(onOpenCatalog).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByTestId('quote-line-mode-b-1-manual'));
  expect(onOpenCatalog).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByTestId('quote-block-add-catalog-b-1'));
  expect(onOpenCatalog).toHaveBeenCalledTimes(2);
});
