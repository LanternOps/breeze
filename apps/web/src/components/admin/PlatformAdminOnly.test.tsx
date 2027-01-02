import type { ComponentType } from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuth(...args),
}));

import AiKillSwitch from './AiKillSwitch';
import AiModels from './AiModels';
import LlmProviderCatalog from './LlmProviderCatalog';
import PatchAdvisoriesAdmin from './PatchAdvisoriesAdmin';
import ThirdPartyCatalog from './ThirdPartyCatalog';
import TrustActionPage from './TrustActionPage';
import WispAdminPage from './WispAdminPage';

const PAGES: [testId: string, title: string, page: ComponentType][] = [
  ['llm-catalog-requires-platform-admin', 'LLM Provider Catalog', LlmProviderCatalog],
  ['ai-models-requires-platform-admin', 'AI models', AiModels],
  ['ai-kill-switch-requires-platform-admin', 'AI Kill Switch', AiKillSwitch],
  ['catalog-requires-platform-admin', 'Third-Party Package Catalog', ThirdPartyCatalog],
  ['wisp-admin-locked', 'Wisp', WispAdminPage],
  ['patch-advisories-unauthorized', 'Patch advisories', PatchAdvisoriesAdmin],
  ['trust-action-requires-platform-admin', 'Partner trust action', TrustActionPage],
];

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async () => new Response(JSON.stringify({ error: 'platform admin access required' }), { status: 403 }));
});

describe('a page of the administration, for a person who is no platform administrator', () => {
  it.each(PAGES)('%s: the title "%s", the one sentence, and nothing to press', async (testId, title, Page) => {
    render(<Page />);
    const view = await screen.findByTestId(testId);
    expect(view).toHaveAttribute('role', 'alert');
    expect(view).toHaveTextContent('Access denied');
    expect(view).toHaveTextContent('Only platform administrators can open this page.');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title);
    expect(screen.queryByText(/sign in/i)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
