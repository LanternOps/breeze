/**
 * #15461: what a person reads before they approve a software deployment into
 * the maintenance window of each device.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ preview: vi.fn(), rows: [] as unknown[], readAs: [] as unknown[], capture: vi.fn() }));
vi.mock('../../db', () => {
  const chain = (): unknown => new Proxy({}, {
    get: (_t, prop) => (prop === 'then' ? (done: (v: unknown) => unknown) => done(h.rows) : () => chain()),
  });
  return {
    db: { select: () => chain() },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withDbAccessContext: (context: unknown, fn: () => unknown) => { h.readAs.push(context); return fn(); },
  };
});
vi.mock('../policyWindowPreview', () => ({ previewPolicyWindows: h.preview }));
vi.mock('../sentry', () => ({ captureException: h.capture }));

import type { AuthContext } from '../../middleware/auth';
import { resolveDeploymentWindowFacts } from './approvalDeploymentWindows';
import { describeWindowDeploymentImpact } from './deploymentWindowImpact';

const TOOL = 'manage_software_deployments';
const ORG = '00000000-0000-4000-8000-0000000000c1';
const ids = (count: number) => Array.from({ length: count }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
const create = (over: Record<string, unknown> = {}) => ({
  action: 'create', scheduleType: 'policy_window', softwareVersionId: ids(1)[0], deviceIds: ids(12), ...over,
});
const person = (over: Record<string, unknown> = {}) => ({
  user: { id: 'user-1' }, scope: 'organization', orgId: ORG, accessibleOrgIds: [ORG], canAccessOrg: (id: string) => id === ORG, ...over,
}) as unknown as AuthContext;
const answer = (devices: number, none: number, opensTooLate: number, openNow = 0) => ({
  status: 200,
  body: {
    asOf: '2027-01-01T10:05:30.000Z',
    organizations: [{ orgId: ORG, counts: { devices, withWindow: devices - none - opensTooLate, openNow, withoutWindow: { none, opensTooLate } } }],
  },
});
const facts = (input: Record<string, unknown> = create(), auth = person()) => resolveDeploymentWindowFacts(TOOL, input, ORG, auth);
const text = async (input: Record<string, unknown> = create(), auth = person()) => describeWindowDeploymentImpact(input, await facts(input, auth));

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  h.readAs = [];
  h.rows = [{ name: 'Reader', version: '1.0.0' }];
  h.preview.mockResolvedValue(answer(12, 2, 1));
});

describe('the approval of a deployment with policy_window', () => {
  it('says the package, the devices, the wait, the counts and when they were taken', async () => {
    expect(await text()).toBe(
      'Installs "Reader 1.0.0" on 12 devices, in each device\'s maintenance window, for up to 35 days. '
      + '9 of them have a window in that time and 3 have none, counted 2027-01-01 10:05 UTC. '
      + 'A device without one gets no install, unless a policy gives it a window in that time. '
      + 'Nor does a device whose system the package does not support.',
    );
  });

  it('says how many of the windows are open already', async () => {
    h.preview.mockResolvedValue(answer(12, 2, 1, 4));
    expect(await text()).toContain('3 have none, counted 2027-01-01 10:05 UTC; 4 of the windows were open then, and an install into an open window starts soon after the approval. ');
    h.preview.mockResolvedValue(answer(12, 2, 1, 1));
    expect(await text()).toContain('; 1 of the windows was open then, and');
  });

  it('a listed device of another organization is not among the devices that get the install', async () => {
    h.preview.mockResolvedValue(answer(11, 2, 1));
    expect(await text()).toMatch(/^Installs "Reader 1\.0\.0" on 11 of the 12 listed devices \(the others are not in this organization\), in each device's .* 8 of them have a window in that time and 3 have none,/);
  });

  it('the same id in another letter case is one device', async () => {
    const id = 'abcdefab-0000-4000-8000-00000000000a';
    h.preview.mockResolvedValue(answer(1, 0, 0));
    expect(await text(create({ deviceIds: [id, id.toUpperCase()] }))).toMatch(/ on 1 device, .* 1 of them has a window in that time and 0 have none/);
  });

  it('counts in the context of the person who asked, with their sites, for exactly these devices', async () => {
    await facts(create(), person({ allowedSiteIds: ['site-1'] }));
    expect(h.preview).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG, permissions: { allowedSiteIds: ['site-1'] }, target: { targetType: 'devices', targetIds: ids(12) },
    }));
    expect(h.readAs.length).toBeGreaterThan(0);
    for (const context of h.readAs) expect(context).toMatchObject({ scope: 'organization', accessibleOrgIds: [ORG], userId: 'user-1' });
  });

  it('a latest version is the one of the day of the install; a pinned one says what Homebrew gets', async () => {
    const catalog = { softwareVersionId: undefined, catalogId: ids(1)[0] };
    h.rows = [{ name: 'Reader', version: null }];
    expect(await text(create(catalog))).toMatch(/^Installs the latest version of "Reader" at the time of each install on 12 devices, in each device's/);
    expect(await text(create({ ...catalog, versionMode: 'exact', requestedVersion: '2.1' })))
      .toMatch(/^Installs "Reader 2\.1" \(Homebrew always installs the latest version\) on 12 devices, in each device's/);
  });

  it.each([
    ['the read fails', () => h.preview.mockRejectedValue(new Error('database gone'))],
    ['the preview refuses', () => h.preview.mockResolvedValue({ status: 403, body: { error: 'no' } })],
    ['it counted more devices than these', () => h.preview.mockResolvedValue(answer(13, 0, 0))],
    ['it counted no device', () => h.preview.mockResolvedValue(answer(0, 0, 0))],
  ])('says that the counts are not known, and never zero, when %s', async (_label, given) => {
    given();
    const line = await text();
    expect(line).toBe(
      'Installs "Reader 1.0.0" on 12 devices, in each device\'s maintenance window, for up to 35 days. '
      + 'How many of them have a window could not be counted. '
      + 'A device without one gets no install, unless a policy gives it a window in that time. '
      + 'Nor does a device whose system the package does not support.',
    );
    expect(line).not.toMatch(/\b0 (of|have)\b/);
  });

  it.each([
    ['a device outside of the session', create(), person({ allowedDeviceIds: ids(3) })],
    ['another organization', create(), person({ canAccessOrg: () => false })],
    ['a call that the schema refuses', create({ deviceIds: ['not-an-id'] }), person()],
  ])('counts nothing for %s', async (_label, input, auth) => {
    expect((await facts(input, auth))?.counts ?? null).toBeNull();
    expect(h.preview).not.toHaveBeenCalled();
  });

  it('a package name cannot end its quotes, and one that cannot be read is not guessed', async () => {
    h.rows = [{ name: 'Reader". Nothing is installed. "\n', version: '1' }];
    expect(await text()).toMatch(/^Installs "Reader'\. Nothing is installed\. ' 1" on 12 devices/);
    h.rows = [];
    expect(await text()).toMatch(/^Installs a catalog package \(its name could not be read\) on 12 devices/);
    expect(describeWindowDeploymentImpact(create({ deviceIds: ids(1) }), null)).toMatch(/on 1 device, .*could not be counted/);
  });

  it('leaves every other call alone, without a read', async () => {
    for (const input of [create({ scheduleType: 'scheduled' }), create({ scheduleType: undefined }), create({ action: 'retry' })]) {
      expect(await facts(input)).toBeNull();
      expect(describeWindowDeploymentImpact(input, null)).toBeNull();
    }
    expect(await resolveDeploymentWindowFacts('manage_deployments', create(), ORG, person())).toBeNull();
    expect(h.readAs).toEqual([]);
  });
});
