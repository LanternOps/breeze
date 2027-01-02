import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@/lib/i18n';
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import ScriptExecutionsPage from './ScriptExecutionsPage';
import type { ScriptAdmissionResult } from '@breeze/shared';
import { useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const { fetchWithAuthMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn() }));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// jsdom applies no CSS: with the phone cards each row would be there twice.
vi.mock('../shared/list/ListCards', () => ({ ListCards: () => null }));
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});

type MockExecuteModalProps = {
  onExecute: (scriptId: string, deviceIds: string[], parameters: Record<string, string | number | boolean>, runAs: 'system' | 'user') => Promise<ScriptAdmissionResult>;
  script: { id: string };
  sites?: { name: string }[];
  initialDeviceIds?: string[];
  initialParameters?: Record<string, string | number | boolean>;
};

// The real window renders what `onExecute` throws.
const onExecuteFailed = vi.hoisted(() => vi.fn());
vi.mock('./ScriptExecutionModal', () => ({
  default: ({ onExecute, script, sites, initialDeviceIds, initialParameters }: MockExecuteModalProps) => (
    <div>
      <div data-testid="mock-sites">{(sites ?? []).map((site) => site.name).join(', ')}</div>
      <div data-testid="mock-initial-device-ids">{JSON.stringify(initialDeviceIds ?? null)}</div>
      <div data-testid="mock-initial-parameters">{JSON.stringify(initialParameters ?? null)}</div>
      <button type="button" onClick={() => { Promise.resolve(onExecute(script.id, ['device-1'], {}, 'system')).catch(onExecuteFailed); }}>
        Confirm Execute
      </button>
    </div>
  ),
}));

const SCRIPT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const EXECUTION_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

const script = {
  id: SCRIPT_ID,
  name: 'Disk Cleanup',
  language: 'powershell',
  category: 'Maintenance',
  osTypes: ['windows'],
  status: 'active',
};

// What GET /scripts/:id/executions actually returns: no stdout/stderr — the
// list endpoint strips them to keep the payload small.
const listRow = {
  id: EXECUTION_ID,
  scriptId: SCRIPT_ID,
  scriptName: 'Disk Cleanup',
  deviceId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  deviceHostname: 'alpha-01',
  status: 'completed',
  startedAt: '2026-08-10T10:00:00.000Z',
  duration: 12,
  exitCode: 0,
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

const DETAIL_URL = `/scripts/executions/${EXECUTION_ID}`;

function mockApi(detail: () => Response) {
  fetchWithAuthMock.mockImplementation(async (url: string) => {
    if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
    if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [listRow] });
    if (url === '/devices') return jsonResponse({ devices: [] });
    if (url === '/orgs/sites') return jsonResponse({ sites: [] });
    if (url === DETAIL_URL) return detail();
    return jsonResponse({}, 404);
  });
}

async function openDetails() {
  render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
  await screen.findByText('alpha-01');
  fireEvent.click(screen.getByRole('button', { name: /^View details/ }));
  return screen.findByText('Execution Details');
}

beforeEach(() => { window.location.hash = ''; });
beforeEach(() => useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never }));

describe('ScriptExecutionsPage', () => {
  beforeEach(() => {
    mockApi(() =>
      jsonResponse({ ...listRow, stdout: 'FULL STDOUT FROM DETAIL', stderr: 'DETAIL STDERR' })
    );
  });

  it('fetches the full execution record and renders its stdout in the details modal', async () => {
    await openDetails();

    // The list row carries no stdout; without the follow-up fetch the modal is
    // permanently empty.
    expect(await screen.findByText('FULL STDOUT FROM DETAIL')).toBeInTheDocument();
    // The sections are drawn once the record is there, so stderr is open.
    expect(screen.getByText('DETAIL STDERR')).toBeInTheDocument();
    expect(fetchWithAuthMock.mock.calls.some(([url]) => url === DETAIL_URL)).toBe(true);
  });

  it('requests exactly the detail endpoint for the clicked execution', async () => {
    await openDetails();
    await screen.findByText('FULL STDOUT FROM DETAIL');

    const detailCalls = fetchWithAuthMock.mock.calls.filter(([url]) =>
      String(url).startsWith('/scripts/executions/')
    );
    expect(detailCalls).toHaveLength(1);
    expect(detailCalls[0][0]).toBe(DETAIL_URL);
  });

  it('keeps the list row metadata in the modal when the detail fetch fails', async () => {
    mockApi(() => jsonResponse({ error: 'boom' }, 500));

    await openDetails();
    await waitFor(() =>
      expect(fetchWithAuthMock.mock.calls.some(([url]) => url === DETAIL_URL)).toBe(true)
    );

    // The modal must not blank out or unmount: status, hostname and exit code
    // from the list row are still on screen.
    expect(screen.getByText('Execution Details')).toBeInTheDocument();
    expect(screen.getByText('Script completed successfully')).toBeInTheDocument();
    expect(screen.getAllByText('alpha-01').length).toBeGreaterThan(0);
    // The record never arrived, so the window cannot say there was no output.
    expect(await screen.findByTestId('execution-output-error')).toBeInTheDocument();
    expect(screen.queryByText('No output')).toBeNull();
    expect(screen.queryByText('(empty)')).toBeNull();
  });

  it('keeps the modal usable when the detail fetch rejects outright', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [listRow] });
      if (url === '/devices') return jsonResponse({ devices: [] });
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url === DETAIL_URL) throw new Error('network down');
      return jsonResponse({}, 404);
    });

    await openDetails();

    expect(screen.getByText('Execution Details')).toBeInTheDocument();
    expect(screen.getAllByText('alpha-01').length).toBeGreaterThan(0);
    expect(await screen.findByTestId('execution-output-error')).toBeInTheDocument();
  });

  it('closes the details modal without leaving the fetched record on screen', async () => {
    await openDetails();
    await screen.findByText('FULL STDOUT FROM DETAIL');

    fireEvent.click(screen.getByText('Close'));

    await waitFor(() => expect(screen.queryByText('Execution Details')).toBeNull());
    expect(screen.queryByText('FULL STDOUT FROM DETAIL')).toBeNull();
  });

  it('refreshes executions only when the admission includes an admitted target', async () => {
    let executionListCalls = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) {
        executionListCalls += 1;
        return jsonResponse({ executions: [listRow] });
      }
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: 'device-1', admission: 'admitted', executionId: 'execution-2' }],
        }, 201);
      }
      return jsonResponse({}, 404);
    });

    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Confirm Execute'));

    await waitFor(() => expect(executionListCalls).toBeGreaterThanOrEqual(2));
  });

  // #4885 — "Run again" from the execution-details modal.
  it('opens the execute modal pre-filled with the clicked execution\'s device and parameters', async () => {
    mockApi(() =>
      jsonResponse({
        ...listRow,
        stdout: 'FULL STDOUT FROM DETAIL',
        stderr: '',
        parameters: { target: 'C:\\Temp', force: true },
      })
    );

    await openDetails();
    await screen.findByText('FULL STDOUT FROM DETAIL');

    fireEvent.click(screen.getByTestId('execution-run-again'));

    // The details view is gone (replaced by the execute flow), and the
    // execute modal received exactly this execution's device + parameters —
    // not an empty/blank form.
    expect(screen.queryByText('Execution Details')).toBeNull();
    expect(await screen.findByTestId('mock-initial-device-ids')).toHaveTextContent(
      JSON.stringify([listRow.deviceId])
    );
    expect(screen.getByTestId('mock-initial-parameters')).toHaveTextContent(
      JSON.stringify({ target: 'C:\\Temp', force: true })
    );
  });

  it.each([
    ['no answer came', () => { throw new TypeError('Failed to fetch'); }, 2],
    ['a gateway answered', () => jsonResponse(null, 504), 2],
    ['the start was refused', () => jsonResponse({ error: 'No' }, 400), 1],
    ['it was never sent', () => { throw Object.assign(new Error('x'), { name: 'AuthThrottledError' }); }, 1],
  ])('reads the list again only when it is not known whether the script started: %s', async (_name, answer, reads) => {
    onExecuteFailed.mockClear();
    let started = false;
    let listReads = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) {
        listReads += 1;
        return jsonResponse({ executions: started ? [{ ...listRow, id: 'execution-2', deviceHostname: 'started-anyway' }, listRow] : [listRow] });
      }
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (init?.method === 'POST') { started = true; return answer(); }
      return jsonResponse({}, 404);
    });
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(onExecuteFailed).toHaveBeenCalledTimes(1));
    if (reads === 2) expect(await screen.findByText('started-anyway')).toBeInTheDocument();
    expect(listReads).toBe(reads);
  });

  it('does not refresh executions for a typed all-target rejection', async () => {
    let executionListCalls = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) {
        executionListCalls += 1;
        return jsonResponse({ executions: [listRow] });
      }
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          status: 'rejected',
          targets: [{ requestedDeviceId: 'device-1', admission: 'denied', reasonCode: 'site_access_denied' }],
        }, 201);
      }
      return jsonResponse({}, 404);
    });

    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => url === `/scripts/${SCRIPT_ID}/execute`)).toBe(true));

    expect(executionListCalls).toBe(1);
  });
});

// #4886 follow-up: "Run again" (and the plain "Run Script" toolbar button) on
// this page never navigated to the new execution the way ScriptsPage's
// library run does -- the operator was left staring at a page that had
// merely refetched in place, with no indication of which row was new.
describe('ScriptExecutionsPage post-run navigation (#4886 mirror)', () => {
  it('navigates to the device Scripts tab, highlighting the new execution, after a successful run', async () => {
    const { navigateTo } = await import('@/lib/navigation');
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [listRow] });
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: 'device-1', admission: 'admitted', executionId: 'execution-new' }],
        }, 201);
      }
      return jsonResponse({}, 404);
    });

    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Confirm Execute'));

    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/devices/device-1#scripts/execution-new'));
  });

  it('does not navigate or close the modal when a fully admitted run carries warnings', async () => {
    const { navigateTo } = await import('@/lib/navigation');
    vi.mocked(navigateTo).mockClear();
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [listRow] });
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          status: 'queued',
          targets: [{ requestedDeviceId: 'device-1', admission: 'admitted', executionId: 'execution-new' }],
          warnings: ['GROUP_REFUSED:group-2'],
        }, 201);
      }
      return jsonResponse({}, 404);
    });

    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => url === `/scripts/${SCRIPT_ID}/execute`)).toBe(true));

    expect(screen.getByText('Confirm Execute')).toBeTruthy();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('does not navigate when every target was rejected', async () => {
    const { navigateTo } = await import('@/lib/navigation');
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [listRow] });
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          status: 'rejected',
          targets: [{ requestedDeviceId: 'device-1', admission: 'denied', reasonCode: 'site_access_denied' }],
        }, 201);
      }
      return jsonResponse({}, 404);
    });

    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click(await screen.findByText('Run Script'));
    fireEvent.click(await screen.findByText('Confirm Execute'));
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => url === `/scripts/${SCRIPT_ID}/execute`)).toBe(true));

    expect(navigateTo).not.toHaveBeenCalled();
  });
});

describe('ScriptExecutionsPage back link', () => {
  beforeEach(() => {
    mockApi(() => jsonResponse({ ...listRow }));
  });

  it('leads back to the script by its name', async () => {
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);

    expect(await screen.findByRole('link', { name: 'Disk Cleanup' })).toHaveAttribute(
      'href',
      `/scripts/${SCRIPT_ID}`,
    );
  });
});

describe('ScriptExecutionsPage — the output in the details window', () => {
  const detailCalls = () => fetchWithAuthMock.mock.calls.filter(([url]) => url === DETAIL_URL).length;
  const noOutputClaimed = () => {
    expect(screen.queryByText('No output')).toBeNull();
    expect(screen.queryByText('(empty)')).toBeNull();
  };

  it('says it is loading until the record is read, then "No output" for a finished run without any', async () => {
    let answer!: (response: Response) => void;
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [listRow] });
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url === DETAIL_URL) return new Promise<Response>((resolve) => { answer = resolve; });
      return jsonResponse({}, 404);
    });
    await openDetails();
    expect(screen.getByTestId('execution-output-loading')).toBeInTheDocument();
    noOutputClaimed();

    await act(async () => answer(jsonResponse({ ...listRow, stdout: null, stderr: null })));
    expect(await screen.findByText('No output')).toBeInTheDocument();
    expect(screen.queryByTestId('execution-output-loading')).toBeNull();
  });

  it('Retry reads the record again after a failed read', async () => {
    let fail = true;
    mockApi(() => (fail ? jsonResponse({ error: 'boom' }, 500) : jsonResponse({ ...listRow, stdout: 'SECOND TRY' })));
    await openDetails();
    const error = await screen.findByTestId('execution-output-error');
    noOutputClaimed();

    fail = false;
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('SECOND TRY')).toBeInTheDocument();
    expect(screen.queryByTestId('execution-output-error')).toBeNull();
    expect(detailCalls()).toBe(2);
  });

  it('a late answer for a run that was closed does not reach the run opened after it', async () => {
    const other = { ...listRow, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', deviceHostname: 'bravo-02' };
    const answers: Record<string, (response: Response) => void> = {};
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [listRow, other] });
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url.startsWith('/scripts/executions/')) return new Promise<Response>((resolve) => { answers[url] = resolve; });
      return jsonResponse({}, 404);
    });
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click((await screen.findAllByRole('button', { name: /^View details/ }))[0]!);
    await waitFor(() => expect(answers[DETAIL_URL]).toBeDefined());
    fireEvent.click(screen.getByText('Close'));
    fireEvent.click(screen.getAllByRole('button', { name: /^View details/ })[1]!);
    await screen.findByText('Execution Details');

    await act(async () => answers[DETAIL_URL]!(jsonResponse({ ...listRow, stdout: 'OF THE FIRST RUN' })));
    expect(screen.getByTestId('execution-output-loading')).toBeInTheDocument();
    expect(screen.queryByText('OF THE FIRST RUN')).toBeNull();
  });

  it('a late answer for a closed run leaves the output of the open run on screen', async () => {
    const other = { ...listRow, id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', deviceHostname: 'bravo-02' };
    const answers: Record<string, (response: Response) => void> = {};
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [listRow, other] });
      if (url === '/orgs/sites') return jsonResponse({ sites: [] });
      if (url.startsWith('/scripts/executions/')) return new Promise<Response>((resolve) => { answers[url] = resolve; });
      return jsonResponse({}, 404);
    });
    const otherUrl = `/scripts/executions/${other.id}`;
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click((await screen.findAllByRole('button', { name: /^View details/ }))[0]!);
    await waitFor(() => expect(answers[DETAIL_URL]).toBeDefined());
    fireEvent.click(screen.getByText('Close'));
    fireEvent.click(screen.getAllByRole('button', { name: /^View details/ })[1]!);
    await waitFor(() => expect(answers[otherUrl]).toBeDefined());
    await act(async () => answers[otherUrl]!(jsonResponse({ ...other, stdout: null })));
    expect(screen.getByText('No output')).toBeInTheDocument();

    await act(async () => answers[DETAIL_URL]!(jsonResponse({ ...listRow, stdout: 'OF THE FIRST RUN' })));
    expect(screen.getByText('No output')).toBeInTheDocument();
    expect(screen.queryByTestId('execution-output-loading')).toBeNull();
  });

  describe('a run that is still going when the window opens', () => {
    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });

    it.each(['running', 'queued', 'pending', 'cancelling'])('%s: says so, and reads the output when the run ends', async (status) => {
      let ended = false;
      const row = () => (ended ? listRow : { ...listRow, status, duration: undefined, exitCode: undefined });
      fetchWithAuthMock.mockImplementation(async (url: string) => {
        if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
        if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [row()] });
        if (url === '/orgs/sites') return jsonResponse({ sites: [] });
        if (url === DETAIL_URL) return jsonResponse({ ...row(), stdout: ended ? 'WRITTEN AT THE END' : null });
        return jsonResponse({}, 404);
      });
      await openDetails();
      expect(await screen.findByTestId('execution-output-waiting')).toBeInTheDocument();
      noOutputClaimed();
      expect(detailCalls()).toBe(1);

      ended = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(await screen.findByText('WRITTEN AT THE END')).toBeInTheDocument();
      expect(screen.queryByTestId('execution-output-waiting')).toBeNull();

      // Finished and read: nothing asks again.
      await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      expect(detailCalls()).toBe(2);
    });

    const running = { ...listRow, status: 'running', duration: undefined, exitCode: undefined };

    it('a first read that is answered after the run ended is waited for, and the read after it brings the output', async () => {
      let ended = false;
      const answers: Array<(response: Response) => void> = [];
      fetchWithAuthMock.mockImplementation(async (url: string) => {
        if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
        if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: [ended ? listRow : running] });
        if (url === '/orgs/sites') return jsonResponse({ sites: [] });
        if (url === DETAIL_URL) return new Promise<Response>((resolve) => { answers.push(resolve); });
        return jsonResponse({}, 404);
      });
      await openDetails();
      await waitFor(() => expect(answers).toHaveLength(1));
      ended = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      // One read at a time: the second waits for the first.
      expect(answers).toHaveLength(1);
      await act(async () => answers[0]!(jsonResponse({ ...running, stdout: null })));
      // That answer is from before the end: it neither sets the run going again nor says that it wrote nothing.
      noOutputClaimed();
      expect(screen.queryByTestId('cancel-execution')).toBeNull();
      await waitFor(() => expect(answers).toHaveLength(2));
      await act(async () => answers[1]!(jsonResponse({ ...listRow, stdout: 'WRITTEN AT THE END' })));
      expect(screen.getByText('WRITTEN AT THE END')).toBeInTheDocument();
      expect(screen.queryByTestId('execution-output-waiting')).toBeNull();
    });

    it('a run that newer ones pushed off the list is still followed to its end', async () => {
      let ended = false;
      let listed = true;
      fetchWithAuthMock.mockImplementation(async (url: string) => {
        if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
        if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return jsonResponse({ executions: listed ? [running] : [] });
        if (url === '/orgs/sites') return jsonResponse({ sites: [] });
        if (url === DETAIL_URL) return jsonResponse(ended ? { ...listRow, stdout: 'WRITTEN AT THE END' } : { ...running, stdout: null });
        return jsonResponse({}, 404);
      });
      await openDetails();
      await screen.findByTestId('execution-output-waiting');
      listed = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(screen.getByTestId('execution-output-waiting')).toBeInTheDocument();
      ended = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(await screen.findByText('WRITTEN AT THE END')).toBeInTheDocument();
    });
  });
});

describe('ScriptExecutionsPage: the list updates by itself', () => {
  let hidden = false;
  let status = 'queued';
  const listCalls = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)).length;
  // In steps: the wait for the next read starts once the page has drawn the last one.
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= 500) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 500)); });
  };
  const setHidden = (value: boolean) => act(async () => {
    hidden = value;
    document.dispatchEvent(new Event('visibilitychange'));
  });

  beforeEach(() => {
    hidden = false;
    status = 'queued';
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'));
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script });
      if (String(url).startsWith(`/scripts/${SCRIPT_ID}/executions?`)) {
        return jsonResponse({ executions: [{ id: 'e1', scriptId: SCRIPT_ID, scriptName: script.name, deviceId: 'd1', deviceHostname: 'alpha-01', status, startedAt: '2026-09-01T00:00:00.000Z' }] });
      }
      return jsonResponse({ sites: [] });
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const open = async () => {
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    await screen.findByText('alpha-01');
    return listCalls();
  };

  it.each(['queued', 'pending'])('asks calmly while every unfinished run waits for its device (%s)', async (waiting) => {
    status = waiting;
    const first = await open();
    await pass(10_000);
    expect(listCalls()).toBe(first);
    await pass(21_000);
    expect(listCalls()).toBe(first + 1);

    // The device came back: from here the list follows the run closely, and stops with it.
    status = 'running';
    await pass(30_000);
    const running = listCalls();
    await pass(4_100);
    expect(listCalls()).toBeGreaterThanOrEqual(running + 2);
    status = 'completed';
    await pass(2_100);
    const done = listCalls();
    await pass(60_000);
    expect(listCalls()).toBe(done);
  });

  it.each(['queued', 'running'])('stops while the tab is hidden, and reads at once when it is back (%s)', async (unfinished) => {
    status = unfinished;
    await open();
    await setHidden(true);
    const before = listCalls();
    await pass(90_000);
    expect(listCalls()).toBe(before);
    await setHidden(false);
    expect(listCalls()).toBe(before + 1);
    await pass(31_000);
    expect(listCalls()).toBeGreaterThan(before + 1);
  });

  describe('an answer that takes long', () => {
    let answers: Array<(status: string) => Promise<void>>;
    beforeEach(() => { answers = []; });
    const holdLists = () => {
      const usual = fetchWithAuthMock.getMockImplementation()!;
      fetchWithAuthMock.mockImplementation((url: string, init?: never) => {
        if (!url.startsWith(`/scripts/${SCRIPT_ID}/executions?`)) return usual(url, init);
        return new Promise<Response>((resolve) => {
          answers.push((answer) => act(async () => {
            if (answer === 'fails') return resolve(jsonResponse({ error: 'x' }, 500));
            resolve(jsonResponse({ executions: [{ id: 'e1', scriptId: SCRIPT_ID, scriptName: script.name, deviceId: 'd1', deviceHostname: 'alpha-01', status: answer, startedAt: '2026-09-01T00:00:00.000Z' }] }));
          }));
        });
      });
    };
    const shown = () => screen.getByText('alpha-01').closest('tr')!.textContent;

    it('asks for the list once at a time, so no older answer can come after a newer one', async () => {
      status = 'running';
      await open();
      holdLists();
      await pass(10_100);
      expect(answers).toHaveLength(1);
      await answers[0]!('running');
      await pass(2_600);
      expect(answers).toHaveLength(2);
      await answers[1]!('completed');
      expect(shown()).toMatch(/Completed/);
      const done = listCalls();
      await pass(60_000);
      expect(listCalls()).toBe(done);
    });

    it('goes on after a read that failed, says so meanwhile, and takes it back with the next answer', async () => {
      status = 'running';
      await open();
      holdLists();
      await pass(2_600);
      await answers[0]!('fails');
      expect(screen.getByTestId('script-runs-stale')).toBeInTheDocument();
      expect(shown()).toMatch(/Running/);
      await pass(2_600);
      expect(answers).toHaveLength(2);
      await answers[1]!('completed');
      expect(shown()).toMatch(/Completed/);
      expect(screen.queryByTestId('script-runs-stale')).toBeNull();
    });
  });

  it('asks nothing when every run has ended, also when the tab comes back', async () => {
    status = 'completed';
    const first = await open();
    await pass(60_000);
    await setHidden(true);
    await setHidden(false);
    expect(listCalls()).toBe(first);
  });
});

describe('running a script from its runs page', () => {
  const withPermissions = (actions: string[]) =>
    useAuthStore.setState({ user: { id: 'u1', permissions: actions.map((action) => ({ resource: 'scripts', action })) } as never });

  it('offers only the sites of the organization of the script, and reads its status as the list does', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === `/scripts/${SCRIPT_ID}`) return jsonResponse({ script: { ...script, status: undefined, orgId: 'org-a' } });
      if (url.includes('/executions?')) return jsonResponse({ executions: [listRow] });
      if (url.startsWith('/orgs/sites')) {
        const own = new URL(url, 'http://x').searchParams.get('organizationId');
        const rows = [{ id: 's1', orgId: 'org-a', name: 'Acme HQ' }, { id: 's2', orgId: 'org-b', name: 'Globex HQ' }].filter((site) => !own || site.orgId === own);
        return jsonResponse({ data: rows, pagination: { page: 1, limit: 100, total: rows.length } });
      }
      return jsonResponse({}, 404);
    });
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run Script' }));
    await waitFor(() => expect(screen.getByTestId('mock-sites')).toHaveTextContent('Acme HQ'));
    expect(screen.getByTestId('mock-sites')).not.toHaveTextContent('Globex');
    expect(screen.queryByText('Unknown')).toBeNull();
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it('offers no run without the right to run scripts', async () => {
    withPermissions(['read']);
    mockApi(() => jsonResponse(listRow));
    await openDetails();
    expect(screen.queryByRole('button', { name: 'Run Script' })).toBeNull();
    expect(screen.queryByRole('button', { name: /run again/i })).toBeNull();
  });
});

describe('the way back to the list', () => {
  beforeEach(() => window.sessionStorage.setItem('breeze.list.scripts', JSON.stringify({
    userId: 'u1', orgId: useOrgStore.getState().currentOrgId, hash: 'q=clean&sort=name.desc&page=3',
  })));
  afterEach(() => window.sessionStorage.clear());

  it('"Scripts" leads to the list with its filter, order and page', async () => {
    mockApi(() => jsonResponse(listRow));
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    await screen.findByText('alpha-01');
    expect(screen.getByRole('link', { name: 'Scripts' })).toHaveAttribute('href', '/scripts#q=clean&sort=name.desc&page=3');
  });

  it('so does the link of a script that cannot be opened', async () => {
    fetchWithAuthMock.mockImplementation(async () => jsonResponse({ error: 'Not found' }, 404));
    render(<ScriptExecutionsPage scriptId={SCRIPT_ID} />);
    expect(await screen.findByRole('link', { name: /Back to scripts/i })).toHaveAttribute('href', '/scripts#q=clean&sort=name.desc&page=3');
  });
});
