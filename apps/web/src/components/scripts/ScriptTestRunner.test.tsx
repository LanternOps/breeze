import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useOrgStore } from '../../stores/orgStore';
import ScriptTestRunner from './ScriptTestRunner';

const { fetchWithAuthMock, showToastMock } = vi.hoisted(() => ({ fetchWithAuthMock: vi.fn(), showToastMock: vi.fn() }));

vi.mock('../shared/Toast', () => ({ showToast: showToastMock }));

vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
// The live session list (GET /devices/:id/sessions/live) needs devices:execute
// or remote:access; the default grants cover it.
const perms = vi.hoisted(() => ({ granted: new Set<string>(['scripts:execute', 'devices:read', 'devices:execute']) }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => perms.granted.has(`${r}:${a}`) }),
}));
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: fetchWithAuthMock };
});

const SCRIPT_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const DEVICE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const EXECUTION_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

// Real GET /devices shape: the API emits `osType`, not `os` — the component
// must normalise (regression: the picker filtered on `os` and matched nothing).
const onlineDevice = { id: DEVICE_ID, hostname: 'test-box', osType: 'windows', status: 'online' };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

type Row = { id: string; hostname: string; osType: string; status: string };
/** What the API says about devices: the list to choose from, with its filters, or one device by its id. */
function devicesAnswer(url: string, rows: object[]) {
  const { pathname, searchParams } = new URL(url, 'http://x');
  const all = rows as Row[];
  if (pathname !== '/devices/options') return jsonResponse(all.find((row) => pathname === `/devices/${row.id}`) ?? {});
  const held = searchParams.get('includeIds')?.split(',') ?? [];
  const wanted = all.filter((row) => held.includes(row.id)
    || ((!searchParams.has('osType') || searchParams.get('osType')!.split(',').includes(row.osType))
      && row.hostname.toLowerCase().includes((searchParams.get('search') ?? '').toLowerCase())));
  return jsonResponse({
    data: wanted.map((row) => ({ displayName: null, siteId: null, siteName: null, ...row })),
    page: { nextCursor: null, returned: wanted.length, total: wanted.length, hasMore: false, observedAt: '' },
  });
}

const deviceButton = () => screen.getByTestId('test-device-select');
const chosenId = () => deviceButton().getAttribute('data-device-id');
const openList = () => { if (deviceButton().getAttribute('aria-expanded') !== 'true') fireEvent.click(deviceButton()); };
const pick = async (name: string) => {
  openList();
  fireEvent.click(await screen.findByRole('radio', { name: new RegExp(name) }));
};

describe('ScriptTestRunner', () => {
  beforeEach(() => {
    localStorage.clear();
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      return jsonResponse({}, 404);
    });
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  // Fake timers let the poll loop (POLL_INTERVAL_MS = 2000) run to its deadline
  // in milliseconds of wall clock instead of minutes — the deadline path is
  // untestable with real timers.
  const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it.each([
    [{ admission: 'denied', reasonCode: 'quota_used_up' }, 'The server refused to run this script on this device (quota_used_up)'],
    [{ admission: 'suppressed' }, 'The server skipped this device'],
    [{ admission: 'excluded' }, 'The server left this device out of the run'],
  ])('a refused test run says why: %o', async (judged, text) => {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({ requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', status: 'rejected', targets: [{ requestedDeviceId: DEVICE_ID, ...judged }] }, 201);
      }
      return jsonResponse({}, 404);
    });
    render(<ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />);
    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  describe('no answer to the start', () => {
    const runs = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).endsWith('/execute')).length;
    const start = async (isDirty = false) => {
      fetchWithAuthMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice, { ...onlineDevice, id: 'other', hostname: 'other-box' }]);
        if (url === `/scripts/${SCRIPT_ID}/execute`) throw new TypeError('Failed to fetch');
        return jsonResponse({}, 404);
      });
      const props = { scriptId: SCRIPT_ID, osTypes: ['windows' as const], onSaveChanges: async () => true };
      const view = render(<ScriptTestRunner {...props} isDirty={isDirty} />);
      await pick('test-box');
      fireEvent.click(screen.getByTestId('test-run-button'));
      return (dirty: boolean) => view.rerender(<ScriptTestRunner {...props} isDirty={dirty} />);
    };

    it('says that the outcome is not known, with a link to the runs, and keeps Run inactive', async () => {
      await start();
      expect(await screen.findByTestId('test-run-not-known')).toHaveTextContent('it is not known whether the script was queued');
      expect(showToastMock).toHaveBeenCalledTimes(1);
      expect(showToastMock.mock.calls[0]![0]).toMatchObject({ type: 'warning', action: { label: 'Open the list of runs' } });
      expect(screen.getByTestId('test-run-button')).toBeDisabled();
      fireEvent.click(screen.getByTestId('test-run-button'));
      expect(runs()).toBe(1);
    });

    it('offers Run again for another device', async () => {
      await start();
      await screen.findByTestId('test-run-not-known');
      await pick('other-box');
      expect(screen.getByTestId('test-run-button')).toBeEnabled();
      expect(screen.queryByTestId('test-run-not-known')).toBeNull();
    });

    it('offers Run again after the script was edited', async () => {
      const edit = await start();
      await screen.findByTestId('test-run-not-known');
      edit(true);
      await waitFor(() => expect(screen.getByTestId('test-run-button')).toBeEnabled());
    });
  });

  it('gives the test device a real accessible name, with the chosen device (#7156)', async () => {
    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );
    expect(screen.getByRole('button', { name: 'Test device Select a test device…' })).toHaveAttribute('aria-expanded', 'false');
    await pick('test-box');
    expect(screen.getByRole('button', { name: 'Test device test-box' })).toHaveFocus();
  });

  it('disables test runs and explains why when the script was never saved', async () => {
    render(
      <ScriptTestRunner osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );

    expect(await screen.findByText(/save the script once/i)).toBeInTheDocument();
    expect(screen.getByTestId('test-run-button')).toBeDisabled();
    expect(screen.getByTestId('test-device-select')).toBeDisabled();
  });

  it('offers only devices of the systems that the script is for', async () => {
    const macBox = { ...onlineDevice, id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', hostname: 'mac-box', osType: 'macos' };
    fetchWithAuthMock.mockImplementation(async (url: string) => devicesAnswer(url, [onlineDevice, macBox]));
    const props = { scriptId: SCRIPT_ID, isDirty: false, onSaveChanges: async () => true };
    const view = render(<ScriptTestRunner {...props} osTypes={['windows']} />);
    openList();
    expect(await screen.findByRole('radio', { name: /test-box/ })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: /mac-box/ })).toBeNull();
    expect(fetchWithAuthMock.mock.calls.map(([url]) => String(url)).every((url) => url.includes('osType=windows'))).toBe(true);
    view.rerender(<ScriptTestRunner {...props} osTypes={['linux', 'windows']} />);
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes('osType=linux%2Cwindows'))).toBe(true));
    await waitFor(() => expect(screen.getByRole('radio', { name: /test-box/ })).toBeEnabled());
    expect(screen.queryByRole('radio', { name: /mac-box/ })).toBeNull();
  });

  it('runs on the selected device and renders the execution output when it completes', async () => {
    let polls = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }],
        }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        polls += 1;
        return jsonResponse({
          id: EXECUTION_ID,
          status: 'completed',
          exitCode: 0,
          stdout: 'hello from test-box',
          stderr: '',
        });
      }
      return jsonResponse({}, 404);
    });

    const onExecutionChange = vi.fn();
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        isDirty={false}
        onSaveChanges={async () => true}
        onExecutionChange={onExecutionChange}
      />
    );

    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));

    await waitFor(() => expect(onExecutionChange).toHaveBeenCalledWith(EXECUTION_ID));
    await waitFor(
      () => expect(screen.getByText('hello from test-box')).toBeInTheDocument(),
      { timeout: 5000 }
    );
    expect(polls).toBeGreaterThan(0);

    const executeCall = fetchWithAuthMock.mock.calls.find(([url]) => url === `/scripts/${SCRIPT_ID}/execute`);
    expect(JSON.parse((executeCall![1] as RequestInit).body as string)).toMatchObject({
      deviceIds: [DEVICE_ID],
      triggerType: 'manual',
    });
  }, 10000);

  // #6537 — the test runner is where an author checks a custom-field marker,
  // and it used to show only stdout/stderr: a write rejected as
  // not_script_writable (the default for every new field) was invisible.
  it('surfaces the custom-field write-back outcome, including rejections', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }],
        }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        return jsonResponse({
          id: EXECUTION_ID,
          status: 'completed',
          exitCode: 0,
          stdout: null,
          stderr: '',
          customFieldResult: {
            applied: [],
            rejected: [
              { key: 'ram_slot_type', reason: 'not_script_writable' },
              { key: 'ram_slot_tpe', reason: 'unknown_field' },
            ],
          },
        });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );

    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));

    const rejected = await screen.findByTestId('exec-custom-fields-rejected', {}, { timeout: 5000 });
    expect(rejected).toHaveTextContent('ram_slot_type');
    expect(rejected).toHaveTextContent('Field is not script-writable');
    expect(rejected).toHaveTextContent('ram_slot_tpe');
    expect(rejected).toHaveTextContent('No custom field with this key');
  }, 10000);

  it('renders no custom-field section for a run that wrote nothing', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }],
        }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        return jsonResponse({
          id: EXECUTION_ID, status: 'completed', exitCode: 0, stdout: 'plain', stderr: '', customFieldResult: null,
        });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );

    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));

    await screen.findByText('plain', {}, { timeout: 5000 });
    expect(screen.queryByTestId('exec-custom-fields-applied')).toBeNull();
  }, 10000);

  it('shows a typed rejection inline and never polls an execution', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          status: 'rejected',
          targets: [{
            requestedDeviceId: DEVICE_ID,
            admission: 'suppressed',
            reasonCode: 'maintenance_suppressed',
          }],
        }, 201);
      }
      return jsonResponse({}, 404);
    });

    const onExecutionChange = vi.fn();
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        isDirty={false}
        onSaveChanges={async () => true}
        onExecutionChange={onExecutionChange}
      />
    );

    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));

    expect(await screen.findByText('Skipped: device is in a maintenance window')).toBeInTheDocument();
    expect(onExecutionChange).not.toHaveBeenCalled();
    expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes('/executions/'))).toBe(false);
  });

  it('saves first when the form is dirty and aborts the run when the save fails', async () => {
    const onSaveChanges = vi.fn(async () => false);
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        isDirty={true}
        onSaveChanges={onSaveChanges}
      />
    );

    await pick('test-box');
    expect(screen.getByTestId('test-run-button')).toHaveTextContent(/save/i);
    fireEvent.click(screen.getByTestId('test-run-button'));

    await waitFor(() => expect(onSaveChanges).toHaveBeenCalledTimes(1));
    // The execute endpoint must never be hit after a failed save.
    expect(fetchWithAuthMock.mock.calls.some(([url]) => String(url).includes('/execute'))).toBe(false);
    expect(await screen.findByText(/save failed/i)).toBeInTheDocument();
  });

  it('blocks runs when a required parameter has no default', async () => {
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        parameters={[{ name: 'target', type: 'string', required: true, defaultValue: '' }]}
        isDirty={false}
        onSaveChanges={async () => true}
      />
    );

    await pick('test-box');
    expect(screen.getByTestId('test-run-button')).toBeDisabled();
    expect(screen.getByText(/target/)).toBeInTheDocument();
  });

  // #3409 PR4c-2: a `tenantSecret` row is forced `required: true` and the shared
  // schema REJECTS a `defaultValue` on it, so gating Test Run on
  // "required with no default" over the whole list locked the button forever and
  // told the author to do something the schema forbids.
  it('leaves test runs enabled when the only required parameter is a secret', async () => {
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        parameters={[
          { name: 'api_token', type: 'string', required: true, source: 'tenantSecret', variableKey: 'vendor_password' },
        ]}
        isDirty={false}
        onSaveChanges={async () => true}
      />
    );

    await pick('test-box');
    expect(screen.getByTestId('test-run-button')).toBeEnabled();
    expect(screen.queryByText(/Required parameters without defaults/i)).toBeNull();
  });

  it('leaves test runs enabled when a required parameter is bound to a tenant variable', async () => {
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        parameters={[
          { name: 'api_key', type: 'string', required: true, source: 'tenantVariable', variableKey: 'vendor_token' },
        ]}
        isDirty={false}
        onSaveChanges={async () => true}
      />
    );

    await pick('test-box');
    expect(screen.getByTestId('test-run-button')).toBeEnabled();
  });

  // A bound parameter's `defaultValue` is the SERVER's fallback (resolved value
  // -> definition default -> missing). Sending it as a runtime value would be
  // ignored and reported back in `ignoredParameters`.
  it('never submits a bound parameter as a runtime value', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({ requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'queued', targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }] }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        return jsonResponse({ id: EXECUTION_ID, status: 'completed', exitCode: 0, stdout: '', stderr: '' });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        parameters={[
          { name: 'message', type: 'string', required: true, defaultValue: 'hello' },
          { name: 'api_key', type: 'string', required: true, defaultValue: 'fallback', source: 'tenantVariable', variableKey: 'vendor_token' },
          { name: 'org', type: 'string', required: true, defaultValue: 'seed', source: 'builtin', builtinKey: 'org.name' },
        ]}
        isDirty={false}
        onSaveChanges={async () => true}
      />
    );

    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));

    await waitFor(() => expect(
      fetchWithAuthMock.mock.calls.some(([url]) => url === `/scripts/${SCRIPT_ID}/execute`)
    ).toBe(true));
    const executeCall = fetchWithAuthMock.mock.calls.find(([url]) => url === `/scripts/${SCRIPT_ID}/execute`);
    const body = JSON.parse((executeCall![1] as RequestInit).body as string) as { parameters: Record<string, unknown> };
    expect(body.parameters).toEqual({ message: 'hello' });
  });

  it('treats a cancelled execution as terminal and shows its status', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({ requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'queued', targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }] }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        return jsonResponse({ id: EXECUTION_ID, status: 'cancelled', stdout: '', stderr: '' });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );
    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));

    await waitFor(
      () => expect(screen.getByText(/cancelled/i)).toBeInTheDocument(),
      { timeout: 5000 }
    );
    // Terminal — the button is usable again, no deadline error.
    expect(screen.getByTestId('test-run-button')).not.toBeDisabled();
  }, 10000);

  it('stops polling on a permanent 404 instead of retrying to the deadline', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({ requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'queued', targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }] }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) return jsonResponse({ error: 'gone' }, 404);
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );
    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));

    await waitFor(
      () => expect(screen.getByText(/could not read the run result/i)).toBeInTheDocument(),
      { timeout: 5000 }
    );
    const pollCalls = fetchWithAuthMock.mock.calls.filter(([url]) => String(url).includes('/executions/'));
    expect(pollCalls.length).toBe(1);
  }, 10000);

  it('does not fetch the device list for a never-saved script', async () => {
    render(
      <ScriptTestRunner osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );
    await screen.findByText(/save the script once/i);
    expect(fetchWithAuthMock.mock.calls.some(([url]) => url.startsWith('/devices'))).toBe(false);
  });

  it('remembers the pinned device per script and reports it to the parent', async () => {
    localStorage.setItem(`breeze:script-test-device:${SCRIPT_ID}`, DEVICE_ID);
    const onTestDeviceChange = vi.fn();
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        isDirty={false}
        onSaveChanges={async () => true}
        onTestDeviceChange={onTestDeviceChange}
      />
    );

    await waitFor(() => expect(onTestDeviceChange).toHaveBeenCalledWith(DEVICE_ID));
    expect(chosenId()).toBe(DEVICE_ID);
  });

  it('terminalises the run on a permanent poll failure and re-polls the same execution on retry', async () => {
    vi.useFakeTimers();
    let polls = 0;
    let pollGone = true;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({ requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'queued', targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }] }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        polls += 1;
        if (pollGone) return jsonResponse({ error: 'gone' }, 404);
        return jsonResponse({ id: EXECUTION_ID, status: 'completed', exitCode: 0, stdout: 'recovered output', stderr: '' });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );
    await flush();
    openList();
    fireEvent.click(screen.getByRole('radio', { name: /test-box/ }));
    fireEvent.click(screen.getByTestId('test-run-button'));
    await flush(4000);

    expect(polls).toBe(1);
    expect(screen.getByText(/could not read the run result/i)).toBeInTheDocument();
    // The run must not still be presented as in flight: no spinning status chip,
    // and the Run button is only re-enabled because nothing is running.
    expect(screen.queryByText('Queued')).toBeNull();
    expect(screen.queryByText('Running')).toBeNull();
    expect(screen.getByTestId('test-run-button')).not.toBeDisabled();

    // Recovery must re-read the SAME execution, never start a second run.
    pollGone = false;
    fireEvent.click(screen.getByTestId('test-poll-retry'));
    await flush(4000);

    expect(screen.getByText('recovered output')).toBeInTheDocument();
    expect(polls).toBe(2);
    expect(fetchWithAuthMock.mock.calls.filter(([url]) => String(url).includes('/execute')).length).toBe(1);
  });

  it('keeps polling through a 429 — a rate limit is not a permanent failure', async () => {
    vi.useFakeTimers();
    let polls = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({ requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'queued', targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }] }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        polls += 1;
        if (polls <= 2) return jsonResponse({ error: 'rate limited' }, 429);
        return jsonResponse({ id: EXECUTION_ID, status: 'completed', exitCode: 0, stdout: 'after the limit', stderr: '' });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );
    await flush();
    openList();
    fireEvent.click(screen.getByRole('radio', { name: /test-box/ }));
    fireEvent.click(screen.getByTestId('test-run-button'));
    await flush(10000);

    expect(polls).toBeGreaterThanOrEqual(3);
    expect(screen.getByText('after the limit')).toBeInTheDocument();
    expect(screen.queryByText(/could not read the run result/i)).toBeNull();
  });

  it('terminalises the run when the poll deadline expires', async () => {
    vi.useFakeTimers();
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [onlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({ requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'queued', targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }] }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        return jsonResponse({ id: EXECUTION_ID, status: 'running' });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        timeoutSeconds={1}
        isDirty={false}
        onSaveChanges={async () => true}
      />
    );
    await flush();
    openList();
    fireEvent.click(screen.getByRole('radio', { name: /test-box/ }));
    fireEvent.click(screen.getByTestId('test-run-button'));
    // Deadline is timeoutSeconds + 120s of slack.
    await flush(130_000);

    expect(screen.getByText(/still no result/i)).toBeInTheDocument();
    expect(screen.queryByText('Running')).toBeNull();
    expect(screen.queryByText('Queued')).toBeNull();
    expect(screen.getByTestId('test-run-button')).not.toBeDisabled();
    // Recovery is still possible without starting a second run.
    expect(screen.getByTestId('test-poll-retry')).toBeInTheDocument();
  });

  it('clears a pinned device that the new OS targets no longer allow', async () => {
    const onTestDeviceChange = vi.fn();
    const { rerender } = render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['windows']}
        isDirty={false}
        onSaveChanges={async () => true}
        onTestDeviceChange={onTestDeviceChange}
      />
    );

    await pick('test-box');
    expect(screen.getByTestId('test-run-button')).not.toBeDisabled();
    expect(localStorage.getItem(`breeze:script-test-device:${SCRIPT_ID}`)).toBe(DEVICE_ID);

    rerender(
      <ScriptTestRunner
        scriptId={SCRIPT_ID}
        osTypes={['macos']}
        isDirty={false}
        onSaveChanges={async () => true}
        onTestDeviceChange={onTestDeviceChange}
      />
    );

    // Wait on the pin actually being dropped, not on the <select>'s value: a
    // select whose value has no matching <option> already reports '' in the DOM,
    // which is the very bug this test exists for and would pass vacuously.
    await waitFor(() =>
      expect(localStorage.getItem(`breeze:script-test-device:${SCRIPT_ID}`)).toBeNull()
    );
    expect(chosenId()).toBe('');
    // Run must be blocked, not silently targeting the now-hidden device.
    expect(screen.getByTestId('test-run-button')).toBeDisabled();
    expect(onTestDeviceChange).toHaveBeenLastCalledWith(null);
  });

  it('says the device list failed to load instead of showing an empty picker', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/devices')) return jsonResponse({ error: 'boom' }, 500);
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );

    // "No compatible devices" would read as a settled, correct answer — the
    // operator would go looking for a device that is in fact right there.
    await waitFor(() => expect(screen.getByText(/couldn't load devices/i)).toBeInTheDocument());
    expect(screen.queryByText(/no compatible devices/i)).toBeNull();
  });

  it('keeps the device of last time when the list cannot be read', async () => {
    localStorage.setItem(`breeze:script-test-device:${SCRIPT_ID}`, DEVICE_ID);
    fetchWithAuthMock.mockImplementation(async () => jsonResponse({ error: 'boom' }, 500));
    const onTestDeviceChange = vi.fn();
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} onTestDeviceChange={onTestDeviceChange}
      />
    );
    await screen.findByText(/couldn't load devices/i);
    expect(screen.getByTestId('test-run-button')).toBeDisabled();
    expect(localStorage.getItem(`breeze:script-test-device:${SCRIPT_ID}`)).toBe(DEVICE_ID);
    expect(onTestDeviceChange).not.toHaveBeenCalled();
  });

  it('keeps a chosen device when a later read fails', async () => {
    const props = { scriptId: SCRIPT_ID, isDirty: false, onSaveChanges: async () => true };
    const view = render(<ScriptTestRunner {...props} osTypes={['windows']} />);
    await pick('test-box');
    fetchWithAuthMock.mockImplementation(async () => jsonResponse({ error: 'boom' }, 500));
    const before = fetchWithAuthMock.mock.calls.length;
    view.rerender(<ScriptTestRunner {...props} osTypes={['windows', 'linux']} />);
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.length).toBeGreaterThan(before));
    openList();
    await screen.findByRole('alert');
    expect(chosenId()).toBe(DEVICE_ID);
    expect(deviceButton()).toHaveTextContent('test-box');
    expect(localStorage.getItem(`breeze:script-test-device:${SCRIPT_ID}`)).toBe(DEVICE_ID);
  });

  it('lets a device go that is no longer there', async () => {
    const props = { scriptId: SCRIPT_ID, isDirty: false, onSaveChanges: async () => true };
    const view = render(<ScriptTestRunner {...props} osTypes={['windows']} />);
    await pick('test-box');
    fetchWithAuthMock.mockImplementation(async (url: string) => devicesAnswer(url, []));
    view.rerender(<ScriptTestRunner {...props} osTypes={['windows', 'linux']} />);
    await waitFor(() => expect(chosenId()).toBe(''));
    expect(screen.getByTestId('test-run-button')).toBeDisabled();
  });
});

// #4885/#4886 — once a test run completes, offer an explicit "Run again" next
// to the result and a link straight to where the full record lives.
describe('ScriptTestRunner post-run actions (#4885 / #4886)', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  async function runToCompletion(execute: () => void) {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [
        onlineDevice,
        { ...onlineDevice, id: 'second-device', hostname: 'second-box' },
      ]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        execute();
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }],
        }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        return jsonResponse({
          id: EXECUTION_ID,
          status: 'completed',
          exitCode: 0,
          stdout: 'hello from test-box',
          stderr: '',
        });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );

    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));
    await waitFor(() => expect(screen.getByText('hello from test-box')).toBeInTheDocument(), { timeout: 5000 });
  }

  it('offers a "Run again" action next to a completed run\'s output, which starts a new execution', async () => {
    let executeCalls = 0;
    await runToCompletion(() => { executeCalls += 1; });
    expect(executeCalls).toBe(1);

    fireEvent.click(screen.getByTestId('test-run-again'));

    await waitFor(() => expect(executeCalls).toBe(2));
  }, 10000);

  it('links straight to the device\'s Scripts tab for the execution once it has run', async () => {
    await runToCompletion(() => {});

    const link = screen.getByTestId('test-view-on-device') as HTMLAnchorElement;
    expect(link).toHaveAttribute('href', `/devices/${DEVICE_ID}#scripts/${EXECUTION_ID}`);
  }, 10000);

  it('does not render the device link before any run has started', () => {
    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );

    expect(screen.queryByTestId('test-view-on-device')).toBeNull();
  });

  it('keeps the completed execution link on its original device after changing the next target', async () => {
    await runToCompletion(() => {});

    await pick('second-box');

    expect(chosenId()).toBe('second-device');
    expect(screen.getByTestId('test-view-on-device')).toHaveAttribute(
      'href', `/devices/${DEVICE_ID}#scripts/${EXECUTION_ID}`
    );
  }, 10000);
});

/**
 * #4888 — Test Run's run-context control.
 *
 * Before this the editor's Test Run posted `{deviceIds, parameters,
 * triggerType}` and inherited whatever the form's advanced-settings default
 * was, with nothing on screen naming it. During the GCPW rollout debugging
 * (#4882) the same script ran alternately as SYSTEM and as the user with no
 * visible control over which, which is a large part of why the failures looked
 * random.
 */
describe('ScriptTestRunner — run context (#4888)', () => {
  // Local copy of the outer suite's timer flush — the poll loop's 2s interval
  // is otherwise untestable in wall-clock time.
  const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  const ON_DEMAND_DEVICE = {
    id: DEVICE_ID, hostname: 'test-box', osType: 'windows', status: 'online',
    helperLifecycleMode: 'on-demand',
  };

  function postBodies(): Array<Record<string, unknown>> {
    return fetchWithAuthMock.mock.calls
      .filter(([url, init]) => url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST')
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);
  }

  function mockRun(device: Record<string, unknown> = onlineDevice, execution: Record<string, unknown> = {}) {
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices/') && url.endsWith('/sessions/live')) {
        return jsonResponse({ data: { sessions: [
          { sessionId: 3, username: 'fabrikam\\tech', state: 'active', sessionType: 'console', helperConnected: true, idleMinutes: 0 },
        ] } });
      }
      if (url.startsWith('/devices')) return devicesAnswer(url, [device]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }],
        }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        return jsonResponse({ id: EXECUTION_ID, status: 'completed', exitCode: 0, stdout: '', stderr: '', ...execution });
      }
      return jsonResponse({}, 404);
    });
  }

  async function selectDeviceAndRun() {
    await pick('test-box');
    fireEvent.click(screen.getByTestId('test-run-button'));
  }

  /**
   * The regression this guards is a SILENT DOWNGRADE, not a missing feature. A
   * control offering only system/user that always posts a value would turn an
   * `elevated` script's next test run into a plain system run — quieter and
   * worse than the gap it replaced. Defaulting to "Script default" and posting
   * NO `runAs` is what keeps the server's own resolution in charge.
   */
  it('posts no runAs at all while "Script default" is selected', async () => {
    mockRun();
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="elevated"
      />
    );
    await selectDeviceAndRun();

    await waitFor(() => expect(postBodies()).toHaveLength(1));
    expect(postBodies()[0]).not.toHaveProperty('runAs');
  });

  it('names the script default in the control so the inherited context is visible before running', async () => {
    mockRun();
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="user"
      />
    );
    expect(screen.getByTestId('test-run-context')).toHaveTextContent(/script default \(logged-in user\)/i);
  });

  it('posts the chosen runAs when the author overrides the default', async () => {
    mockRun();
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="system"
      />
    );
    fireEvent.change(screen.getByTestId('test-run-context'), { target: { value: 'user' } });
    await selectDeviceAndRun();

    await waitFor(() => expect(postBodies()).toHaveLength(1));
    expect(postBodies()[0]!.runAs).toBe('user');
  });

  it('offers a session target only for a user run on an on-demand helper, and posts it', async () => {
    mockRun(ON_DEMAND_DEVICE);
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="system"
      />
    );
    await pick('test-box');
    // Hidden until the context is actually `user` — the API rejects a session
    // id on any other run, so offering one would be a control that 400s.
    expect(screen.queryByTestId('test-run-session-target')).toBeNull();

    fireEvent.change(screen.getByTestId('test-run-context'), { target: { value: 'user' } });
    await waitFor(() => expect(screen.getByTestId('test-run-session-target')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('test-run-session-target'), { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('test-run-button'));

    await waitFor(() => expect(postBodies()).toHaveLength(1));
    expect(postBodies()[0]).toMatchObject({ runAs: 'user', targetSessionId: 3 });
  });

  it('offers a session target for a script saved to run as the user, and names that identity with it', async () => {
    mockRun(ON_DEMAND_DEVICE);
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="user"
      />
    );
    await pick('test-box');
    await waitFor(() => expect(screen.getByText(/fabrikam/)).toBeInTheDocument());
    expect(screen.getByTestId('test-run-context')).toHaveValue('');
    fireEvent.change(screen.getByTestId('test-run-session-target'), { target: { value: '3' } });
    fireEvent.click(screen.getByTestId('test-run-button'));

    await waitFor(() => expect(postBodies()).toHaveLength(1));
    expect(postBodies()[0]).toMatchObject({ runAs: 'user', targetSessionId: 3 });
  });

  it.each(['user', ''])('a session chosen for one device is not sent to another one (run as "%s")', async (choice) => {
    const OTHER_ID = '99999999-9999-4999-8999-999999999999';
    mockRun(ON_DEMAND_DEVICE);
    const answer = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) =>
      (url.startsWith('/devices') && !url.endsWith('/sessions/live')
        ? devicesAnswer(url, [ON_DEMAND_DEVICE, { ...ON_DEMAND_DEVICE, id: OTHER_ID, hostname: 'other-box' }])
        : answer(url, init)));
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="user"
      />
    );
    await pick('test-box');
    if (choice) fireEvent.change(screen.getByTestId('test-run-context'), { target: { value: choice } });
    await waitFor(() => expect(screen.getByText(/fabrikam/)).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('test-run-session-target'), { target: { value: '3' } });

    await pick('other-box');
    await waitFor(() => expect(screen.getByText(/fabrikam/)).toBeInTheDocument());
    expect(screen.getByTestId('test-run-session-target')).toHaveValue('');
    fireEvent.click(screen.getByTestId('test-run-button'));
    await waitFor(() => expect(postBodies()).toHaveLength(1));
    expect(postBodies()[0]).toMatchObject({ deviceIds: [OTHER_ID] });
    expect(postBodies()[0]).not.toHaveProperty('targetSessionId');
  });

  // #13072: the console at the Windows sign-in screen is listed for the desktop
  // picker (no user, signInScreen:true); a user-context test run cannot target it.
  it('says that the sessions of the device could not be read, and reads them again', async () => {
    mockRun(ON_DEMAND_DEVICE);
    const answer = fetchWithAuthMock.getMockImplementation()!;
    let down = true;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) =>
      (down && url.endsWith('/sessions/live') ? new Response('{}', { status: 500 }) : answer(url, init)));
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="user"
      />
    );
    await pick('test-box');
    const notice = await screen.findByTestId('test-run-sessions-unread');
    expect(notice).toHaveTextContent('The sessions of this device could not be loaded, so none of them can be chosen.');
    down = false;
    await act(async () => { fireEvent.click(notice.querySelector('button')!); });
    expect(await screen.findByText(/fabrikam/)).toBeInTheDocument();
    expect(screen.queryByTestId('test-run-sessions-unread')).toBeNull();
  });

  it('does not offer the sign-in screen console as a session target', async () => {
    mockRun(ON_DEMAND_DEVICE);
    const routed = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices/') && url.endsWith('/sessions/live')) {
        return jsonResponse({ data: { sessions: [
          { sessionId: 1, username: '', state: 'connected', type: 'console', helperConnected: false, idleMinutes: null, signInScreen: true },
          { sessionId: 3, username: 'fabrikam\\tech', state: 'active', type: 'rdp', helperConnected: true, idleMinutes: 0, signInScreen: false },
        ] } });
      }
      return routed(url, init);
    });
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="system"
      />
    );
    await pick('test-box');
    fireEvent.change(screen.getByTestId('test-run-context'), { target: { value: 'user' } });
    await waitFor(() => expect(screen.getByText(/fabrikam/)).toBeInTheDocument());
    const values = Array.from((screen.getByTestId('test-run-session-target') as HTMLSelectElement).options).map((o) => o.value);
    expect(values).toEqual(['', '3']);
  });

  it('does not ask the device for its live sessions without devices:execute or remote:access', async () => {
    const liveCalls = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).endsWith('/sessions/live'));
    const renderUserRun = async () => {
      const view = render(
        <ScriptTestRunner
          scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
          onSaveChanges={async () => true} scriptRunAs="system"
        />
      );
      await pick('test-box');
      fireEvent.change(screen.getByTestId('test-run-context'), { target: { value: 'user' } });
      await waitFor(() => expect(screen.getByTestId('test-run-session-target')).toBeInTheDocument());
      return view;
    };

    mockRun(ON_DEMAND_DEVICE);
    perms.granted = new Set(['scripts:execute', 'devices:read']);
    const first = await renderUserRun();
    expect(liveCalls()).toHaveLength(0);
    first.unmount();

    perms.granted = new Set(['scripts:execute', 'devices:read', 'remote:access']);
    await renderUserRun();
    await waitFor(() => expect(liveCalls()).toHaveLength(1));
    perms.granted = new Set(['scripts:execute', 'devices:read', 'devices:execute']);
  });

  it('never offers a session target for an always-on helper', async () => {
    mockRun({ ...onlineDevice, helperLifecycleMode: 'always-on' });
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="system"
      />
    );
    await pick('test-box');
    fireEvent.change(screen.getByTestId('test-run-context'), { target: { value: 'user' } });

    // The device says which helper it has: nothing is decided before its answer.
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith(`/devices/${DEVICE_ID}`));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId('test-run-session-target')).toBeNull();
  });

  it('a device that cannot be read is no message for a person who may not list sessions', async () => {
    perms.granted = new Set(['scripts:execute', 'devices:read']);
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      (url.startsWith('/devices/options') ? devicesAnswer(url, [onlineDevice]) : jsonResponse({}, 500)));
    render(<ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} scriptRunAs="user" />);
    await pick('test-box');
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledWith(`/devices/${DEVICE_ID}`));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByTestId('test-run-sessions-unread')).toBeNull();
    perms.granted = new Set(['scripts:execute', 'devices:read', 'devices:execute']);
  });

  /**
   * The header reports the SERVER's resolution off the execution row, not an
   * echo of what the component sent — that is the difference between "we think
   * it ran as X" and "it ran as X".
   */
  it('shows the effective run context the execution row reports, not the local selection', async () => {
    vi.useFakeTimers();
    mockRun(onlineDevice, { runAs: 'elevated' });
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true} scriptRunAs="elevated"
      />
    );
    await flush();
    openList();
    fireEvent.click(screen.getByRole('radio', { name: /test-box/ }));
    fireEvent.click(screen.getByTestId('test-run-button'));
    await flush(2500);

    expect(screen.getByTestId('test-run-effective-context')).toHaveTextContent(/elevated/i);
  });

  it('reports an unrecorded run context honestly rather than assuming System', async () => {
    vi.useFakeTimers();
    mockRun(onlineDevice, { runAs: null });
    render(
      <ScriptTestRunner
        scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false}
        onSaveChanges={async () => true}
      />
    );
    await flush();
    openList();
    fireEvent.click(screen.getByRole('radio', { name: /test-box/ }));
    fireEvent.click(screen.getByTestId('test-run-button'));
    await flush(2500);

    const chip = screen.getByTestId('test-run-effective-context');
    expect(chip).toHaveTextContent(/not recorded/i);
    expect(chip).not.toHaveTextContent(/^Run context\s*System$/i);
  });
});

describe('ScriptTestRunner offline notice (sweep E5)', () => {
  it('clears "will wait until it reconnects" once the run completes', async () => {
    const offlineDevice = { ...onlineDevice, status: 'offline' };
    let polls = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/devices')) return devicesAnswer(url, [offlineDevice]);
      if (url === `/scripts/${SCRIPT_ID}/execute` && init?.method === 'POST') {
        return jsonResponse({
          requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          status: 'queued',
          targets: [{ requestedDeviceId: DEVICE_ID, admission: 'admitted', executionId: EXECUTION_ID }],
        }, 201);
      }
      if (url === `/scripts/executions/${EXECUTION_ID}`) {
        polls += 1;
        return jsonResponse({ id: EXECUTION_ID, status: 'completed', exitCode: 0, stdout: 'done', stderr: '' });
      }
      return jsonResponse({}, 404);
    });

    render(
      <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
    );

    await pick('test-box');
    // Pre-run: the device really is offline, so the notice is accurate here.
    expect(screen.getByText(/is offline/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('test-run-button'));

    await waitFor(() => expect(screen.getByText('done')).toBeInTheDocument(), { timeout: 5000 });
    expect(polls).toBeGreaterThan(0);

    // The device can (and here does) go straight back to offline once the
    // run finishes — that must not resurrect a "waiting to reconnect"
    // notice next to a result that already arrived.
    expect(screen.queryByText(/is offline/i)).toBeNull();
  }, 10000);
});

describe('ScriptTestRunner: choosing among many devices', () => {
  const NORTH = 'Association of Independent Municipal Waterworks, Northern Region';
  const SOUTH = 'Association of Independent Municipal Waterworks, Southern Region';
  const desk = (id: string, orgId: string) => ({ id, orgId, hostname: 'FRONTDESK-01', osType: 'windows', status: 'online', siteId: 's', siteName: 'Archive' });
  const start = useOrgStore.getState();
  beforeEach(() => {
    localStorage.clear();
    useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: 'n', name: NORTH }, { id: 's', name: SOUTH }] } as never);
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      (url.startsWith('/devices') ? devicesAnswer(url, [desk('d-n', 'n'), desk('d-s', 's'), onlineDevice]) : jsonResponse({}, 404)));
  });
  afterEach(() => { vi.clearAllMocks(); useOrgStore.setState(start, true); });
  const show = (onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault())) => {
    render(
      <form onSubmit={onSubmit}>
        <ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['windows']} isDirty={false} onSaveChanges={async () => true} />
        <button type="submit">Save</button>
      </form>
    );
    return onSubmit;
  };
  const search = (text: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } });

  it('tells devices of the same name apart, and names the customer of the chosen one', async () => {
    show();
    openList();
    fireEvent.click(await screen.findByRole('radio', { name: new RegExp(`${SOUTH} · Archive`) }));
    expect(screen.queryByTestId('test-device-panel')).toBeNull();
    expect(chosenId()).toBe('d-s');
    expect(deviceButton()).toHaveTextContent(`FRONTDESK-01 (${SOUTH})`);
  });

  it('searches on the server, and the chosen device stays named and chosen meanwhile', async () => {
    show();
    await pick(NORTH);
    openList();
    search('test');
    await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => /search=test/.test(url) && /includeIds=d-n/.test(url))).toBe(true));
    await waitFor(() => expect(screen.queryByRole('radio', { name: new RegExp(SOUTH) })).toBeNull());
    expect(deviceButton()).toHaveTextContent(`FRONTDESK-01 (${NORTH})`);
    expect(screen.getByRole('radio', { name: new RegExp(NORTH) })).toBeChecked();
    expect(screen.getByTestId('test-run-button')).toBeEnabled();
  });

  it('offers to read more devices', async () => {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      const second = url.includes('cursor=');
      const body = await devicesAnswer('/devices/options', [second ? desk('d-s', 's') : desk('d-n', 'n')]).json();
      return jsonResponse({ ...body, page: { ...body.page, total: 2, hasMore: !second, nextCursor: second ? null : 'next' } });
    });
    show();
    openList();
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await pick(SOUTH);
    expect(chosenId()).toBe('d-s');
  });

  it('is used with the keyboard, and Enter in it saves no script', async () => {
    const onSubmit = show();
    openList();
    const row = await screen.findByRole('radio', { name: new RegExp(NORTH) });
    expect(fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })).toBe(false);
    // An arrow key chooses at once: the list stays for the next one.
    fireEvent.keyDown(row, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('radio', { name: new RegExp(SOUTH) }));
    expect(screen.getByTestId('test-device-panel')).toBeInTheDocument();
    expect(fireEvent.keyDown(screen.getByRole('radio', { name: new RegExp(SOUTH) }), { key: 'Enter' })).toBe(false);
    expect(screen.queryByTestId('test-device-panel')).toBeNull();
    expect(deviceButton()).toHaveFocus();
    openList();
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' });
    expect(screen.queryByTestId('test-device-panel')).toBeNull();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('Enter on a row that is not marked chooses it', async () => {
    const onSubmit = show();
    openList();
    const row = await screen.findByRole('radio', { name: new RegExp(SOUTH) });
    expect(row).not.toBeChecked();
    expect(fireEvent.keyDown(row, { key: 'Enter' })).toBe(false);
    expect(chosenId()).toBe('d-s');
    expect(screen.queryByTestId('test-device-panel')).toBeNull();
    expect(deviceButton()).toHaveFocus();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('can be left without a device again', async () => {
    show();
    await pick(NORTH);
    fireEvent.click(screen.getByRole('button', { name: 'Clear the test device selection' }));
    expect(chosenId()).toBe('');
    expect(deviceButton()).toHaveFocus();
    expect(screen.getByTestId('test-run-button')).toBeDisabled();
    expect(localStorage.getItem(`breeze:script-test-device:${SCRIPT_ID}`)).toBeNull();
  });

  it('a script of two systems reads one list of both', async () => {
    const box = (id: string, osType: string, status = 'online') => ({ id, hostname: id, osType, status });
    fetchWithAuthMock.mockImplementation(async (url: string) => devicesAnswer(url, [
      box('a-win', 'windows'), box('b-linux', 'linux', 'offline'), box('c-mac', 'macos'), box('d-linux', 'linux'),
    ]));
    render(<ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['linux', 'macos']} isDirty={false} onSaveChanges={async () => true} />);
    openList();
    // Online first: a test run on an offline device only waits.
    await waitFor(() => expect(screen.getAllByRole('radio').map((row) => row.closest('label')!.textContent!.slice(0, 5)))
      .toEqual(['c-mac', 'd-lin', 'b-lin']));
    const asked = fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/devices/options'));
    expect(asked).toHaveLength(1);
    expect(new URL(asked[0]!, 'http://x').searchParams.get('osType')).toBe('linux,macos');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'a-win' } });
    expect(await screen.findByText('No devices found.')).toBeInTheDocument();
  });

  it('keeps the rows that are there in their place when more are read', async () => {
    const page = (prefix: string, more: boolean, status: string) => jsonResponse({
      data: Array.from({ length: 50 }, (_, index) => ({ ...desk(`${prefix}${index}`, 'n'), hostname: `${prefix}${String(index).padStart(2, '0')}`, status, displayName: null })),
      page: { nextCursor: more ? 'next' : null, returned: 50, total: 100, hasMore: more, observedAt: '' },
    });
    fetchWithAuthMock.mockImplementation(async (url: string) => (url.includes('cursor=') ? page('b', false, 'online') : page('a', true, 'offline')));
    show();
    openList();
    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getAllByRole('radio')).toHaveLength(100));
    expect(screen.getAllByRole('radio')[0]!.closest('label')).toHaveTextContent('a00');
  });

  describe('a script of two systems', () => {
    const box = (id: string, osType: string) => ({ id, hostname: id, displayName: null, osType, status: 'online', siteId: null, siteName: null });
    /** 60 devices of each system in pages of 50; `asked` can answer the read of a chosen id in its place. */
    const load = async (count: number) => {
      fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
      await waitFor(() => expect(rows()).toHaveLength(count));
    };
    const serveTwo = (asked: () => Promise<Response> | null = () => null, oneSystemOnly = false) => fetchWithAuthMock.mockImplementation(async (url: string) => {
      const { pathname, searchParams } = new URL(url, 'http://x');
      if (pathname !== '/devices/options') return jsonResponse({}, 404);
      const fleet = ['linux', 'macos', 'windows'].flatMap((os) => Array.from({ length: 60 }, (_, i) => box(`${os}-${String(i).padStart(2, '0')}`, os)));
      const held = searchParams.get('includeIds')?.split(',') ?? [];
      const answer = held.length > 0 ? asked() : null;
      if (answer) return answer;
      if (oneSystemOnly && searchParams.get('osType')?.includes(',')) return jsonResponse({ error: 'osType: Invalid option: expected one of "windows"|"macos"|"linux"' }, 400);
      const all = fleet.filter((row) => (!searchParams.has('osType') || searchParams.get('osType')!.split(',').includes(row.osType))
        && row.hostname.includes(searchParams.get('search') ?? ''));
      const from = Number(searchParams.get('cursor') ?? 0);
      const to = from + Number(searchParams.get('limit'));
      const data = [...new Set([...all.slice(from, to), ...fleet.filter((row) => held.includes(row.id))])];
      return jsonResponse({ data, page: { nextCursor: to < all.length ? String(to) : null, returned: data.length, total: all.length, hasMore: to < all.length, observedAt: '' } });
    });
    const two = () => render(<ScriptTestRunner scriptId={SCRIPT_ID} osTypes={['linux', 'macos']} isDirty={false} onSaveChanges={async () => true} />);
    const rows = () => screen.getAllByRole('radio').map((row) => row.closest('label')!.textContent);
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    const arrowTo = (name: string) => {
      fireEvent.keyDown(screen.getByRole('radio', { name: /linux-00/ }), { key: 'ArrowDown' });
      fireEvent.click(screen.getByRole('radio', { name: new RegExp(name) }));
    };

    it('an arrow key leaves every row usable and in its place, whether the chosen device is being read, is there or cannot be read', async () => {
      for (const asked of [() => new Promise<Response>(() => {}), () => null, () => Promise.resolve(jsonResponse({}, 500))]) {
        localStorage.clear();
        serveTwo(asked);
        const { unmount } = two();
        openList();
        await load(100);
        await load(120);
        const before = rows();
        for (const name of ['linux-01', 'macos-55']) {
          arrowTo(name);
          for (const row of screen.getAllByRole('radio')) expect(row).toBeEnabled();
          await settle();
          for (const row of screen.getAllByRole('radio')) expect(row).toBeEnabled();
          expect(rows()).toEqual(before);
          expect(chosenId()).toBe(name);
          expect(screen.getByRole('radio', { name: new RegExp(name) })).toBeChecked();
        }
        expect(screen.queryByText(/Updating device choices/)).toBeNull();
        unmount();
      }
    });

    it('chooses the remembered device again, and keeps its row when an arrow key goes on from it', async () => {
      localStorage.setItem(`breeze:script-test-device:${SCRIPT_ID}`, 'macos-58');
      serveTwo();
      two();
      await waitFor(() => expect(chosenId()).toBe('macos-58'));
      openList();
      await waitFor(() => expect(rows()).toHaveLength(51));
      const before = rows();
      arrowTo('linux-01');
      await settle();
      expect(rows()).toEqual(before);
      await load(101);
      expect(rows().slice(0, 51)).toEqual(before);
      await load(120);
      expect(rows().slice(0, 51)).toEqual(before);
    });

    it('reads every system when the API knows only one, and offers none that the script is not for', async () => {
      serveTwo(undefined, true);
      two();
      openList();
      await waitFor(() => expect(rows()).toHaveLength(50));
      expect(screen.queryByRole('alert')).toBeNull();
      await load(100);
      await load(120);
      expect(rows().some((row) => row!.includes('windows'))).toBe(false);
      const asked = fetchWithAuthMock.mock.calls.map(([url]) => new URL(String(url), 'http://x').searchParams.get('osType'));
      expect(asked.filter((systems) => systems?.includes(','))).toHaveLength(1);
    });

    it('a search keeps the chosen device and drops the rows of the one before', async () => {
      serveTwo();
      two();
      await pick('linux-07');
      openList();
      search('linux-5');
      await waitFor(() => expect(rows()).toHaveLength(11));
      expect(chosenId()).toBe('linux-07');
      expect(screen.getByRole('radio', { name: /linux-07/ })).toBeChecked();
      search('nothing');
      await waitFor(() => expect(rows()).toHaveLength(1));
      expect(chosenId()).toBe('linux-07');
    });

    it('a search without a match keeps a chosen device that is still being read', async () => {
      serveTwo(() => new Promise<Response>(() => {}));
      two();
      await pick('linux-07');
      openList();
      search('nothing');
      await waitFor(() => expect(fetchWithAuthMock.mock.calls.some(([url]) => /search=nothing/.test(url))).toBe(true));
      await settle();
      expect(chosenId()).toBe('linux-07');
    });

    it('lets a chosen device go that is not there any more', async () => {
      const gone = () => Promise.resolve(jsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '' } }));
      serveTwo(gone);
      two();
      await pick('linux-07');
      await settle();
      openList();
      search('linux-5');
      await waitFor(() => expect(chosenId()).toBe(''));
    });
  });

  it('puts the focus in the search when it opens, and Escape closes it from the button too', async () => {
    show();
    openList();
    expect(screen.getByRole('searchbox')).toHaveFocus();
    await screen.findByRole('radio', { name: new RegExp(NORTH) });
    fireEvent.keyDown(deviceButton(), { key: 'Escape' });
    expect(screen.queryByTestId('test-device-panel')).toBeNull();
  });

  it('forgets the search with a run', async () => {
    show();
    await pick('test-box');
    openList();
    search('FRONT');
    fireEvent.click(screen.getByTestId('test-run-button'));
    await waitFor(() => expect(deviceButton()).toBeEnabled());
    openList();
    expect(screen.getByRole('searchbox')).toHaveValue('');
  });
});
