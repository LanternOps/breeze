import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReadRegion } from './ReadRegion';
import { orgScopeChanged } from '../../../lib/orgScopeStamp';
import { readBody, useRead } from './useRead';

const res = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;

function Part({ url, get, keep = false }: { url: string | null; get: (url: string) => Promise<Response>; keep?: boolean }) {
  const read = useRead<{ name: string }>(
    url,
    async (key) => readBody(await get(key)),
    keep ? { keepOnFailure: (data) => data.name !== '' } : undefined,
  );
  return (
    <>
    <button type="button" onClick={read.reload}>refresh</button>
    <ReadRegion read={read} label="Names" errorTitle="The names could not be loaded" layout="block" testId="names">
      {(data) => <p>{data.name}</p>}
    </ReadRegion>
    </>
  );
}

describe('useRead and ReadRegion', () => {
  it('never shows what was read for another key, and drops an answer that comes too late', async () => {
    const answers: Record<string, (r: Response) => void> = {};
    const get = (url: string) => new Promise<Response>((resolve) => { answers[url] = resolve; });
    const { rerender } = render(<Part url="/a" get={get} />);
    await act(async () => answers['/a'](res(200, { name: 'first' })));
    expect(screen.getByText('first')).toBeInTheDocument();

    rerender(<Part url="/b" get={get} />);
    expect(screen.queryByText('first')).not.toBeInTheDocument();
    rerender(<Part url="/c" get={get} />);
    await act(async () => answers['/c'](res(200, { name: 'third' })));
    await act(async () => answers['/b'](res(200, { name: 'second' })));
    expect(screen.getByText('third')).toBeInTheDocument();
  });

  it('a failure does not come back when its key is read again after another one', async () => {
    let fails = true;
    const get = (url: string) => (url === '/a' && fails ? Promise.resolve(res(500, {})) : new Promise<Response>(() => {}));
    const { rerender } = render(<Part url="/a" get={get} />);
    expect(await screen.findByTestId('names-error')).toBeInTheDocument();
    fails = false;
    for (const between of ['/b', null]) {
      rerender(<Part url={between} get={get} />);
      rerender(<Part url="/a" get={get} />);
      expect(screen.queryByTestId('names-error')).toBeNull();
      expect(await screen.findByTestId('names-loading')).toBeInTheDocument();
    }
  });

  it('drops a failure that comes too late, of another key and of an older read of the same one', async () => {
    const fail: Array<(r: Response) => void> = [];
    const get = vi.fn((url: string) => (url === '/slow'
      ? new Promise<Response>((resolve) => { fail.push(resolve); })
      : Promise.resolve(res(200, { name: 'there' }))));
    const { rerender } = render(<Part url="/slow" get={get} keep />);
    rerender(<Part url="/a" get={get} keep />);
    expect(await screen.findByText('there')).toBeInTheDocument();
    await act(async () => fail[0]!(res(403, {})));
    expect(screen.getByText('there')).toBeInTheDocument();

    rerender(<Part url="/slow" get={get} keep />);
    fireEvent.click(screen.getByText('refresh'));
    await act(async () => fail[2]!(res(200, { name: 'newer' })));
    await act(async () => fail[1]!(res(500, {})));
    expect(screen.getByText('newer')).toBeInTheDocument();
    expect(screen.queryByTestId('names-stale')).toBeNull();
  });

  it('draws a failure as an error whose Retry reads again', async () => {
    const get = vi.fn().mockResolvedValueOnce(res(500, {})).mockResolvedValueOnce(res(200, { name: 'there' }));
    render(<Part url="/a" get={get} />);
    expect(await screen.findByTestId('names-error')).toHaveTextContent('The names could not be loaded');
    fireEvent.click(screen.getByTestId('names-error-retry'));
    expect(await screen.findByText('there')).toBeInTheDocument();
  });

  it('draws a 403 as no access, without Retry', async () => {
    render(<Part url="/a" get={async () => res(403, {})} />);
    expect(await screen.findByTestId('names-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('names-error-retry')).not.toBeInTheDocument();
  });

  it('draws neither an error nor content when the session ended', async () => {
    const get = vi.fn(async () => res(401, {}));
    render(<Part url="/a" get={get} />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('names-error')).not.toBeInTheDocument();
  });

  describe('when reading the same key again fails', () => {
    const start = async (then: Response, props: { keep?: boolean; name?: string } = {}) => {
      const get = vi.fn().mockResolvedValueOnce(res(200, { name: props.name ?? 'first' })).mockResolvedValueOnce(then);
      const view = render(<Part url="/a" get={get} keep={props.keep} />);
      await waitFor(() => expect(screen.queryByTestId('names-loading')).toBeNull());
      await act(async () => {});
      fireEvent.click(screen.getByText('refresh'));
      await act(async () => {});
      return { get, view };
    };

    it('draws the error alone, unless the page keeps the data', async () => {
      await start(res(500, {}));
      expect(screen.getByTestId('names-error')).toBeInTheDocument();
      expect(screen.queryByText('first')).toBeNull();
    });

    it('keeps the data under a notice until the next good answer', async () => {
      const { get, view } = await start(res(500, {}), { keep: true });
      expect(screen.getByText('first')).toBeInTheDocument();
      expect(screen.getByTestId('names-stale')).toBeInTheDocument();
      expect(screen.queryByTestId('names-error')).toBeNull();

      let later!: (r: Response) => void;
      get.mockReturnValueOnce(new Promise<Response>((resolve) => { later = resolve; }));
      fireEvent.click(screen.getByTestId('names-stale-retry'));
      expect(screen.getByTestId('names-stale')).toBeInTheDocument();
      expect(screen.getByText('first')).toBeInTheDocument();
      await act(async () => later(res(200, { name: 'second' })));
      expect(screen.queryByTestId('names-stale')).toBeNull();
      expect(screen.getByText('second')).toBeInTheDocument();

      get.mockResolvedValueOnce(res(500, {}));
      view.rerender(<Part url="/b" get={get} keep />);
      expect(await screen.findByTestId('names-error')).toBeInTheDocument();
      expect(screen.queryByText('second')).toBeNull();
    });

    it.each([[403, 'names-denied'], [404, 'names-error']])('keeps nothing after a %s', async (status, shown) => {
      await start(res(status, {}), { keep: true });
      expect(screen.getByTestId(shown)).toBeInTheDocument();
      expect(screen.queryByText('first')).toBeNull();
    });

    it('keeps no data of the organization that was in view before', async () => {
      const get = vi.fn().mockResolvedValueOnce(res(200, { name: 'first' })).mockResolvedValueOnce(res(500, {}));
      render(<Part url="/a" get={get} keep />);
      expect(await screen.findByText('first')).toBeInTheDocument();
      orgScopeChanged();
      fireEvent.click(screen.getByText('refresh'));
      expect(await screen.findByTestId('names-error')).toBeInTheDocument();
      expect(screen.queryByText('first')).toBeNull();
    });

    it('keeps no data that the page calls empty', async () => {
      await start(res(500, {}), { keep: true, name: '' });
      expect(screen.getByTestId('names-error')).toBeInTheDocument();
    });
  });

  describe('a read that gets no answer', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    /** Each call waits for its own answer. The signal is not looked at, as many loaders do not. */
    const waiting = () => {
      const answers: Array<(r: Response) => void> = [];
      return { answers, get: vi.fn((_url: string) => new Promise<Response>((resolve) => { answers.push(resolve); })) };
    };
    function Limited({ timeoutMs, load }: { timeoutMs?: number; load: (key: string, signal: AbortSignal) => Promise<{ name: string }> }) {
      const read = useRead('/a', load, { timeoutMs });
      return <p data-testid="read">{read.loading ? 'loading' : read.error?.kind ?? read.data?.name}</p>;
    }

    it('fails as a timeout after 30 seconds, drops its late answer, and Retry reads again', async () => {
      const { answers, get } = waiting();
      render(<Part url="/a" get={get} />);
      await pass(29_999);
      expect(screen.getByTestId('names-loading')).toBeInTheDocument();
      await pass(1);
      expect(screen.getByTestId('names-error')).toHaveTextContent('Try again in a moment.');
      await act(async () => answers[0]!(res(200, { name: 'late' })));
      expect(screen.queryByText('late')).toBeNull();

      fireEvent.click(screen.getByTestId('names-error-retry'));
      expect(get).toHaveBeenCalledTimes(2);
      await act(async () => answers[1]!(res(200, { name: 'there' })));
      expect(screen.getByText('there')).toBeInTheDocument();
    });

    it('ends the request too, with the error of `fetchWithAuth`', async () => {
      let asked!: AbortSignal;
      render(<Limited load={(_key, signal) => {
        asked = signal;
        return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
      }} />);
      await pass(30_000);
      expect(asked.reason).toMatchObject({ name: 'TimeoutError' });
      expect(screen.getByTestId('read')).toHaveTextContent('timeout');
    });

    it('shows an answer that comes after 29 seconds, and no failure afterwards', async () => {
      const { answers, get } = waiting();
      render(<Part url="/a" get={get} />);
      await pass(29_000);
      await act(async () => answers[0]!(res(200, { name: 'there' })));
      await pass(60_000);
      expect(screen.getByText('there')).toBeInTheDocument();
      expect(screen.queryByTestId('names-error')).toBeNull();
    });

    it('gives a new key its own 30 seconds, and says nothing of the one before', async () => {
      const { get } = waiting();
      const { rerender } = render(<Part url="/a" get={get} />);
      await pass(20_000);
      rerender(<Part url="/b" get={get} />);
      await pass(29_999);
      expect(screen.queryByTestId('names-error')).toBeNull();
      expect(screen.getByTestId('names-loading')).toBeInTheDocument();
      await pass(1);
      expect(screen.getByTestId('names-error')).toBeInTheDocument();
    });

    it('does not let the clock of the first read end the second one of the same key', async () => {
      const { answers, get } = waiting();
      render(<Part url="/a" get={get} keep />);
      await pass(20_000);
      await act(async () => answers[0]!(res(200, { name: 'first' })));
      fireEvent.click(screen.getByText('refresh'));
      await pass(29_999);
      expect(screen.queryByTestId('names-stale')).toBeNull();
      await act(async () => answers[1]!(res(200, { name: 'second' })));
      await pass(60_000);
      expect(screen.getByText('second')).toBeInTheDocument();
      expect(screen.queryByTestId('names-stale')).toBeNull();
    });

    it('keeps the data under a notice when reading again gets no answer', async () => {
      const { answers, get } = waiting();
      render(<Part url="/a" get={get} keep />);
      await act(async () => answers[0]!(res(200, { name: 'first' })));
      fireEvent.click(screen.getByText('refresh'));
      await pass(30_000);
      expect(screen.getByText('first')).toBeInTheDocument();
      expect(screen.getByTestId('names-stale-retry')).not.toHaveAttribute('aria-disabled');
    });

    it('leaves no clock behind when the page is left, and no error of a timeout', async () => {
      let asked!: AbortSignal;
      const { unmount } = render(<Limited load={(_key, signal) => { asked = signal; return new Promise(() => {}); }} />);
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(asked.reason).toMatchObject({ name: 'AbortError' });
    });

    it('waits longer for a read that is known to be slow', async () => {
      render(<Limited timeoutMs={60_000} load={() => new Promise(() => {})} />);
      await pass(59_999);
      expect(screen.getByTestId('read')).toHaveTextContent('loading');
      await pass(1);
      expect(screen.getByTestId('read')).toHaveTextContent('timeout');
    });
  });
});
