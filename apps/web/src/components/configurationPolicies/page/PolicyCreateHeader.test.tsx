import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../ConfigPolicyCreatePage', () => ({ default: () => null, eligibleParentsUrl: () => null }));
import PolicyCreateHeader from './PolicyCreateHeader';
import type { PolicyDraftApi } from './usePolicyDraft';

const draft = {
  kind: 'org', creating: false, nameError: null, ownerError: null,
  draft: { name: '', description: '', owner: { kind: 'org', orgId: 'o1' }, parent: null },
} as unknown as PolicyDraftApi;

describe('PolicyCreateHeader', () => {
  it('has the header of every page: title with its state, what it means, and Activate at its side', () => {
    const onActivate = vi.fn();
    render(<PolicyCreateHeader draft={draft} organizations={[{ id: 'o1', name: 'Acme' }]} onActivate={onActivate} />);
    const header = screen.getByTestId('config-policy-create-page-header');
    expect(header).toContainElement(screen.getByRole('heading', { level: 1 }));
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/Inactive$/);
    expect(header).toContainElement(screen.getByTestId('config-policy-activate'));
    screen.getByTestId('config-policy-activate').click();
    expect(onActivate).toHaveBeenCalledOnce();
  });
});
