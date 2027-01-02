import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '../../lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import RemediationSuggestionsPanel from './RemediationSuggestionsPanel';
import type { RemediationSuggestion } from './suggestionRowModel';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const request = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), { status });

const base: RemediationSuggestion = {
  id: 'script', sourceType: 'alert', sourceId: 'a-1', deviceId: 'd-1', targetType: 'script', scriptId: 's-1',
  scriptTemplateId: null, playbookId: null, title: 'Clean the disk', rationale: 'The disk is full.', expectedAction: 'Runs the script.',
  riskTier: 'low', status: 'accepted', confidence: 0.9, parameters: {}, targetDeviceIds: ['d-1'],
  elevationRequestId: null, scriptExecutionId: null, origin: 'ai_research',
};
const suggestions: RemediationSuggestion[] = [
  { ...base, outcome: { state: 'verified', stateReason: null, humanVote: null } },
  { ...base, id: 'risky', title: 'Restart the server', riskTier: 'high' },
  { ...base, id: 'steps', title: 'Look at the fan', targetType: 'manual_steps', scriptId: null, parameters: { steps: ['Open the case'] }, evidence: { aiWritten: true } },
  { ...base, id: 'draft', title: 'Write a script', targetType: 'script_draft', scriptId: null, status: 'suggested' },
];

const signIn = (grants: string[] | undefined, canManagePartnerWide = true) =>
  useAuthStore.setState({
    user: {
      id: 'u-1', email: 'reader@example.com', name: 'Reader', canManagePartnerWide,
      permissions: grants?.map((grant) => ({ resource: grant.split(':')[0]!, action: grant.split(':')[1]! })),
    } as never,
  });

let research: unknown = null;
let listed = suggestions;
const show = () => render(<RemediationSuggestionsPanel sourceType="alert" sourceId="a-1" orgId="org-1" />);
const button = (name: RegExp) => screen.queryAllByRole('button', { name });

/** What PATCH, execute, elevation-request, vote and done ask for. */
const RUN_BUTTONS = [/^Accept$/, /^Edit$/, /^Deny$/, /^Execute$/, /^Request approval$/i, /^Worked$/i, /did(n't| not) work/i, /done/i];

describe('RemediationSuggestionsPanel offers what the routes grant', () => {
  beforeEach(() => {
    research = null;
    listed = suggestions;
    request.mockReset();
    request.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/remediation-suggestions/memory')) return json({ data: { proven: [], similar: [] } });
      if (url.startsWith('/remediation-suggestions/research')) return json({ data: research });
      if (url.startsWith('/remediation-suggestions?')) return json({ data: listed });
      if (url === '/fix-memory/instructions') return json({ data: [] });
      return json({}, 404);
    });
  });

  it('shows a reader the suggestions, and none of the buttons that the server refuses', async () => {
    signIn(['alerts:read', 'devices:read', 'scripts:read']);
    show();
    expect(await screen.findByText('Clean the disk')).toBeInTheDocument();
    expect(screen.getByText('Open the case')).toBeInTheDocument();
    for (const name of RUN_BUTTONS) expect(button(name), String(name)).toHaveLength(0);
    expect(screen.queryByTestId('suggestion-done-reviewed-steps')).toBeNull();
    expect(screen.queryByTestId('suggestion-save-reviewed-steps')).toBeNull();
    expect(screen.queryByTestId('suggestion-draft-draft')).toBeNull();
    expect(screen.queryByTestId('research-deeper')).toBeNull();
    // No empty row in place of the buttons.
    expect(screen.queryByTestId('suggestion-actions-script')).toBeNull();
    // POST /generate asks for devices:read only.
    expect(screen.getByTestId('suggestions-generate')).toBeEnabled();
  });

  it('gives a person who runs scripts everything but the two steps that write one', async () => {
    signIn(['devices:read', 'scripts:execute', 'ai_sessions:use']);
    show();
    await screen.findByText('Clean the disk');
    for (const name of RUN_BUTTONS) expect(button(name).length, String(name)).toBeGreaterThan(0);
    expect(screen.getByTestId('research-deeper')).toBeEnabled();
    expect(screen.queryByTestId('suggestion-draft-draft')).toBeNull();
    expect(screen.queryByTestId('suggestion-save-reviewed-steps')).toBeNull();
  });

  it('runs a built-in action, or asks for its approval, only with devices:execute as well', async () => {
    const builtin: RemediationSuggestion = { ...base, title: 'Restart the service', targetType: 'builtin_action', builtinAction: 'restart_service', scriptId: null };
    listed = [{ ...builtin, id: 'ready' }, { ...builtin, id: 'approve', riskTier: 'high' }];
    signIn(['devices:read', 'scripts:execute']);
    const without = show();
    await waitFor(() => expect(button(/^Accept$/).length).toBeGreaterThan(0));
    expect(button(/Restart a service/)).toHaveLength(0);
    expect(button(/^Request approval$/i)).toHaveLength(0);
    without.unmount();

    signIn(['devices:read', 'devices:execute', 'scripts:execute']);
    show();
    await waitFor(() => expect(button(/Restart a service/).length).toBeGreaterThan(0));
    expect(button(/^Request approval$/i).length).toBeGreaterThan(0);
  });

  it('drafting a script asks for scripts:write, and keeping reviewed steps for all organizations as well', async () => {
    signIn(['devices:read', 'scripts:write']);
    const all = show();
    expect(await screen.findByTestId('suggestion-draft-draft')).toBeEnabled();
    expect(screen.getByTestId('suggestion-save-reviewed-steps')).toBeEnabled();
    expect(button(/^Accept$/)).toHaveLength(0);
    all.unmount();

    signIn(['devices:read', 'scripts:write'], false);
    show();
    expect(await screen.findByTestId('suggestion-draft-draft')).toBeEnabled();
    expect(screen.queryByTestId('suggestion-save-reviewed-steps')).toBeNull();
  });

  it('says that research failed, and offers the retry only to a person who may ask for it', async () => {
    research = { status: 'failed', depth: 'quick' };
    signIn(['devices:read']);
    const reader = show();
    expect(await screen.findByTestId('research-state-failed')).toBeInTheDocument();
    expect(screen.queryByTestId('research-retry')).toBeNull();
    reader.unmount();

    signIn(['devices:read', 'ai_sessions:use']);
    show();
    expect(await screen.findByTestId('research-retry')).toBeEnabled();
  });

  it('is not there without devices:read, which every read of it asks for', async () => {
    signIn(['alerts:read']);
    const { container } = show();
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    expect(request).not.toHaveBeenCalled();
  });

  it('draws nothing that goes away again while the permissions are not known', async () => {
    signIn(undefined);
    const { container } = show();
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
    act(() => signIn(['*:*']));
    await waitFor(() => expect(button(/^Accept$/).length).toBeGreaterThan(0));
    fireEvent.click(screen.getByTestId('suggestion-save-reviewed-steps'));
    expect(screen.getByTestId('suggestion-reviewed-title-steps')).toHaveValue('Look at the fan');
  });
});
