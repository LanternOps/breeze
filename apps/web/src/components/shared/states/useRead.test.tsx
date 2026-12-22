import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ReadRegion } from './ReadRegion';
import { readBody, useRead } from './useRead';

const res = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body }) as Response;

function Part({ url, get }: { url: string | null; get: (url: string) => Promise<Response> }) {
  const read = useRead<{ name: string }>(url, async (key) => readBody(await get(key)));
  return (
    <ReadRegion read={read} label="Names" errorTitle="The names could not be loaded" layout="block" testId="names">
      {(data) => <p>{data.name}</p>}
    </ReadRegion>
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
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('draws neither an error nor content when the session ended', async () => {
    const get = vi.fn(async () => res(401, {}));
    render(<Part url="/a" get={get} />);
    await waitFor(() => expect(get).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('names-error')).not.toBeInTheDocument();
  });
});
