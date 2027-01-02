/**
 * The incident on the shared record layout, and what can be done with it from
 * its header. What the page shows of actors and devices is in
 * IncidentDetailPage.test.tsx.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), fetchWithAuth }));
const perms = vi.hoisted(() => ({ list: [] as Array<{ resource: string; action: string }> }));
vi.mock('@/lib/permissions', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/permissions')>();
  return {
    ...real,
    usePermissions: () => ({ permissions: perms.list, can: (r: never, a: never) => real.hasPermission(perms.list as never, r, a) }),
  };
});
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p-1' } }),
}));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));
vi.mock('../shared/Toast', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), ...toast }));
const download = vi.hoisted(() => ({ downloadBlob: vi.fn() }));
vi.mock('@/lib/downloadBlob', () => download);

import { confirmLeave } from '@/lib/unsavedWork';
import { useOrgStore } from '../../stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { openFindingHref } from '../security/threats/findingLinks';
import IncidentDetailPage from './IncidentDetailPage';

const ID = '9f1c0f4e-0000-4000-8000-000000000001';
const HASH = 'ab12cd34ef56'.padEnd(64, '7');
type Json = Record<string, unknown>;

const base: Json = {
  id: ID, orgId: 'org-1', title: 'Ransom note on a file server', severity: 'p1', status: 'analyzing', classification: 'ransomware',
  summary: 'Files were renamed', assignedTo: 'u-1', assigneeName: 'Sam Doe',
  detectedAt: '2026-06-20T00:00:00Z', containedAt: null, resolvedAt: null, closedAt: null,
};
/** What the server holds; a test changes it as the server would. */
let server: { incident: Json; timeline: Json[]; actions: Json[]; evidence: Json[] };
/** Answers of the write and report routes, by path below the incident. */
let answers: Record<string, () => Promise<unknown>>;

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const callsTo = (path: string) => fetchWithAuth.mock.calls.filter(([url]) => url === `/incidents/${ID}${path}`);
const bodyOf = (path: string) => JSON.parse(String((callsTo(path).at(-1)![1] as RequestInit).body));

const open = async (status: string = 'analyzing', hash = '') => {
  server.incident = { ...server.incident, status };
  window.history.replaceState(null, '', `/incidents/${ID}${hash}`);
  render(<IncidentDetailPage incidentId={ID} />);
  await screen.findByTestId('incident-title');
};
const openMore = () => userEvent.click(screen.getByTestId('incident-more'));
const choose = async (id: string) => {
  await openMore();
  await userEvent.click(screen.getByTestId(`incident-action-${id}`));
};

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
  perms.list = [{ resource: 'alerts', action: 'read' }, { resource: 'alerts', action: 'write' }, { resource: 'organizations', action: 'read' }];
  useOrgStore.setState({
    organizations: [{ id: 'org-1', name: 'Acme Dental' }] as never, organizationsLoaded: true, currentOrgId: 'org-1', allOrgs: false, error: null,
  });
  server = { incident: { ...base }, timeline: [], actions: [], evidence: [] };
  answers = {};
  fetchWithAuth.mockImplementation(async (url: string) => {
    const path = url.replace(`/incidents/${ID}`, '');
    if (path === '') return answer(server);
    return answers[path] ? answers[path]!() : answer({ error: 'no such route' }, 404);
  });
});

describe('the record', () => {
  it('says what it is, whose it is, who has it and since when', async () => {
    await open();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Ransom note on a file server');
    expect(screen.getByTestId('incident-status')).toHaveTextContent('Analyzing');
    expect(screen.getByTestId('incident-org-link')).toHaveAttribute('href', '/organizations/org-1');
    expect(screen.getByTestId('incident-org-link')).toHaveTextContent('Acme Dental');
    const facts = screen.getByTestId('incident-facts');
    expect(facts).toHaveTextContent('P1');
    expect(facts).toHaveTextContent('Ransomware');
    expect(facts).toHaveTextContent('Assigned to: Sam Doe');
    expect(facts).toHaveTextContent('Detected: ');
    expect(facts).not.toHaveTextContent('Contained: ');
  });

  it('shows what was learned on the first tab', async () => {
    server.timeline = [{ at: '2026-06-21T00:00:00Z', type: 'incident_closed', actor: 'user', summary: 'Rebuilt', metadata: { lessonsLearned: 'Patch sooner' } }];
    await open('closed');
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true');
    const panel = within(screen.getByRole('tabpanel'));
    expect(panel.getByRole('heading', { name: 'What was learned' })).toBeInTheDocument();
    expect(panel.getByText('Patch sooner')).toBeInTheDocument();
  });

  it('says nothing of an assignee when the server gives no name', async () => {
    server.incident.assigneeName = null;
    await open();
    expect(screen.getByTestId('incident-facts')).not.toHaveTextContent('Assigned to');
  });

  it('opens the tab the address names, and a click on a tab changes the address', async () => {
    server.timeline = [{ at: '2026-06-20T01:00:00Z', type: 'a', actor: 'user', summary: 'Looked at the logs' }];
    await open('analyzing', '#timeline');
    expect(await screen.findByText('Looked at the logs')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: /Evidence/ }));
    expect(window.location.hash).toBe('#evidence');
  });

  it.each([
    [404, 'incident-not-found', false],
    [403, 'incident-forbidden', true],
    [500, 'incident-error', true],
  ])('a %i has its own state', async (status, testId, retry) => {
    fetchWithAuth.mockResolvedValue(answer({ error: 'x' }, status));
    render(<IncidentDetailPage incidentId={ID} />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: /try again|retry/i })).toHaveLength(retry ? 1 : 0);
  });

  it('Retry reads the incident again', async () => {
    fetchWithAuth.mockResolvedValueOnce(answer({ error: 'x' }, 500));
    render(<IncidentDetailPage incidentId={ID} />);
    await screen.findByTestId('incident-error');
    await userEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByTestId('incident-title')).toBeInTheDocument();
  });
});

describe('the next steps', () => {
  it.each([
    ['detected', 'analyzing', ['contained', 'close', 'note', 'report']],
    ['analyzing', 'contained', ['recovering', 'close', 'note', 'report']],
    ['contained', 'recovering', ['close', 'note', 'report']],
    ['recovering', 'close', ['contained', 'note', 'report']],
    ['closed', 'report', ['close', 'note']],
  ])('of %s: %s in front, the others under More', async (status, primary, others) => {
    await open(status);
    const actions = within(screen.getByTestId('incident-actions'));
    expect(actions.getByTestId(`incident-action-${primary}`)).toBeEnabled();
    await openMore();
    expect(screen.getAllByRole('menuitem').map((i) => i.getAttribute('data-testid'))).toEqual(others.map((id) => `incident-action-${id}`));
  });

  it.each([
    ['detected', 'An incident can be closed only when it is contained or recovering.'],
    ['analyzing', 'An incident can be closed only when it is contained or recovering.'],
    ['closed', 'This incident is already closed.'],
  ])('Close cannot be used on %s, and says why', async (status, reason) => {
    await open(status);
    await openMore();
    const item = screen.getByTestId('incident-action-close');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent(reason);
    await userEvent.click(item);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('changes the status, reads the record again and keeps focus on the button', async () => {
    await open('detected');
    answers['/status'] = async () => {
      server.incident = { ...server.incident, status: 'analyzing' };
      return answer(server.incident);
    };
    await userEvent.click(screen.getByTestId('incident-action-analyzing'));
    await waitFor(() => expect(screen.getByTestId('incident-status')).toHaveTextContent('Analyzing'));
    expect(callsTo('/status')[0]![1]).toMatchObject({ method: 'POST' });
    expect(bodyOf('/status')).toEqual({ status: 'analyzing' });
    expect(callsTo('')).toHaveLength(2);
    expect(screen.getByTestId('incident-action-contained')).toHaveFocus();
    expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('asks before it marks an incident as contained, and a second press after the first step sends nothing', async () => {
    await open('detected');
    answers['/status'] = async () => {
      server.incident = { ...server.incident, status: bodyOf('/status').status };
      return answer(server.incident);
    };
    await userEvent.click(screen.getByTestId('incident-action-analyzing'));
    await userEvent.click(await screen.findByTestId('incident-action-contained')); // meant for the first button
    expect(callsTo('/status')).toHaveLength(1);
    const question = screen.getByTestId('incident-confirm-dialog');
    expect(question).toHaveTextContent('Mark as contained');
    expect(question).toHaveTextContent('you cannot go back to the analysis');

    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(callsTo('/status')).toHaveLength(1);
    await userEvent.click(screen.getByTestId('incident-action-contained'));
    await userEvent.click(screen.getByTestId('incident-confirm'));
    await waitFor(() => expect(screen.getByTestId('incident-status')).toHaveTextContent('Contained'));
    expect(bodyOf('/status')).toEqual({ status: 'contained' });
  });

  it('asks from the menu too', async () => {
    await open('detected');
    await choose('contained');
    expect(screen.getByTestId('incident-confirm-dialog')).toBeInTheDocument();
    expect(callsTo('/status')).toHaveLength(0);
  });

  it('the button is busy, and takes no press, until the step is done and the record read again', async () => {
    await open('detected');
    let arrive = (_: unknown) => {};
    answers['/status'] = () => new Promise((resolve) => { arrive = resolve; });
    const button = screen.getByTestId('incident-action-analyzing');
    expect(button).not.toHaveAttribute('aria-busy');
    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    await userEvent.click(button);
    await openMore();
    expect(screen.getByTestId('incident-action-contained')).toHaveAttribute('aria-disabled', 'true');
    expect(callsTo('/status')).toHaveLength(1);
    server.incident = { ...server.incident, status: 'analyzing' };
    arrive(answer(server.incident));
    await waitFor(() => expect(screen.getByTestId('incident-status')).toHaveTextContent('Analyzing'));
    await waitFor(() => expect(screen.getByTestId('incident-action-contained')).not.toHaveAttribute('aria-busy'));
  });

  it('a refused step says so and shows the status as the server has it', async () => {
    await open('detected');
    answers['/status'] = async () => {
      server.incident = { ...server.incident, status: 'closed' }; // somebody closed it meanwhile
      return answer({ error: 'Cannot transition incident from closed to analyzing' }, 400);
    };
    await userEvent.click(screen.getByTestId('incident-action-analyzing'));
    await waitFor(() => expect(screen.getByTestId('incident-status')).toHaveTextContent('Closed'));
    expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Cannot transition incident from closed to analyzing' }));
  });

  it('starts anew for another incident: no dialog and no text of the first one', async () => {
    server.incident = { ...server.incident, status: 'recovering' };
    const { rerender } = render(<IncidentDetailPage incidentId={ID} />);
    await screen.findByTestId('incident-title');
    await choose('note');
    await userEvent.type(screen.getByTestId('incident-note-text'), 'About the first one');
    fetchWithAuth.mockImplementation(async () => answer({ ...server, incident: { ...base, id: 'other', title: 'Another incident' } }));
    rerender(<IncidentDetailPage incidentId="other" />);
    await waitFor(() => expect(screen.getByTestId('incident-title')).toHaveTextContent('Another incident'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await choose('note');
    expect(screen.getByTestId('incident-note-text')).toHaveValue('');
  });

  it('a viewer who may only read gets the report and nothing that writes', async () => {
    perms.list = [{ resource: 'alerts', action: 'read' }];
    await open('contained');
    await openMore();
    expect(screen.getAllByRole('menuitem').map((i) => i.getAttribute('data-testid'))).toEqual(['incident-action-report']);
    expect(screen.queryByTestId('incident-action-recovering')).toBeNull();
  });
});

describe('close', () => {
  const fill = async () => {
    await userEvent.type(screen.getByTestId('incident-close-summary'), 'Restored from backup');
    await userEvent.type(screen.getByTestId('incident-close-lessons'), 'Patch sooner');
  };

  it('needs a summary, sends both texts and shows the closed incident', async () => {
    await open('recovering');
    answers['/close'] = async () => {
      server.incident = { ...server.incident, status: 'closed' };
      return answer(server.incident);
    };
    await userEvent.click(screen.getByTestId('incident-action-close'));
    expect(screen.getByTestId('incident-close-submit')).toBeDisabled();
    await fill();
    await userEvent.click(screen.getByTestId('incident-close-submit'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodyOf('/close')).toEqual({ summary: 'Restored from backup', lessonsLearned: 'Patch sooner' });
    expect(await screen.findByTestId('incident-action-report')).toBeInTheDocument();
    expect(screen.getByTestId('incident-status')).toHaveTextContent('Closed');
  });

  it('keeps both texts when the request fails', async () => {
    await open('recovering');
    answers['/close'] = async () => answer({ error: 'Something broke' }, 500);
    await userEvent.click(screen.getByTestId('incident-action-close'));
    await fill();
    await userEvent.click(screen.getByTestId('incident-close-submit'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(await screen.findByTestId('incident-close-unsure')).toBeInTheDocument();
    expect(callsTo('')).toHaveLength(2);
    expect(screen.getByTestId('incident-close-summary')).toHaveValue('Restored from backup');
    expect(screen.getByTestId('incident-close-lessons')).toHaveValue('Patch sooner');
  });

  it('keeps what was typed when the dialog is left, and a press beside it does not leave it', async () => {
    await open('recovering');
    await userEvent.click(screen.getByTestId('incident-action-close'));
    await fill();
    await userEvent.click(screen.getByRole('dialog').parentElement!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByTestId('incident-action-close'));
    expect(screen.getByTestId('incident-close-summary')).toHaveValue('Restored from backup');
    expect(callsTo('/close')).toHaveLength(0);
  });

  it('a refusal is not told as an answer that was lost', async () => {
    await open('recovering');
    answers['/close'] = async () => answer({ error: 'Incident is already closed' }, 400);
    await userEvent.click(screen.getByTestId('incident-action-close'));
    await fill();
    await userEvent.click(screen.getByTestId('incident-close-submit'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'Incident is already closed' })));
    await waitFor(() => expect(callsTo('')).toHaveLength(2));
    expect(screen.queryByTestId('incident-close-unsure')).toBeNull();
  });
});

describe('notes', () => {
  it('adds a note, shows it with who wrote it, and gives focus back to the menu', async () => {
    await open('analyzing', '#timeline');
    answers['/notes'] = async () => {
      server.timeline = [
        { at: '2026-06-20T02:00:00Z', type: 'note', actor: 'user', summary: 'Called the customer', metadata: { userId: 'u-1', userName: 'Sam Doe' } },
      ];
      return answer(server.incident);
    };
    await choose('note');
    expect(screen.getByTestId('incident-note-submit')).toBeDisabled();
    await userEvent.type(screen.getByTestId('incident-note-text'), '  Called the customer ');
    await userEvent.click(screen.getByTestId('incident-note-submit'));
    expect(await screen.findByText('Called the customer')).toBeInTheDocument();
    expect(bodyOf('/notes')).toEqual({ text: 'Called the customer' });
    const entry = screen.getByTestId('incident-timeline-entry');
    expect(entry).toHaveTextContent('Note');
    expect(entry).toHaveTextContent('Sam Doe');
    expect(entry).not.toHaveTextContent('Technician');
    await waitFor(() => expect(screen.getByTestId('incident-more')).toHaveFocus());
  });

  it('keeps the text when the request fails', async () => {
    await open();
    answers['/notes'] = async () => { throw new Error('offline'); };
    await choose('note');
    await userEvent.type(screen.getByTestId('incident-note-text'), 'Called the customer');
    await userEvent.click(screen.getByTestId('incident-note-submit'));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByTestId('incident-note-text')).toHaveValue('Called the customer');
    // No answer came: the note may be there, and a second one could not be removed.
    expect(await screen.findByTestId('incident-note-unsure')).toBeInTheDocument();
    await waitFor(() => expect(callsTo('')).toHaveLength(2));
  });

  it('sends one note for two presses, and starts empty after it was added', async () => {
    await open();
    let arrive = (_: unknown) => {};
    answers['/notes'] = () => new Promise((resolve) => { arrive = resolve; });
    await choose('note');
    await userEvent.type(screen.getByTestId('incident-note-text'), 'Called the customer');
    await userEvent.click(screen.getByTestId('incident-note-submit'));
    await userEvent.click(screen.getByTestId('incident-note-submit'));
    expect(callsTo('/notes')).toHaveLength(1);
    arrive(answer(server.incident));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await choose('note');
    expect(screen.getByTestId('incident-note-text')).toHaveValue('');
  });

  it('cannot be left or changed while it is being sent', async () => {
    await open();
    let arrive = (_: unknown) => {};
    answers['/notes'] = () => new Promise((resolve) => { arrive = resolve; });
    await choose('note');
    await userEvent.type(screen.getByTestId('incident-note-text'), 'Called the customer');
    await userEvent.click(screen.getByTestId('incident-note-submit'));
    await userEvent.type(screen.getByTestId('incident-note-text'), ' twice');
    expect(screen.getByTestId('incident-note-text')).toHaveValue('Called the customer');
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    arrive(answer(server.incident));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says in the dialog why a note was refused, and keeps the text', async () => {
    await open();
    answers['/notes'] = async () => answer({ error: 'This incident has 500 notes, and cannot take more', code: 'INCIDENT_NOTE_LIMIT' }, 400);
    await choose('note');
    await userEvent.type(screen.getByTestId('incident-note-text'), 'One more');
    await userEvent.click(screen.getByTestId('incident-note-submit'));
    expect(await screen.findByTestId('incident-note-refused')).toHaveTextContent('This incident has 500 notes, which is as many as it can take.');
    expect(screen.queryByTestId('incident-note-unsure')).toBeNull();
    expect(screen.getByTestId('incident-note-text')).toHaveValue('One more');
    // Opened again, the dialog has not been refused anything yet.
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await choose('note');
    expect(screen.queryByTestId('incident-note-refused')).toBeNull();
  });

  it('takes as many characters as the server does', async () => {
    await open();
    await choose('note');
    expect(screen.getByTestId('incident-note-text')).toHaveAttribute('maxlength', '4000');
  });

  it('can be added to a closed incident', async () => {
    await open('closed');
    await choose('note');
    expect(screen.getByTestId('incident-note-text')).toBeInTheDocument();
  });
});

describe('report', () => {
  const report = {
    incident: { ...base, status: 'closed', closedAt: '2026-06-21T00:00:00Z' },
    report: {
      generatedAt: '2026-06-22T00:00:00Z',
      timeline: [{ at: '2026-06-20T01:00:00Z', type: 'status_changed', actor: 'user', summary: 'Status changed from detected to analyzing', metadata: { previousStatus: 'detected', status: 'analyzing', userName: 'Sam Doe' } }],
      evidenceSummary: { total: 3, byType: { log: 2, file: 1 } },
      actionSummary: { total: 4, completed: 3, failed: 1, reversible: 2 },
      lessonsLearned: 'Patch sooner',
    },
  };

  it('is shown in words, and can be downloaded and copied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await open('closed');
    answers['/report'] = async () => answer(report);
    await user.click(screen.getByTestId('incident-action-report'));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Patch sooner')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Files were renamed');
    expect(dialog).toHaveTextContent('4 in total, 3 completed, 1 failed, 2 reversible');
    expect(dialog).toHaveTextContent('Log: 2');
    expect(dialog).toHaveTextContent('Status changed from Detected to Analyzing');
    expect(dialog).not.toHaveTextContent('"timeline"');

    await user.click(screen.getByTestId('incident-report-download'));
    const [blob, name] = download.downloadBlob.mock.calls[0] as [Blob, string];
    expect(name).toBe('security-incident-9f1c0f4e.txt');
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blob);
    });
    for (const part of ['Ransom note on a file server', 'Acme Dental', 'Patch sooner', 'Log: 2', 'Sam Doe']) expect(text).toContain(part);

    await user.click(screen.getByTestId('incident-report-copy'));
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it('gives its times with their time zone', async () => {
    await open('closed');
    answers['/report'] = async () => answer(report);
    await userEvent.click(screen.getByTestId('incident-action-report'));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('Patch sooner');
    for (const at of ['2026-06-20T00:00:00Z', '2026-06-20T01:00:00Z', '2026-06-22T00:00:00Z']) {
      const withZone = formatDateTime(at, { timeZoneName: 'short' });
      expect(withZone).toMatch(/ (UTC|GMT|[A-Z]{3,4})/);
      expect(withZone).not.toBe(formatDateTime(at));
      expect(dialog).toHaveTextContent(withZone);
    }
  });

  it('says that it was not copied when the browser refuses', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    await open('closed');
    answers['/report'] = async () => answer(report);
    await user.click(screen.getByTestId('incident-action-report'));
    await user.click(await screen.findByTestId('incident-report-copy'));
    expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('a failed read offers Retry in the dialog', async () => {
    await open('closed');
    answers['/report'] = async () => answer({ error: 'x' }, 500);
    await userEvent.click(screen.getByTestId('incident-action-report'));
    await screen.findByTestId('incident-report-error');
    expect(screen.queryByTestId('incident-report-download')).toBeNull();
    answers['/report'] = async () => answer(report);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /try again|retry/i }));
    expect(await screen.findByTestId('incident-report-download')).toBeInTheDocument();
  });
});

describe('what was done', () => {
  const action = { id: 'a-1', actionType: 'network_isolation', description: 'x', executedBy: 'user', status: 'completed', reversible: true, reversed: true, executedAt: '2026-06-20T01:00:00Z' };

  it('says that an action was reversed, and when the timeline knows it', async () => {
    server.actions = [action, { ...action, id: 'a-2' }, { ...action, id: 'a-3', reversed: false }];
    server.timeline = [{ at: '2026-06-21T09:30:00Z', type: 'containment_released', actor: 'user', summary: 'Network isolation released', metadata: { actionId: 'a-1' } }];
    server.timeline.push({ ...server.timeline[0], at: '2026-06-24T09:30:00Z' }); // isolated and released again
    await open('contained', '#actions');
    const rows = (await screen.findAllByRole('row')).slice(1);
    expect(rows[0]).toHaveTextContent('Network isolation');
    expect(rows[0]).toHaveTextContent(formatDateTime('2026-06-24T09:30:00Z'));
    expect(rows[1]).toHaveTextContent(/Reversed(?!.*Reversed)/);
    expect(within(rows[1]!).getByTestId('incident-action-reversed').textContent).toBe('Reversed');
    expect(rows[2]).not.toHaveTextContent('Reversed');
  });

  it('copies the whole hash of a piece of evidence, and names its collector', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    server.evidence = [{ id: 'e-1', evidenceType: 'log', description: 'Event log', collectedAt: '2026-06-20T01:00:00Z', collectedBy: 'brain', hash: HASH, storagePath: null }];
    await open('contained', '#evidence');
    await user.click(await screen.findByTestId('incident-evidence-hash-e-1'));
    expect(writeText).toHaveBeenCalledWith(HASH);
    expect(screen.getByText('Breeze AI')).toBeInTheDocument();
  });

  it('says that the hash was not copied when the browser refuses', async () => {
    const user = userEvent.setup();
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    server.evidence = [{ id: 'e-1', evidenceType: 'log', description: null, collectedAt: '2026-06-20T01:00:00Z', collectedBy: 'user', hash: HASH, storagePath: null }];
    await open('contained', '#evidence');
    await user.click(await screen.findByTestId('incident-evidence-hash-e-1'));
    expect(toast.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

describe('the finding that the incident came from', () => {
  const KEY = 's1:c0000000-0000-4000-8000-000000000001';
  const withFinding = (finding: Json | null | undefined, sourceType: string | null = 's1_threat', sourceRef: string | null = 'v-1') => {
    server.incident = { ...server.incident, sourceType, sourceRef };
    if (finding !== undefined) (server as Json).finding = finding;
    return open();
  };
  const line = () => screen.queryByTestId('incident-found-by');
  const link = () => screen.queryByTestId('incident-found-by-link');

  it('is named and linked to its place in the threat list', async () => {
    await withFinding({ key: KEY, title: 'example.exe' });
    expect(line()).toHaveTextContent('Found by SentinelOne: example.exe');
    expect(link()).toHaveAttribute('href', openFindingHref(KEY as never));
    // The line takes the place of the older one, which looks the finding up by itself.
    expect(screen.queryByTestId('incident-source-finding')).toBeNull();
    expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).startsWith('/s1/'))).toEqual([]);
  });

  it.each([
    ['security_threat', 'Found by Breeze'],
    ['s1_threat', 'Found by SentinelOne'],
    ['huntress_incident', 'Found by Huntress'],
    ['edr_detection', 'Found by an EDR product'],
  ])('%s: without a finding to open, the source is named without a link', async (sourceType, text) => {
    await withFinding(null, sourceType);
    expect(line()).toHaveTextContent(text);
    expect(link()).toBeNull();
  });

  it.each([
    ['bitdefender', 'Found by Bitdefender GravityZone: script.ps1'],
    ['emsisoft', 'Found by Emsisoft: script.ps1'],
    // A server that does not say, or a source that this web does not know yet.
    [undefined, 'Found by an EDR product: script.ps1'],
    ['constructor', 'Found by an EDR product: script.ps1'],
    ['newvendor', 'Found by an EDR product: script.ps1'],
    [7, 'Found by an EDR product: script.ps1'],
  ])('a detection of the EDR framework names its product: %s', async (source, text) => {
    await withFinding({ key: 'edr:f0000000-0000-4000-8000-000000000001', title: 'script.ps1', source }, 'edr_detection');
    expect(link()).toHaveTextContent(text);
  });

  it('a source that this web does not know leaves the name that it has by the type', async () => {
    await withFinding({ key: KEY, title: 'example.exe', source: 'newvendor' });
    expect(link()).toHaveTextContent('Found by SentinelOne: example.exe');
  });

  it.each([null, 'something_else'])('says nothing for the source %s', async (sourceType) => {
    await withFinding(null, sourceType, null);
    expect(line()).toBeNull();
    expect(screen.queryByTestId('incident-source-finding')).toBeNull();
  });

  it('a server that does not send the field: the incident looks as before', async () => {
    await withFinding(undefined);
    expect(line()).toBeNull();
    expect(screen.getByTestId('incident-source-finding')).toHaveTextContent('Started by');
    expect(screen.getByTestId('incident-source-finding')).toHaveTextContent('SentinelOne threat');
  });

  it('a Breeze threat is named also by a server that does not send the field', async () => {
    await withFinding(undefined, 'security_threat');
    expect(line()).toHaveTextContent('Found by Breeze');
    expect(link()).toBeNull();
  });

  it('while another organization is chosen it says which to choose, for the list would not find it', async () => {
    useOrgStore.setState({ currentOrgId: 'org-2' });
    await withFinding({ key: KEY, title: 'example.exe' });
    expect(line()).toHaveTextContent('Found by SentinelOne: example.exe');
    expect(line()).toHaveTextContent('Choose that organization at the top of the page');
    expect(link()).toBeNull();
  });
});

describe('leaving the page with a text that is not sent', () => {
  it('is asked while the dialog is open; the dialog itself keeps the text and asks nothing', async () => {
    const leave = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await open();
    await choose('note');
    expect(confirmLeave()).toBe(true);
    await userEvent.type(screen.getByTestId('incident-note-text'), 'Seen on the server');
    expect(confirmLeave()).toBe(false);
    expect(leave).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(confirmLeave()).toBe(true);
    await choose('note');
    expect(screen.getByTestId('incident-note-text')).toHaveValue('Seen on the server');
    leave.mockRestore();
  });
});
