import { vi } from 'vitest';

/** What a server does with a request that makes something: `list` is what it holds, `create` its answer. */
export function makerServer(createPath: string, isList: (path: string) => boolean, other: (path: string) => unknown = () => ({ data: [] })) {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const server = {
    json,
    list: [] as object[],
    listFails: false,
    create: async (): Promise<Response> => json({}),
    fetch: vi.fn(async (path: string, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'POST' && path === createPath) return server.create();
      if (!init?.method && isList(path)) {
        return server.listFails ? json({}, 503) : json({ data: server.list, pagination: { page: 1, limit: 100, total: server.list.length } });
      }
      return json(other(path));
    }),
    posts: () => server.fetch.mock.calls.filter(([path, init]) => init?.method === 'POST' && path === createPath).length,
    /** The server did the work; the answer never came. */
    losesAfter: (made: object, then: () => void = () => {}) => {
      server.create = async () => { server.list = [made, ...server.list]; then(); throw new TypeError('Failed to fetch'); };
    },
    /** The request never reached the server. */
    losesBefore: () => { server.create = async () => { throw new TypeError('Failed to fetch'); }; },
  };
  return server;
}
