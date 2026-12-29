import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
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
});
