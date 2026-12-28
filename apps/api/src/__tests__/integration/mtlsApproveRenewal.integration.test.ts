/**
 * Approving a quarantined device against real PostgreSQL (as breeze_app) and
 * Redis, through the real approve, renewal-challenge, renewal and confirm
 * routes. Only the operator session, the certificate provider and the edge's
 * client-certificate assertion on confirm are faked;
 * the provider issues genuine self-signed leaves and the test keeps their keys,
 * so the device can prove possession of its expired certificate as the agent
 * does.
 *
 * Proven here, in `enforce` binding mode under a `quarantine` expired-
 * certificate policy:
 *   - approve records the device's current certificate serial as the one to
 *     replace, and nothing for a device it did not approve;
 *   - the approved device's own renewal (recovery proof, then confirm) then
 *     succeeds, and replaces that serial;
 *   - the recorded serial lets nothing else through: the device that was not
 *     approved still cannot renew, and once the renewed certificate lapses the
 *     device is quarantined again and cannot renew either.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/mtlsApproveRenewal.integration.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authState } = vi.hoisted(() => ({
  authState: { orgId: '' },
}));

vi.mock('../../services/clientIp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/clientIp')>()),
  // The confirm step presents the new certificate the way the edge asserts
  // it; there is no edge here, so its headers are trusted as from the edge.
  trustsForwardedHeadersFrom: () => true,
}));

vi.mock('../../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../middleware/auth')>()),
  authMiddleware: async (c: any, next: any) => {
    c.set('auth', {
      user: { id: '11111111-1111-4111-8111-111111111111' },
      canAccessOrg: (orgId: string) => orgId === authState.orgId,
    });
    return next();
  },
  requirePermission: () => async (c: any, next: any) => {
    c.set('permissions', {
      permissions: [{ resource: 'devices', action: 'write' }],
      allowedSiteIds: undefined,
    });
    return next();
  },
  requireMfa: () => async (_c: any, next: any) => next(),
}));

import './setup';
import 'reflect-metadata';
import { Hono } from 'hono';
import { createHash, KeyObject, randomBytes, randomUUID, sign, webcrypto, X509Certificate } from 'node:crypto';
import * as x509 from '@peculiar/x509';
import { and, eq } from 'drizzle-orm';
import { withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { deviceMtlsCertificates, devices, organizations } from '../../db/schema';
import { getTestDb, getTestRedis } from './setup';
import { createOrganization, createPartner, createSite } from './db-utils';
import { CloudflareMtlsService, type CfCertResult } from '../../services/cloudflareMtls';
import { buildRenewalProofCanonicalBytes } from '../../services/mtlsRenewalProof';
import { issueMtlsCertForDevice } from '../../routes/agents/helpers';
import { agentRoutes } from '../../routes/agents/index';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const MOUNT = '/api/v1/agents';
const DAY_MS = 86_400_000;
const EC_ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const;
x509.cryptoProvider.set(webcrypto as unknown as Crypto);

/** Private keys of every leaf the fake provider issued, by canonical serial. */
const issuedKeys = new Map<string, CryptoKey>();

async function mintLeaf(validityDays: number): Promise<{ pem: string; serial: string }> {
  const keys = await webcrypto.subtle.generateKey(EC_ALG as never, true, ['sign', 'verify']) as CryptoKeyPair;
  const serialBytes = randomBytes(16);
  serialBytes[0] = 0x10 + (serialBytes[0]! % 0x70);
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: serialBytes.toString('hex'),
    name: 'CN=breeze-agent-test',
    notBefore: new Date(Date.now() - 60_000),
    notAfter: new Date(Date.now() + validityDays * DAY_MS),
    signingAlgorithm: EC_ALG as never,
    keys,
  });
  const pem = cert.toString('pem');
  const serial = new X509Certificate(pem).serialNumber;
  issuedKeys.set(serial, keys.privateKey);
  return { pem, serial };
}

const fakeCloudflare = {
  issueCertificate: vi.fn(async (validityDays: number): Promise<CfCertResult> => {
    const leaf = await mintLeaf(validityDays);
    const now = Date.now();
    return {
      id: `cf-${randomUUID()}`,
      certificate: leaf.pem,
      privateKey: 'test-private-key-material',
      serialNumber: leaf.serial,
      issuedOn: new Date(now).toISOString(),
      expiresOn: new Date(now + validityDays * DAY_MS).toISOString(),
    };
  }),
  revokeCertificate: vi.fn(async () => 'revoked' as const),
};

const originalBindingMode = process.env.AGENT_MTLS_BINDING_MODE;

beforeEach(() => {
  issuedKeys.clear();
  fakeCloudflare.issueCertificate.mockClear();
  fakeCloudflare.revokeCertificate.mockClear();
  vi.spyOn(CloudflareMtlsService, 'fromEnv').mockReturnValue(fakeCloudflare as unknown as CloudflareMtlsService);
  process.env.AGENT_MTLS_BINDING_MODE = 'enforce';
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalBindingMode === undefined) delete process.env.AGENT_MTLS_BINDING_MODE;
  else process.env.AGENT_MTLS_BINDING_MODE = originalBindingMode;
});

function app(): Hono {
  const a = new Hono();
  a.route(MOUNT, agentRoutes);
  return a;
}

interface SeededDevice {
  partnerId: string;
  orgId: string;
  deviceId: string;
  agentToken: string;
}

/** An online device of an org whose policy quarantines expired certificates, with a certificate issued for it. */
async function seedCertifiedDevice(partnerId: string, orgId: string, siteId: string): Promise<SeededDevice> {
  const suffix = randomUUID().slice(0, 8);
  const agentToken = `brz_approve_renewal_${suffix}`;
  const [row] = await getTestDb()
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId: `approve-renewal-${suffix}`,
      hostname: `approve-renewal-${suffix}`,
      osType: 'windows',
      osVersion: '11',
      architecture: 'x86_64',
      agentVersion: '0.0.0-test',
      status: 'online',
      agentTokenHash: createHash('sha256').update(agentToken).digest('hex'),
      tokenIssuedAt: new Date(),
    })
    .returning({ id: devices.id });
  const deviceId = row!.id;
  const issued = await withSystemDbAccessContext(() => issueMtlsCertForDevice(deviceId, orgId));
  expect(issued).not.toBeNull();
  return { partnerId, orgId, deviceId, agentToken };
}

async function deviceRow(deviceId: string) {
  const [row] = await getTestDb().select().from(devices).where(eq(devices.id, deviceId));
  return row!;
}

/** The device's current certificate ended an hour ago (both the device columns and its active history row). */
async function lapseCurrentCertificate(deviceId: string): Promise<void> {
  const lapsedAt = new Date(Date.now() - 3_600_000);
  await getTestDb().update(devices).set({ mtlsCertExpiresAt: lapsedAt }).where(eq(devices.id, deviceId));
  await getTestDb().update(deviceMtlsCertificates).set({ expiresAt: lapsedAt })
    .where(and(eq(deviceMtlsCertificates.deviceId, deviceId), eq(deviceMtlsCertificates.state, 'active')));
}

/** The per-device renewal cooldowns are not under test; each renewal below starts with them clear. */
async function clearRenewalCooldowns(deviceId: string): Promise<void> {
  await getTestRedis().del(`mtls:renew:attempt:${deviceId}`, `mtls:renew:success:${deviceId}`);
}

function bearer(token: string, body?: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  };
}

async function approve(device: SeededDevice): Promise<Response> {
  authState.orgId = device.orgId;
  const ctx: DbAccessContext = {
    scope: 'organization',
    orgId: device.orgId,
    accessibleOrgIds: [device.orgId],
    accessiblePartnerIds: [device.partnerId],
    currentPartnerId: device.partnerId,
  };
  return withDbAccessContext(ctx, async () => app().request(`${MOUNT}/${device.deviceId}/approve`, { method: 'POST' }));
}

/** What the agent does with an expired certificate: challenge, sign with its key, renew, confirm. */
async function renewWithRecoveryProof(device: SeededDevice, serial: string): Promise<Response> {
  const challengeRes = await app().request(`${MOUNT}/renew-cert/challenge`, bearer(device.agentToken));
  expect(challengeRes.status, await challengeRes.clone().text()).toBe(200);
  const challenge = await challengeRes.json() as { challengeId: string; expiresUnix: number };
  const key = issuedKeys.get(serial);
  expect(key, 'the test holds the key of the certificate being renewed').toBeDefined();
  const signature = sign(
    'sha256',
    buildRenewalProofCanonicalBytes(device.deviceId, challenge.challengeId, challenge.expiresUnix),
    KeyObject.from(key!),
  );
  const renewRes = await app().request(`${MOUNT}/renew-cert`, bearer(device.agentToken, {
    protocolVersion: 2,
    recoveryProof: {
      challengeId: challenge.challengeId,
      expiresUnix: challenge.expiresUnix,
      signatureBase64: signature.toString('base64'),
    },
  }));
  if (renewRes.status !== 200) return renewRes;
  const pending = await renewRes.json() as { certificateId: string; mtls: { serialNumber: string } };
  const confirm = bearer(device.agentToken, { protocolVersion: 2, certificateId: pending.certificateId });
  confirm.headers = {
    ...(confirm.headers as Record<string, string>),
    'X-Breeze-Client-Cert-Verified': 'true',
    'X-Breeze-Client-Cert-Serial': pending.mtls.serialNumber,
  };
  return app().request(`${MOUNT}/renew-cert/confirm`, confirm);
}

describe('approving a quarantined device (real PostgreSQL + Redis, enforce mode)', () => {
  runDb('records the current serial, lets that device renew once, and lets nothing else through', async () => {
    const partner = await createPartner({ status: 'active' });
    const org = await createOrganization({ partnerId: partner.id, status: 'active' });
    await getTestDb().update(organizations)
      .set({ settings: { mtls: { expiredCertPolicy: 'quarantine', certLifetimeDays: 90 } } })
      .where(eq(organizations.id, org.id));
    const site = await createSite({ orgId: org.id });
    const approved = await seedCertifiedDevice(partner.id, org.id, site.id);
    const notApproved = await seedCertifiedDevice(partner.id, org.id, site.id);

    // Both certificates lapse; each device's own renewal quarantines it.
    for (const device of [approved, notApproved]) {
      await lapseCurrentCertificate(device.deviceId);
      const res = await app().request(`${MOUNT}/renew-cert`, bearer(device.agentToken));
      expect(res.status).toBe(403);
      expect(await deviceRow(device.deviceId)).toMatchObject({ status: 'quarantined', mtlsRenewalRequestedSerial: null });
    }
    const expiredSerial = (await deviceRow(approved.deviceId)).mtlsCertSerialNumber;
    expect(expiredSerial).toMatch(/^[0-9A-F]+$/);
    const issuedBeforeApprove = fakeCloudflare.issueCertificate.mock.calls.length;

    // Approve records exactly the device's current serial, and mints nothing.
    const approveRes = await approve(approved);
    expect(approveRes.status, await approveRes.clone().text()).toBe(200);
    expect(await approveRes.json()).toEqual({ success: true, certificateRenewalRequested: true });
    expect(await deviceRow(approved.deviceId)).toMatchObject({
      status: 'online',
      quarantinedAt: null,
      mtlsCertSerialNumber: expiredSerial,
      mtlsRenewalRequestedSerial: expiredSerial,
    });
    expect(await deviceRow(notApproved.deviceId)).toMatchObject({ status: 'quarantined', mtlsRenewalRequestedSerial: null });
    expect(fakeCloudflare.issueCertificate.mock.calls.length).toBe(issuedBeforeApprove);

    // The approved device's own renewal, proving possession of its expired key.
    await clearRenewalCooldowns(approved.deviceId);
    const renewed = await renewWithRecoveryProof(approved, expiredSerial!);
    expect(renewed.status, await renewed.clone().text()).toBe(200);
    const afterRenewal = await deviceRow(approved.deviceId);
    expect(afterRenewal.status).toBe('online');
    expect(afterRenewal.mtlsCertSerialNumber).not.toBe(expiredSerial);
    expect(afterRenewal.mtlsCertExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    // The request named the replaced certificate only; it is now spent.
    expect(afterRenewal.mtlsRenewalRequestedSerial).toBe(expiredSerial);
    expect(fakeCloudflare.issueCertificate.mock.calls.length).toBe(issuedBeforeApprove + 1);

    // The device that was not approved still cannot renew; nothing is issued.
    await clearRenewalCooldowns(notApproved.deviceId);
    const refused = await app().request(`${MOUNT}/renew-cert`, bearer(notApproved.agentToken));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ quarantined: true });
    expect(fakeCloudflare.issueCertificate.mock.calls.length).toBe(issuedBeforeApprove + 1);

    // Once only: when the renewed certificate lapses, the same policy
    // quarantines the device again.
    await lapseCurrentCertificate(approved.deviceId);
    await clearRenewalCooldowns(approved.deviceId);
    const lapsedAgain = await app().request(`${MOUNT}/renew-cert`, bearer(approved.agentToken));
    expect(lapsedAgain.status).toBe(403);
    expect((await deviceRow(approved.deviceId)).status).toBe('quarantined');

    // A quarantined device does not renew even when its row names its current
    // serial as the one to replace: only an approval lifts the quarantine.
    await getTestDb().update(devices)
      .set({ mtlsRenewalRequestedSerial: afterRenewal.mtlsCertSerialNumber })
      .where(eq(devices.id, approved.deviceId));
    await clearRenewalCooldowns(approved.deviceId);
    const stillQuarantined = await app().request(`${MOUNT}/renew-cert`, bearer(approved.agentToken));
    expect(stillQuarantined.status).toBe(403);
    expect(await stillQuarantined.json()).toMatchObject({ quarantined: true });
    const challenge = await app().request(`${MOUNT}/renew-cert/challenge`, bearer(approved.agentToken));
    expect(challenge.status).toBe(403);
    expect(fakeCloudflare.issueCertificate.mock.calls.length).toBe(issuedBeforeApprove + 1);
  });
});
