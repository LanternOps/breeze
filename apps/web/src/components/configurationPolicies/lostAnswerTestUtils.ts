/**
 * A policy API that keeps what it was sent, for the tests of a lost answer:
 * each write can be lost before the server, lost after it, refused or held.
 */
type Row = Record<string, unknown>;
export type Fault = 'lostBefore' | 'lostAfter' | 'gateway' | 'refused' | Promise<void>;

const answer = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json', Date: new Date().toUTCString() } });

export const EVENT_LOG = {
  retentionDays: 30,
  maxEventsPerCycle: 100,
  collectCategories: ['security', 'hardware', 'application', 'system'],
  minimumLevel: 'info',
  collectionIntervalMinutes: 15,
  rateLimitPerHour: 12000,
  applicationProviders: [] as string[],
};

export function createPolicyServer(seed: { policies?: Row[]; links?: Record<string, Row[]> } = {}) {
  let clock = 0;
  let ids = 0;
  const stamp = () => new Date(Date.now() + clock++).toISOString();
  const server = {
    policies: [...(seed.policies ?? [])] as Row[],
    links: { ...(seed.links ?? {}) } as Record<string, Row[]>,
    /** Faults for the next writes, in order. */
    writeFaults: [] as Fault[],
    /** While true, no read of a policy, its features or the list is answered. */
    readsDown: false,
    /** When set, the list is refused with this status. */
    readsRefused: 0,
    /** When set, the read of a policy's features is refused with this status. */
    featuresRefused: 0,
    /** When set, every answer to a read waits for it. */
    readGate: null as Promise<void> | null,
    calls: [] as { method: string; url: string; body?: Row }[],
    writes: () => server.calls.filter((call) => call.method !== 'GET'),
    /** A change by somebody else. */
    changeLink(policyId: string, featureType: string, inlineSettings: Row) {
      server.links[policyId] = (server.links[policyId] ?? []).map((link) =>
        link.featureType === featureType
          ? { ...link, inlineSettings: { ...(link.inlineSettings as Row), ...inlineSettings }, updatedAt: stamp() }
          : link,
      );
    },
    async fetch(input: unknown, init?: RequestInit): Promise<Response> {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Row) : undefined;
      server.calls.push({ method, url, body });
      const [path, query = ''] = url.split('?');
      if (method === 'GET') {
        if (server.readGate) await server.readGate;
        if (server.readsDown) throw new TypeError('Failed to fetch');
        if (server.readsRefused && path === '/configuration-policies') return answer({ error: 'Too many requests' }, server.readsRefused);
        if (server.featuresRefused && path.endsWith('/features')) return answer({ error: 'Too many requests' }, server.featuresRefused);
        return read(path, new URLSearchParams(query));
      }
      const fault = server.writeFaults.shift();
      if (fault === 'lostBefore') throw new TypeError('Failed to fetch');
      if (fault === 'refused') return answer({ error: 'The server says no' }, 400);
      const result = write(method, path, body ?? {});
      if (fault === 'lostAfter') throw new TypeError('Failed to fetch');
      if (fault === 'gateway') return new Response('<html>', { status: 504 });
      if (fault) await fault;
      return result;
    },
  };
  /** As a read gives it: "If no one can respond" that nobody chose is not in the stored settings, and reads as block. */
  const readLinks = (policyId: string) =>
    (server.links[policyId] ?? []).map((link) =>
      link.featureType === 'remote_access'
        ? { ...link, inlineSettings: { consentUnavailableBehavior: 'block', ...(link.inlineSettings as Row) } }
        : link,
    );
  const detail = (policy: Row) => ({
    ...policy,
    featureLinks: readLinks(String(policy.id)),
    parentPolicy: null,
    childPolicies: [],
    appliesTo: { assignmentCount: 0, allOrganizations: false, targets: [], childPolicyCount: 0 },
    access: { canEdit: true, reason: null },
  });
  function read(path: string, query: URLSearchParams): Response {
    if (path === '/configuration-policies') {
      const search = (query.get('search') ?? '').toLowerCase();
      return answer({ data: server.policies.filter((p) => String(p.name).toLowerCase().includes(search)) });
    }
    const [, , id, rest] = path.split('/');
    const policy = server.policies.find((p) => p.id === id);
    if (policy && !rest) return answer(detail(policy));
    if (policy && rest === 'features') return answer({ data: readLinks(id) });
    if (path === '/monitor-definitions' || path === '/monitors') return answer({ data: [] });
    if (rest === 'reach') return answer({ direct: 0, throughChildren: 0, organizations: 0 });
    if (rest === 'precedence') return answer({ data: {} });
    return answer({ error: 'not found' }, 404);
  }
  function write(method: string, path: string, body: Row): Response {
    if (path === '/configuration-policies' && method === 'POST') {
      const at = stamp();
      const row = {
        id: `10000000-0000-4000-8000-00000000000${++ids}`,
        name: body.name,
        description: body.description ?? null,
        status: body.status,
        orgId: body.orgId ?? null,
        partnerId: 'p-1',
        parentPolicyId: body.parentPolicyId ?? null,
        createdAt: at,
        updatedAt: at,
      };
      server.policies.push(row);
      return answer(row, 201);
    }
    const [, , id, rest, linkId] = path.split('/');
    if (!rest && method === 'PATCH') {
      const policy = server.policies.find((p) => p.id === id)!;
      Object.assign(policy, body, { updatedAt: stamp() });
      return answer(policy);
    }
    if (rest === 'assignments') return answer({ data: {} });
    const links = (server.links[id] ??= []);
    if (method === 'POST') {
      if (links.some((l) => l.featureType === body.featureType)) {
        return answer({ error: `Feature type "${String(body.featureType)}" already linked to this policy` }, 409);
      }
      const at = stamp();
      const link = { id: `link-${++ids}`, featurePolicyId: null, ...body, createdAt: at, updatedAt: at };
      links.push(link);
      return answer(link, 201);
    }
    const link = links.find((l) => l.id === linkId);
    if (!link) return answer({ error: 'Feature link not found' }, 404);
    const before = link.inlineSettings as Row;
    Object.assign(link, body, { updatedAt: stamp() });
    // These two keep what a later save leaves out.
    if (link.featureType === 'remote_access') link.inlineSettings = { ...before, ...(body.inlineSettings as Row) };
    if (link.featureType === 'monitors' && before.checkIntervalSeconds !== undefined) {
      link.inlineSettings = { checkIntervalSeconds: before.checkIntervalSeconds, ...(body.inlineSettings as Row) };
    }
    return answer(link);
  }
  return server;
}

export type PolicyServer = ReturnType<typeof createPolicyServer>;
