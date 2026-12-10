import { describe, expect, it } from 'vitest';
import { enrollSchema } from './schemas';
import { bodyLimitForPath } from '../../middleware/bodyLimit';

// The enrollment route answers before any credential is checked, so its body
// limit is sized to the largest body enrollSchema accepts (the field bounds
// themselves are pinned in schemas.test.ts).
describe('enrollment body limit', () => {
  it('gives POST /api/v1/agents/enroll its own limit, tighter than the 1 MiB default', () => {
    const policy = bodyLimitForPath('/api/v1/agents/enroll');
    expect(policy.rule).toBe('agent-enroll');
    expect(policy.maxSize).toBe(128 * 1024);
  });

  it('fits the largest body the schema accepts (every field at its bound, 100 interfaces)', () => {
    const hw = {
      cpuModel: 'x'.repeat(255), cpuCores: 128, cpuThreads: 256, ramTotalMb: 2_097_152, diskTotalGb: 100_000,
      serialNumber: 'x'.repeat(100), productSku: 'x'.repeat(100), manufacturer: 'x'.repeat(255),
      model: 'x'.repeat(255), motherboardManufacturer: 'x'.repeat(255), motherboardProduct: 'x'.repeat(255),
      motherboardVersion: 'x'.repeat(255), biosVersion: 'x'.repeat(100), gpuModel: 'x'.repeat(255),
      systemUuid: '4c4c4544-0042-3510-8051-b4c04f4d4e32',
    };
    const nics = Array.from({ length: 100 }, () => ({
      name: 'n'.repeat(1024), mac: 'm'.repeat(64), ip: 'f'.repeat(45), isPrimary: false,
    }));
    const body = {
      enrollmentKey: 'k'.repeat(256), enrollmentSecret: 's'.repeat(256), hostname: 'h'.repeat(255),
      osType: 'windows', osVersion: 'v'.repeat(100), architecture: 'a'.repeat(20), agentVersion: 'g'.repeat(50),
      deviceRole: 'server', isVirtual: true, virtualizationPlatform: 'hyperv',
      hardwareInfo: hw, networkInfo: nics, securityCapabilities: { rebindProtocolVersion: 1 },
    };
    // Each bound is at its maximum: one more character on any of these is refused.
    expect(enrollSchema.safeParse(body).success).toBe(true);
    expect(enrollSchema.safeParse({ ...body, networkInfo: [{ name: 'n'.repeat(1025) }] }).success).toBe(false);
    expect(enrollSchema.safeParse({ ...body, enrollmentSecret: 's'.repeat(257) }).success).toBe(false);
    const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
    expect(bytes).toBeLessThan(bodyLimitForPath('/api/v1/agents/enroll').maxSize);
  });
});
