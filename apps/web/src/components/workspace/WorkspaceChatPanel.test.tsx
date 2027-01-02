import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageAsks } from '@/lib/__tests__/windowAsks';

// Captures the props the panel forwards, so the tab-id closure on
// onIntentDecided can be asserted against the RENDERED tab.
const messagesHarness = vi.hoisted(() => ({ props: null as Record<string, any> | null }));
vi.mock('../ai/AiChatMessages', () => ({
  default: (props: Record<string, any>) => {
    messagesHarness.props = props;
    return <div />;
  },
}));
const inputHarness = vi.hoisted(() => ({ props: null as Record<string, any> | null }));
vi.mock('../ai/AiChatInput', () => ({
  default: (props: Record<string, any>) => {
    inputHarness.props = props;
    return <div />;
  },
}));
vi.mock('./WorkspaceSessionChips', () => ({
  default: (props: Record<string, any>) => <div data-testid="chips" data-props={JSON.stringify(props)} />,
}));
const lookup = vi.hoisted(() => ({ firstLookState: 'looking' as string, kind: 'grant' as string }));
vi.mock('@/lib/wispSession', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/wispSession')>()),
  // A tab knows only its grant id: the welcome asks the grant how its first look stands.
  findActiveWispGrant: async () => (lookup.kind === 'grant'
    ? { kind: 'grant', grant: { grantId: 'g', firstLookState: lookup.firstLookState } }
    : { kind: 'unknown' }),
}));
vi.mock('../ai/AiContextBadge', () => ({ default: () => <div /> }));
vi.mock('../ai/AiCostIndicator', () => ({ default: () => <div /> }));

const store = {
  sendMessage: vi.fn(),
  approveExecution: vi.fn(),
  clearPendingApproval: vi.fn(),
  approvePlan: vi.fn(),
  abortPlan: vi.fn(),
  pauseAi: vi.fn(),
  interruptResponse: vi.fn(),
  clearError: vi.fn(),
  draftTicketFromChat: vi.fn(),
  saveTicketFromChat: vi.fn(),
  setComposerDraft: vi.fn(),
  retryLastTurn: vi.fn(),
  retryRestoreTab: vi.fn(),
};

vi.mock('@/stores/workspaceStore', () => ({ useWorkspaceStore: () => store }));

const grants = vi.hoisted(() => ({ current: new Set(['tickets:write']) }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => grants.current.has(`${r}:${a}`) }),
}));
import WorkspaceChatPanel from './WorkspaceChatPanel';
import { useOrgStore } from '@/stores/orgStore';

const baseTab = (over = {}) => ({
  id: 't',
  sessionId: 's1',
  messages: [],
  pageContext: null,
  error: null,
  isLoading: false,
  isStreaming: false,
  isInterrupting: false,
  pendingApproval: null,
  pendingPlan: null,
  activePlan: null,
  approvalMode: 'auto',
  isPaused: false,
  ...over,
});

// #9429: the notification bell (states tested in AiNotifyToggle.test.tsx).
vi.mock('../ai/AiNotifyToggle', () => ({ default: () => <span data-testid="ai-notify-toggle" /> }));
describe('WorkspaceChatPanel - notification bell (#9429)', () => {
  it('mounts the bell in the panel header', () => {
    render(<WorkspaceChatPanel tab={baseTab() as any} />);
    expect(screen.getByTestId('ai-notify-toggle')).toBeInTheDocument();
  });
});

describe('WorkspaceChatPanel - Try again (#9428)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('retries the failed turn for its own tab', () => {
    const retryTarget = { sessionId: 's1', content: 'hi', code: 'timeout', detail: null, mode: 'retry', error: 'Timed out' };
    render(<WorkspaceChatPanel tab={baseTab({ error: 'Timed out', retryTarget }) as any} />);
    fireEvent.click(screen.getByTestId('ai-error-retry'));
    expect(store.retryLastTurn).toHaveBeenCalledWith('t');
  });
});

describe('WorkspaceChatPanel - Create Ticket button', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('disables the button until there is an assistant message', () => {
    render(<WorkspaceChatPanel tab={baseTab({ messages: [{ role: 'user', content: 'hi' }] }) as any} />);

    expect(screen.getByRole('button', { name: /create ticket/i })).toBeDisabled();
  });

  it('enables the button once an assistant message exists', () => {
    render(
      <WorkspaceChatPanel
        tab={baseTab({
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'done' },
          ],
        }) as any}
      />,
    );

    expect(screen.getByRole('button', { name: /create ticket/i })).toBeEnabled();
  });

  it('opens the modal and drafts a ticket when the enabled button is clicked', async () => {
    store.draftTicketFromChat.mockResolvedValueOnce({
      subject: 'Outlook would not open',
      problemSummary: 'Outlook would not start.',
      resolutionSummary: '',
      suggestedStatus: 'open',
      suggestedTimeMinutes: 10,
      elapsedMinutes: 12,
      orgId: 'o1',
      orgName: 'Acme',
      deviceId: null,
      deviceHostname: null,
    });

    render(
      <WorkspaceChatPanel
        tab={baseTab({
          messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'done' },
          ],
        }) as any}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /create ticket/i }));

    await waitFor(() => expect(store.draftTicketFromChat).toHaveBeenCalledWith('t'));
    expect(screen.getByTestId('create-ticket-from-chat-modal')).toBeInTheDocument();
  });
});

describe('WorkspaceChatPanel - onIntentDecided', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    messagesHarness.props = null;
  });

  it('forwards onIntentDecided as clearPendingApproval bound to the rendered tab id', () => {
    render(<WorkspaceChatPanel tab={baseTab({ id: 'tab-b' }) as any} />);

    messagesHarness.props!.onIntentDecided();

    // The multi-tab failure mode is clearing the wrong tab: assert the id, not
    // just that the action fired.
    expect(store.clearPendingApproval).toHaveBeenCalledWith('tab-b');
    expect(store.clearPendingApproval).toHaveBeenCalledTimes(1);
  });

  it('does not clear anything on render alone', () => {
    render(<WorkspaceChatPanel tab={baseTab() as any} />);

    expect(store.clearPendingApproval).not.toHaveBeenCalled();
  });
});

describe('WorkspaceChatPanel - move to the side panel, draft, chips (#9840 W3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    inputHarness.props = null;
  });

  it('the header "Continue in side panel" button calls onContinueInPanel; Create Ticket stays unique', () => {
    const onContinueInPanel = vi.fn();
    render(<WorkspaceChatPanel tab={baseTab() as any} onContinueInPanel={onContinueInPanel} />);
    fireEvent.click(screen.getByTestId('workspace-continue-in-panel'));
    expect(onContinueInPanel).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('workspace-continue-in-panel')).toHaveTextContent('Continue in side panel');
    expect(screen.getAllByRole('button', { name: /create ticket/i })).toHaveLength(1);
  });

  it('no header move button for a tab without a session', () => {
    render(<WorkspaceChatPanel tab={baseTab({ sessionId: null }) as any} onContinueInPanel={vi.fn()} />);
    expect(screen.queryByTestId('workspace-continue-in-panel')).toBeNull();
  });

  it('errorAction continue_in_panel → the banner offers the side panel', () => {
    const onContinueInPanel = vi.fn();
    render(
      <WorkspaceChatPanel
        tab={baseTab({ error: 'Continue in side panel to choose a model', errorAction: 'continue_in_panel' }) as any}
        onContinueInPanel={onContinueInPanel}
      />,
    );
    const banner = screen.getByTestId('workspace-error-banner');
    expect(banner).toHaveTextContent('Continue in side panel to choose a model');
    fireEvent.click(screen.getByTestId('workspace-error-continue-in-panel'));
    expect(onContinueInPanel).toHaveBeenCalledTimes(1);
  });

  it('a plain error shows no banner action', () => {
    render(<WorkspaceChatPanel tab={baseTab({ error: 'Failed to send message', errorAction: null }) as any} onContinueInPanel={vi.fn()} />);
    expect(screen.getByTestId('workspace-error-banner')).toHaveTextContent('Failed to send message');
    expect(screen.queryByTestId('workspace-error-continue-in-panel')).toBeNull();
  });

  // Wisp companion W01 (#10211, spec D3): the Breeze AI page gets the same
  // thread look as the Wisp home: reading width and time dividers.
  it('renders the thread at reading width with time dividers, and the composer in the same column', () => {
    const { container } = render(<WorkspaceChatPanel tab={baseTab() as any} />);
    expect(messagesHarness.props).toMatchObject({ layout: 'page', showTimeDividers: true });
    expect(messagesHarness.props!.assistantLabel).toBeUndefined();
    expect(container.querySelector('[data-testid="workspace-composer"]')?.className).toContain('max-w-3xl');
  });

  it('the composer is controlled by the tab’s draft', () => {
    render(<WorkspaceChatPanel tab={baseTab({ id: 'tab-c', composerDraft: 'carried over' }) as any} />);
    expect(inputHarness.props!.value).toBe('carried over');
    inputHarness.props!.onValueChange('next');
    expect(store.setComposerDraft).toHaveBeenCalledWith('tab-c', 'next');
  });

  it('shows the joined-mid-response line only while joinedMidResponse', () => {
    const { rerender } = render(<WorkspaceChatPanel tab={baseTab({ joinedMidResponse: true }) as any} />);
    expect(screen.getByTestId('workspace-joined-mid-response')).toHaveTextContent(
      'Joined mid-response. The full reply appears when it finishes.',
    );
    rerender(<WorkspaceChatPanel tab={baseTab({ joinedMidResponse: false }) as any} />);
    expect(screen.queryByTestId('workspace-joined-mid-response')).toBeNull();
  });

  it('passes the tab’s chip fields to WorkspaceSessionChips', () => {
    render(<WorkspaceChatPanel tab={baseTab({ orgId: 'o1', deviceLabel: 'h1', m365ConnectionId: 'c1' }) as any} />);
    expect(JSON.parse(screen.getByTestId('chips').getAttribute('data-props')!)).toEqual({
      orgId: 'o1', deviceLabel: 'h1', m365ConnectionId: 'c1',
    });
  });
});

describe('WorkspaceChatPanel - chat mode label (#10142)', () => {
  it('says Wisp for a tab under a Wisp grant', () => {
    render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'wisp', grantId: 'g', orgId: 'o' } }) as any} />);
    expect(screen.getByTestId('workspace-chat-mode')).toHaveTextContent('Wisp');
    expect(screen.getByTestId('workspace-chat-mode')).toHaveAttribute('data-mode', 'wisp');
  });

  it('says Breeze AI for a plain chat, not Wisp', () => {
    render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'plain' } }) as any} />);
    expect(screen.getByTestId('workspace-chat-mode')).toHaveTextContent('Breeze AI');
    expect(screen.getByTestId('workspace-chat-mode')).not.toHaveTextContent('Wisp');
  });

  it('shows no label while the tab is still finding out', () => {
    render(<WorkspaceChatPanel tab={baseTab() as any} />);
    expect(screen.queryByTestId('workspace-chat-mode')).toBeNull();
  });

  describe('a plain chat beside an active grant (#10289)', () => {
    afterEach(() => { (store as Record<string, unknown>).wispGrantAvailable = undefined; });

    it('says "Breeze AI · not Wisp" when a grant is active', () => {
      (store as Record<string, unknown>).wispGrantAvailable = true;
      render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'plain' } }) as any} />);
      expect(screen.getByTestId('workspace-chat-mode')).toHaveTextContent('Breeze AI · not Wisp');
      expect(screen.getByTestId('workspace-chat-mode')).toHaveAttribute('data-mode', 'plain');
    });

    it('says it for a tab the user opened as plain, before any grant lookup has answered', () => {
      render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'plain' }, plainChosen: true }) as any} />);
      expect(screen.getByTestId('workspace-chat-mode')).toHaveTextContent('Breeze AI · not Wisp');
    });

    it('a Wisp tab keeps its Wisp label when a grant is active', () => {
      (store as Record<string, unknown>).wispGrantAvailable = true;
      render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'wisp', grantId: 'g', orgId: 'o' } }) as any} />);
      expect(screen.getByTestId('workspace-chat-mode').textContent).toBe('Wisp');
    });
  });
});

describe('WorkspaceChatPanel - one voice under a Wisp grant (#10195)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lookup.firstLookState = 'looking';
    lookup.kind = 'grant';
  });

  it.each([
    ['couldnt_look', "I couldn't look at All organizations yet."],
    ['done', "I've had a first look at All organizations."],
  ])('#11145: a %s grant does not say "looking around" in the tab', async (state, text) => {
    lookup.firstLookState = state;
    render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'wisp', grantId: 'g', orgId: null } }) as any} />);
    render(<>{messagesHarness.props?.emptyState}</>);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByTestId('wisp-welcome')).not.toHaveTextContent('looking around');
  });

  it('#11145: a tab with no answer about the grant claims nothing, and keeps its chips', async () => {
    lookup.kind = 'unknown';
    render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'wisp', grantId: 'g', orgId: null } }) as any} />);
    render(<>{messagesHarness.props?.emptyState}</>);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('wisp-welcome')).not.toHaveTextContent('looking around');
    expect(screen.getAllByTestId('wisp-suggestion').length).toBeGreaterThan(0);
  });

  it('a Wisp tab labels replies Wisp, greets as Wisp and asks "Message Wisp"', async () => {
    render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'wisp', grantId: 'g', orgId: null } }) as any} />);
    expect(messagesHarness.props?.assistantLabel).toBe('Wisp');
    expect(inputHarness.props?.placeholder).toBe('Message Wisp');
    // The empty state is Wisp's own (its suggestions), not the generic Breeze AI prompts.
    render(<>{messagesHarness.props?.emptyState}</>);
    expect(await screen.findByText("I'm looking around All organizations.")).toBeInTheDocument();
    expect(screen.getAllByTestId('wisp-suggestion').length).toBeGreaterThan(0);
    // "Your first brief arrives…" belongs to the home's first visit, not a new conversation.
    expect(screen.getByTestId('wisp-welcome')).not.toHaveTextContent('first brief');
  });

  it('a Wisp suggestion sends into this tab', () => {
    render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'wisp', grantId: 'g', orgId: null } }) as any} />);
    render(<>{messagesHarness.props?.emptyState}</>);
    fireEvent.click(screen.getAllByTestId('wisp-suggestion')[0]);
    expect(store.sendMessage).toHaveBeenCalledWith('t', 'What needs my attention today? Keep it short.');
  });

  it('an org-scoped Wisp tab greets with the organization name, or "this organization" before the list loads', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Acme' }] } as never);
    render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'wisp', grantId: 'g', orgId: 'org-a' } }) as any} />);
    render(<>{messagesHarness.props?.emptyState}</>);
    expect(await screen.findByText("I'm looking around Acme.")).toBeInTheDocument();
    useOrgStore.setState({ organizations: [] } as never);
    render(<WorkspaceChatPanel tab={baseTab({ wisp: { kind: 'wisp', grantId: 'g', orgId: 'org-x' } }) as any} />);
    render(<>{messagesHarness.props?.emptyState}</>);
    expect(await screen.findByText("I'm looking around this organization.")).toBeInTheDocument();
  });

  it.each([
    ['a plain chat', { kind: 'plain' }],
    ['a tab still finding out', undefined],
  ])('%s keeps the Breeze AI defaults', (_name, wisp) => {
    render(<WorkspaceChatPanel tab={baseTab({ wisp }) as any} />);
    expect(messagesHarness.props?.assistantLabel).toBeUndefined();
    expect(messagesHarness.props?.emptyState).toBeUndefined();
    expect(inputHarness.props?.placeholder).toBeUndefined();
  });
});

describe('a restored tab whose conversation was not read', () => {
  beforeEach(() => {
    messagesHarness.props = null;
    store.retryRestoreTab.mockClear();
  });

  it('shows an error with Retry instead of a new chat, and takes no message', () => {
    render(<WorkspaceChatPanel tab={baseTab({ restoreState: 'failed' }) as any} />);
    expect(messagesHarness.props).toBeNull();
    expect(inputHarness.props!.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('workspace-restore-error-retry'));
    expect(store.retryRestoreTab).toHaveBeenCalledWith('t');
  });

  it('draws no new chat while the conversation is read', () => {
    render(<WorkspaceChatPanel tab={baseTab({ restoreState: 'loading' }) as any} />);
    expect(messagesHarness.props).toBeNull();
    expect(screen.queryByTestId('workspace-restore-error')).toBeNull();
  });

  it('keeps the messages it still holds under the error', () => {
    render(<WorkspaceChatPanel tab={baseTab({ restoreState: 'failed', messages: [{ id: 'm', role: 'user', content: 'q' }] }) as any} />);
    expect(screen.getByTestId('workspace-restore-error')).toBeInTheDocument();
    expect(messagesHarness.props!.messages).toHaveLength(1);
    expect(inputHarness.props!.disabled).toBe(false);
  });

  it('takes no message while Retry reads, also with messages on screen', () => {
    render(<WorkspaceChatPanel tab={baseTab({ restoreState: 'loading', messages: [{ id: 'm', role: 'user', content: 'q' }] }) as any} />);
    expect(messagesHarness.props!.messages).toHaveLength(1);
    expect(inputHarness.props!.disabled).toBe(true);
  });
});

describe('a restored tab whose conversation is over', () => {
  it('says that it was closed', () => {
    render(<WorkspaceChatPanel tab={baseTab({ sessionId: null, lostSession: 'closed' }) as any} />);
    expect(screen.getByTestId('workspace-lost-session')).toHaveTextContent('The conversation in this tab has been closed. Your next message starts a new one.');
  });
  it('says that it is no longer there', () => {
    render(<WorkspaceChatPanel tab={baseTab({ sessionId: null, lostSession: 'gone' }) as any} />);
    expect(screen.getByTestId('workspace-lost-session')).toHaveTextContent('This conversation is no longer available.');
  });
  it('says nothing once the tab has a conversation again', () => {
    render(<WorkspaceChatPanel tab={baseTab({ lostSession: 'closed' }) as any} />);
    expect(screen.queryByTestId('workspace-lost-session')).toBeNull();
  });
});

it('passes the device id to the chips', () => {
  render(<WorkspaceChatPanel tab={baseTab({ deviceId: 'd1', deviceLabel: 'host-01' }) as any} />);
  expect(JSON.parse(screen.getByTestId('chips').dataset.props!)).toMatchObject({ deviceId: 'd1', deviceLabel: 'host-01' });
});

describe('WorkspaceChatPanel - Create ticket', () => {
  const answered = () => baseTab({ messages: [{ id: 'm1', role: 'assistant', content: 'Done' }] }) as any;
  afterEach(() => { grants.current = new Set(['tickets:write']); });

  it('is not offered without tickets:write', () => {
    grants.current = new Set(['tickets:read', 'ai_sessions:use']);
    render(<WorkspaceChatPanel tab={answered()} />);
    expect(screen.queryByRole('button', { name: 'Create Ticket' })).toBeNull();
    expect(screen.getByTestId('ai-notify-toggle')).toBeInTheDocument();
  });

  it('is offered with it', () => {
    render(<WorkspaceChatPanel tab={answered()} />);
    expect(screen.getByRole('button', { name: 'Create Ticket' })).toBeEnabled();
  });

  it('an open form stays when the permission is gone with the next answer', async () => {
    store.draftTicketFromChat.mockResolvedValue({ subject: 'Printer', description: 'x', orgName: 'Acme', deviceHostname: null });
    const { rerender } = render(<WorkspaceChatPanel tab={answered()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Create Ticket' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    grants.current = new Set();
    rerender(<WorkspaceChatPanel tab={answered()} />);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe('WorkspaceChatPanel - the ticket form after the draft failed', () => {
  const openForm = async (orgId: string | null) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    store.draftTicketFromChat.mockReset().mockRejectedValue(new Error('no draft'));
    useOrgStore.setState({ organizations: [{ id: 'o1', name: 'Acme Dental' }] as never });
    render(<WorkspaceChatPanel tab={baseTab({ orgId, messages: [{ role: 'assistant', content: 'done' }] }) as any} />);
    fireEvent.click(screen.getByRole('button', { name: /create ticket/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled());
  };
  afterEach(() => { useOrgStore.setState({ organizations: [] }); });

  it('names the organization of the conversation', async () => {
    await openForm('o1');
    expect(screen.getByTestId('create-ticket-from-chat-about')).toHaveTextContent(/^Acme Dental$/);
  });

  it.each([null, 'o-unknown'])('has no line for an organization without a name (%s)', async (orgId) => {
    await openForm(orgId);
    expect(screen.queryByTestId('create-ticket-from-chat-about')).toBeNull();
  });
});

describe('WorkspaceChatPanel - another chat shown while the ticket form is open', () => {
  it('the form keeps the chat it was opened from', async () => {
    vi.clearAllMocks();
    grants.current = new Set(['tickets:write']);
    useOrgStore.setState({ organizations: [{ id: 'o1', name: 'Acme Dental' }, { id: 'o2', name: 'Birch Legal' }] as never });
    store.draftTicketFromChat.mockReset().mockResolvedValue({ subject: 'Printer', problemSummary: 'It prints nothing', resolutionSummary: '', suggestedStatus: 'open' });
    store.saveTicketFromChat.mockReset().mockResolvedValue(undefined);
    const messages = [{ role: 'assistant', content: 'done' }];
    const { rerender } = render(<WorkspaceChatPanel tab={baseTab({ id: 'first', orgId: 'o1', messages }) as any} />);
    fireEvent.click(screen.getByRole('button', { name: /create ticket/i }));
    await waitFor(() => expect(screen.getByLabelText('Subject')).toHaveValue('Printer'));
    rerender(<WorkspaceChatPanel tab={baseTab({ id: 'second', orgId: 'o2', messages }) as any} />);
    expect(screen.getByTestId('create-ticket-from-chat-about')).toHaveTextContent(/^Acme Dental$/);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /create ticket/i }));
    await waitFor(() => expect(store.saveTicketFromChat).toHaveBeenCalledWith('first', expect.objectContaining({ subject: 'Printer' })));
    useOrgStore.setState({ organizations: [] });
  });
});

describe('WorkspaceChatPanel - on paper', () => {
  it('the field to type in is left out', () => {
    render(<WorkspaceChatPanel tab={baseTab() as any} />);
    expect(screen.getByTestId('workspace-composer')).toHaveClass('print:hidden');
  });
});

describe('WorkspaceChatPanel - what is typed while Wisp writes the draft of a ticket', () => {
  const draft = { subject: 'Printer', problemSummary: 'It prints nothing', resolutionSummary: 'New toner', suggestedStatus: 'resolved', suggestedTimeMinutes: 25, orgName: 'Acme', deviceHostname: null };
  const field = (name: string) => screen.getByLabelText(name);
  const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
  let answer!: { draft: (d: unknown) => void; fail: (e: Error) => void };
  beforeEach(() => {
    vi.clearAllMocks();
    grants.current = new Set(['tickets:write']);
    store.draftTicketFromChat.mockReset().mockImplementation(() => new Promise((yes, no) => { answer = { draft: yes, fail: no }; }));
    render(<WorkspaceChatPanel tab={baseTab({ messages: [{ role: 'assistant', content: 'done' }] }) as any} />);
    fireEvent.click(screen.getByRole('button', { name: /create ticket/i }));
  });

  it('stays when the draft arrives, which fills the untouched fields only', async () => {
    field('Subject').focus();
    type('Subject', 'Printer on floor 2');
    type('Time (minutes)', '5');
    await act(async () => answer.draft(draft));
    expect(field('Subject')).toHaveValue('Printer on floor 2');
    expect(field('Subject')).toHaveFocus();
    expect(field('Time (minutes)')).toHaveValue(5);
    expect(field('Problem')).toHaveValue('It prints nothing');
    expect(screen.getByRole('radio', { name: 'Resolved' })).toBeChecked();
    expect(field('Resolution')).toHaveValue('New toner');
    expect(pageAsks()).toBe(true);
  });

  it('a field that was emptied again takes the draft; one emptied after the draft stays empty', async () => {
    type('Problem', 'x');
    type('Problem', '');
    await act(async () => answer.draft(draft));
    expect(field('Problem')).toHaveValue('It prints nothing');
    expect(pageAsks()).toBe(false);
    type('Problem', '');
    expect(field('Problem')).toHaveValue('');
    expect(pageAsks()).toBe(true);
  });

  it('a status that somebody chose stays, also the one it began with', async () => {
    fireEvent.click(screen.getByRole('radio', { name: 'Resolved' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Open' }));
    await act(async () => answer.draft(draft));
    expect(screen.getByRole('radio', { name: 'Open' })).toBeChecked();
  });

  it('a draft that fills everything by itself is no typed text', async () => {
    await act(async () => answer.draft(draft));
    expect(field('Subject')).toHaveValue('Printer');
    expect(pageAsks()).toBe(false);
  });

  it('stays when the draft fails', async () => {
    type('Subject', 'Printer on floor 2');
    await act(async () => answer.fail(new Error('no draft')));
    expect(field('Subject')).toHaveValue('Printer on floor 2');
    expect(pageAsks()).toBe(true);
  });
});

describe('WorkspaceChatPanel - its row on a phone', () => {
  it('the names have the first line, and the bell, "Continue in side panel" and "Create Ticket" the next', () => {
    render(<WorkspaceChatPanel tab={baseTab() as any} onContinueInPanel={vi.fn()} />);
    const names = screen.getByTestId('chips').parentElement!;
    expect(names).toHaveClass('max-sm:basis-full');
    const row = names.parentElement!;
    expect(row).toHaveClass('flex-wrap');
    expect(row).toContainElement(screen.getByTestId('ai-notify-toggle'));
    expect(row).toContainElement(screen.getByTestId('workspace-continue-in-panel'));
    expect(row).toContainElement(screen.getByRole('button', { name: 'Create Ticket' }));
  });
});
