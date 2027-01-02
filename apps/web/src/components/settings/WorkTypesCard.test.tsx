import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WorkTypesCard, { type WorkTypesCardHandle } from './WorkTypesCard';
import { createRef } from 'react';
import { PageWithGuard, asksBeforeLeaving } from './unsavedFormsFixture';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { resetWorkTypeCache } from '../shared/WorkTypeSelect';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
import { navigateTo } from '@/lib/navigation';
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login' }));
vi.mock('../shared/WorkTypeSelect', () => ({ resetWorkTypeCache: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
let mutationResponse: Response;
beforeEach(() => {
  vi.clearAllMocks();
  mutationResponse = response({ workType: { id: 'wt-1', name: 'Remote', isActive: true } });
  fetchMock.mockImplementation(async (_url, init) => init?.method
    ? mutationResponse
    : response({ workTypes: [{ id: 'wt-1', name: 'Remote', isActive: true }] }));
});

describe('WorkTypesCard', () => {
  it('MOUNT: lists work types and creates a new one through runAction', async () => {
    render(<WorkTypesCard />);
    await screen.findByTestId('work-type-row-wt-1');
    fireEvent.change(screen.getByTestId('work-type-new-name'), { target: { value: 'After-hours' } });
    fireEvent.click(screen.getByTestId('work-type-create'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/billing-profiles/work-types', expect.objectContaining({ method: 'POST', body: JSON.stringify({ name: 'After-hours' }) })));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(resetWorkTypeCache).toHaveBeenCalledOnce();
  });

  it('asks before another rename drops the name being typed', async () => {
    fetchMock.mockImplementation(async () => response({ workTypes: [
      { id: 'wt-1', name: 'Remote', isActive: true }, { id: 'wt-2', name: 'On-site', isActive: true },
    ] }));
    const ref = createRef<WorkTypesCardHandle>();
    render(<WorkTypesCard ref={ref} />);
    fireEvent.click(await screen.findByTestId('work-type-rename-wt-1'));
    fireEvent.change(screen.getByTestId('work-type-edit-name'), { target: { value: 'Remote work' } });
    act(() => ref.current!.rename('wt-1'));
    expect(screen.getByTestId('work-type-edit-name')).toHaveValue('Remote work');
    fireEvent.click(screen.getByTestId('work-type-rename-wt-2'));
    expect(screen.getByTestId('work-type-edit-name')).toHaveValue('Remote work');
    fireEvent.click(screen.getByTestId('settings-discard-confirm'));
    expect(screen.getByTestId('work-type-edit-name')).toHaveValue('On-site');
  });

  it('labels the destructive action Archive and invalidates picker data after archiving', async () => {
    render(<WorkTypesCard />);
    const archive = await screen.findByTestId('work-type-archive-wt-1');
    expect(archive).toHaveTextContent(/archive/i);
    fireEvent.click(archive);
    expect(screen.getByTestId('work-type-archive-dialog')).toHaveTextContent(/“Remote” can no longer be chosen.*categories that have it as their default lose/);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
    fireEvent.click(screen.getByTestId('work-type-archive-confirm'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/billing-profiles/work-types/wt-1', expect.objectContaining({ method: 'DELETE' })));
    await waitFor(() => expect(resetWorkTypeCache).toHaveBeenCalledOnce());
  });

  // Archiving also NULLs the work type off every category that used it as a
  // default (server side, same transaction). Saying nothing would let a tech
  // discover their category configuration had changed only much later.
  it('names how many categories lost the work type as their default', async () => {
    mutationResponse = response({ workType: { id: 'wt-1', name: 'Remote', isActive: false }, clearedCategoryCount: 2 });
    render(<WorkTypesCard />);
    fireEvent.click(await screen.findByTestId('work-type-archive-wt-1'));
    fireEvent.click(screen.getByTestId('work-type-archive-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: expect.stringMatching(/2 categor/i) }),
    ));
  });

  it('CONTROL: says nothing about categories when none were cleared', async () => {
    mutationResponse = response({ workType: { id: 'wt-1', name: 'Remote', isActive: false }, clearedCategoryCount: 0 });
    render(<WorkTypesCard />);
    fireEvent.click(await screen.findByTestId('work-type-archive-wt-1'));
    fireEvent.click(screen.getByTestId('work-type-archive-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: expect.not.stringMatching(/categor/i) }),
    ));
  });

  it('keeps the rows when they cannot be read again after an archive, and says so with Retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const rows = [{ id: 'wt-1', name: 'Remote', isActive: true }, { id: 'wt-2', name: 'On-site', isActive: true }];
    let reads: 'ok' | 'fails' | 'waits' = 'ok';
    let answer: (r: Response) => void = () => {};
    fetchMock.mockImplementation(async (_url, init) => {
      if (init?.method) { reads = 'fails'; return response({ workType: { ...rows[0], isActive: false } }); }
      if (reads === 'fails') return response({ error: 'x' }, 503);
      if (reads === 'waits') return new Promise<Response>((resolve) => { answer = resolve; });
      return response({ workTypes: rows });
    });
    render(<WorkTypesCard />);
    fireEvent.click(await screen.findByTestId('work-type-archive-wt-1'));
    fireEvent.click(screen.getByTestId('work-type-archive-confirm'));
    expect(await screen.findByTestId('work-types-load-error')).toHaveTextContent('This could not be refreshed. What is shown may be out of date.');
    expect(screen.getByTestId('work-type-row-wt-1')).toHaveTextContent('Archived');
    expect(screen.getByTestId('work-type-row-wt-2')).toHaveTextContent('On-site');

    // Retry reads behind the rows, and the line goes with a good answer.
    reads = 'waits';
    fireEvent.click(screen.getByTestId('work-types-load-error-retry'));
    expect(screen.getByTestId('work-type-row-wt-2')).toBeInTheDocument();
    await act(async () => { answer(response({ workTypes: [{ ...rows[0], isActive: false }, rows[1]] })); });
    expect(screen.queryByTestId('work-types-load-error')).toBeNull();
    expect(screen.getByTestId('work-type-row-wt-2')).toBeInTheDocument();
  });

  it('a first read that fails says that there is no list, without rows or an empty note', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(async () => response({ error: 'x' }, 500));
    render(<WorkTypesCard />);
    expect(await screen.findByTestId('work-types-load-error')).toHaveTextContent('Could not load work types.');
    expect(screen.queryByText(/No work types yet/)).toBeNull();
  });

  it('restores an archived work type and says so', async () => {
    fetchMock.mockImplementation(async (_url, init) => init?.method
      ? mutationResponse
      : response({ workTypes: [{ id: 'wt-1', name: 'Remote', isActive: false }] }));
    render(<WorkTypesCard />);
    fireEvent.click(await screen.findByTestId('work-type-restore-wt-1'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '“Remote” is restored.' }));
    expect(fetchMock).toHaveBeenCalledWith('/billing-profiles/work-types/wt-1', { method: 'PATCH', body: '{"isActive":true}' });
  });

  it.each([
    ['a new name', 'work-type-new-name'],
    ['a changed name', 'work-type-edit-name'],
  ])('asks before %s that was typed is left behind, and keeps it when another work type is archived', async (_, field) => {
    fetchMock.mockImplementation(async (_url, init) => init?.method ? mutationResponse : response({ workTypes: [
      { id: 'wt-1', name: 'Remote', isActive: true }, { id: 'wt-2', name: 'Onsite', isActive: true }] }));
    render(<PageWithGuard><WorkTypesCard /></PageWithGuard>);
    fireEvent.click(await screen.findByTestId('work-type-rename-wt-1'));
    expect(asksBeforeLeaving()).toBe(false);
    fireEvent.change(screen.getByTestId(field), { target: { value: 'Night' } });
    expect(asksBeforeLeaving()).toBe(true);

    fireEvent.click(screen.getByTestId('work-type-archive-wt-2'));
    fireEvent.click(screen.getByTestId('work-type-archive-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'success', message: '“Onsite” is archived.' }));
    expect(await screen.findByTestId(field)).toHaveValue('Night');
    expect(asksBeforeLeaving()).toBe(true);
  });

  // A 401 on the INITIAL load is a session problem, not "work types are
  // unavailable" -- the repo pattern is to let the auth redirect handle it
  // rather than render a retry button over an expired session.
  it('treats a 401 on load as auth, not as a load failure', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(async (_url, init) => init?.method ? mutationResponse : response({}, 401));
    render(<WorkTypesCard />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalled());
    expect(screen.queryByTestId('work-types-load-error')).toBeNull();
    errorSpy.mockRestore();
  });

  it('logs the status when the list load fails for a non-auth reason', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(async (_url, init) => init?.method ? mutationResponse : response({}, 503));
    render(<WorkTypesCard />);
    await screen.findByTestId('work-types-load-error');
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('WorkTypesCard'),
      expect.objectContaining({ message: expect.stringContaining('503') }),
    );
    errorSpy.mockRestore();
  });

  it('renames with PATCH and refreshes picker data', async () => {
    render(<WorkTypesCard />);
    fireEvent.click(await screen.findByTestId('work-type-rename-wt-1'));
    fireEvent.change(screen.getByTestId('work-type-edit-name'), { target: { value: 'On-site' } });
    fireEvent.click(screen.getByTestId('work-type-save'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/billing-profiles/work-types/wt-1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'On-site' }) })));
    await waitFor(() => expect(resetWorkTypeCache).toHaveBeenCalledOnce());
  });

  it('surfaces a duplicate-name 409 without clearing the draft or cache', async () => {
    mutationResponse = response({ code: 'WORK_TYPE_NAME_TAKEN', error: 'exists' }, 409);
    render(<WorkTypesCard />);
    await screen.findByTestId('work-type-row-wt-1');
    fireEvent.change(screen.getByTestId('work-type-new-name'), { target: { value: 'Remote' } });
    fireEvent.click(screen.getByTestId('work-type-create'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'error', message: 'A work type with this name already exists.' }));
    expect(screen.getByTestId('work-type-new-name')).toHaveValue('Remote');
    expect(resetWorkTypeCache).not.toHaveBeenCalled();
  });

  it('toggling the after-hours checkbox PATCHes only isAfterHours through runAction', async () => {
    render(<WorkTypesCard />);
    const box = await screen.findByTestId('work-type-after-hours-wt-1');
    expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(box);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/billing-profiles/work-types/wt-1', expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ isAfterHours: true }) })));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    expect(resetWorkTypeCache).toHaveBeenCalledOnce();
  });

  it('reflects a stored after-hours flag and disables the checkbox when readOnly', async () => {
    fetchMock.mockImplementation(async () => response({ workTypes: [{ id: 'wt-1', name: 'Remote', isActive: true, isAfterHours: true }] }));
    render(<WorkTypesCard readOnly />);
    const box = await screen.findByTestId('work-type-after-hours-wt-1');
    expect((box as HTMLInputElement).checked).toBe(true);
    expect((box as HTMLInputElement).disabled).toBe(true);
  });

  it('readOnly hides mutation controls and the imperative handle cannot mutate (#7597)', async () => {
    const ref = createRef<WorkTypesCardHandle>();
    render(<WorkTypesCard ref={ref} readOnly />);
    await screen.findByTestId('work-type-row-wt-1');
    expect(screen.queryByTestId('work-type-new-name')).not.toBeInTheDocument();
    expect(screen.queryByTestId('work-type-create')).not.toBeInTheDocument();
    expect(screen.queryByTestId('work-type-rename-wt-1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('work-type-archive-wt-1')).not.toBeInTheDocument();
    ref.current!.archive('wt-1');
    ref.current!.rename('wt-1');
    ref.current!.add();
    await Promise.resolve();
    expect(screen.queryByTestId('work-type-edit-name')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
  });
});
