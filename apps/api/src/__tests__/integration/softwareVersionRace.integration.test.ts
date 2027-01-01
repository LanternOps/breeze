/**
 * #13408: one package holds each (version, architecture) once, also when two
 * requests arrive together, on every path that writes a version. Real router,
 * real Postgres as `breeze_app`; object storage is mocked.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ upload: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) }));
vi.mock('../../services/s3Storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/s3Storage')>()),
  isS3Configured: () => true, uploadBinary: store.upload, deleteBinary: store.remove,
}));

import { softwareCatalog, softwareVersions } from '../../db/schema';
import { softwareRoutes } from '../../routes/software';
import { createAccessToken } from '../../services/jwt';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const FILE = Buffer.from('synthetic-exe-bytes');

describe('one version per package and architecture (#13408)', () => {
  const app = new Hono().route('/software', softwareRoutes);
  let base: string;
  let catalogId: string;
  let token: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    const env = await setupTestEnvironment({ scope: 'organization' });
    token = await createAccessToken({
      sub: env.user.id, email: env.user.email, roleId: env.role.id, orgId: env.organization.id, partnerId: env.partner.id,
      scope: 'organization', mfa: true, aep: 1, mep: 1, sid: randomUUID(),
    });
    const [item] = await getTestDb().insert(softwareCatalog).values({ orgId: env.organization.id, name: 'Tool', category: 'application' }).returning();
    catalogId = item!.id;
    base = `/software/catalog/${catalogId}/versions`;
  });

  const send = (method: string, path: string, body?: unknown) => app.request(path, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const create = (version: string, architecture?: string) => send('POST', base, { version, architecture, downloadUrl: 'https://example.com/tool.exe' });
  const start = (version: string, architecture?: string) => send('POST', `${base}/uploads`, {
    fileName: 'tool.exe', fileSize: FILE.length, chunkSize: 256 * 1024, version, architecture,
  });
  const stored = (version: string) => getTestDb().select().from(softwareVersions)
    .where(and(eq(softwareVersions.catalogId, catalogId), eq(softwareVersions.version, version)));
  async function uploaded(version: string): Promise<string> {
    const res = await start(version);
    expect(res.status, await res.clone().text()).toBe(201);
    const { uploadId } = (await res.json()).data as { uploadId: string };
    const put = await app.request(`${base}/uploads/${uploadId}/chunks?offset=0`, {
      method: 'PUT', body: FILE, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'Content-Length': String(FILE.length) },
    });
    expect(put.status, await put.clone().text()).toBe(200);
    return `${base}/uploads/${uploadId}/complete`;
  }

  it('saves one of several creates sent together; another architecture or number is its own', async () => {
    const all = await Promise.all([create('1.0', 'x64'), create('1.0', 'x64 '), create('1.0', 'x64'), create('1.0', 'arm64'), create('1.1', 'x64')]);
    expect(all.map((r) => r.status).sort()).toEqual([201, 201, 201, 409, 409]);
    expect((await stored('1.0')).map((r) => r.architecture).sort()).toEqual(['arm64', 'x64']);
  });

  it('gives a version number to one of two edits sent together', async () => {
    const ids = [] as string[];
    for (const v of ['1', '2']) ids.push((await (await create(v)).json()).data.id);
    const all = await Promise.all(ids.map((id) => send('PATCH', `${base}/${id}`, { version: '3' })));
    expect(all.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stored('3')).toHaveLength(1);
  });

  it('refuses a resumable upload of a stored version before a byte moves', async () => {
    expect((await create('1.0', 'x64')).status).toBe(201);
    const res = await start('1.0', 'x64');
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('Version 1.0 (x64) already exists for this package');
    expect((await start('1.0', 'arm64')).status).toBe(201);
  });

  it('refuses the upload whose version was added while its bytes were stored, and removes them', async () => {
    const complete = await uploaded('2.0');
    store.upload.mockImplementationOnce(async () => { expect((await create('2.0')).status).toBe(201); return undefined; });
    const res = await send('POST', complete);
    expect(res.status, await res.clone().text()).toBe(409);
    expect(store.remove).toHaveBeenCalledTimes(1);
    expect(await stored('2.0')).toHaveLength(1);
    expect((await stored('2.0'))[0]!.s3Key).toBeNull();
  });
});
