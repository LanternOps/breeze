import { describe, expect, it } from 'vitest';
import { promoteSupervisedKeyRequestSchema, revokeSupervisedKeyRequestSchema } from './aiAgentGraduation';

const VALID_UUID = '9c7f6b8a-1234-4abc-9def-0123456789ab';

describe('promoteSupervisedKeyRequestSchema', () => {
  it('accepts a well-formed request', () => {
    const result = promoteSupervisedKeyRequestSchema.safeParse({
      orgId: VALID_UUID,
      kind: 'triage',
      opKey: 'manage_services:restart',
    });
    expect(result.success).toBe(true);
  });

  it('rejects a dot-separated opKey (act-op keys are never promotable)', () => {
    const result = promoteSupervisedKeyRequestSchema.safeParse({
      orgId: VALID_UUID,
      kind: 'triage',
      opKey: 'manage_services.restart',
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unknown extra field (strict)', () => {
    const result = promoteSupervisedKeyRequestSchema.safeParse({
      orgId: VALID_UUID,
      kind: 'triage',
      opKey: 'manage_services:restart',
      extra: 'nope',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a non-uuid orgId', () => {
    const result = promoteSupervisedKeyRequestSchema.safeParse({
      orgId: 'not-a-uuid',
      kind: 'triage',
      opKey: 'manage_services:restart',
    });
    expect(result.success).toBe(false);
  });
});

describe('promote request lane (W03a)', () => {
  const base = { orgId: VALID_UUID, kind: 'triage', opKey: 'manage_services:restart' };

  it('defaults the lane to ordinary', () => {
    expect(promoteSupervisedKeyRequestSchema.parse(base).lane).toBe('ordinary');
  });
  it('accepts the wisp lane', () => {
    expect(promoteSupervisedKeyRequestSchema.parse({ ...base, lane: 'wisp' }).lane).toBe('wisp');
  });
  it('refuses an unknown lane', () => {
    expect(promoteSupervisedKeyRequestSchema.safeParse({ ...base, lane: 'turbo' }).success).toBe(false);
  });
});

describe('revokeSupervisedKeyRequestSchema', () => {
  const base = { orgId: VALID_UUID, opKey: 'manage_services:restart' };
  const PROMO = '11111111-2222-4333-8444-555555555555';

  it('defaults the lane to ordinary', () => {
    expect(revokeSupervisedKeyRequestSchema.parse(base).lane).toBe('ordinary');
  });
  it('refuses the wisp lane without a promotionId', () => {
    expect(revokeSupervisedKeyRequestSchema.safeParse({ ...base, lane: 'wisp' }).success).toBe(false);
  });
  it('accepts the wisp lane with a promotionId', () => {
    expect(revokeSupervisedKeyRequestSchema.safeParse({ ...base, lane: 'wisp', promotionId: PROMO }).success).toBe(true);
  });
  it('refuses a promotionId on the ordinary lane', () => {
    expect(revokeSupervisedKeyRequestSchema.safeParse({ ...base, promotionId: PROMO }).success).toBe(false);
    expect(revokeSupervisedKeyRequestSchema.safeParse({ ...base, lane: 'ordinary', promotionId: PROMO }).success).toBe(false);
  });
  it('keeps the route-local shape (kind, reason, strict, colon opKey)', () => {
    expect(revokeSupervisedKeyRequestSchema.safeParse({ ...base, kind: 'triage', reason: ' why ' }).success).toBe(true);
    expect(revokeSupervisedKeyRequestSchema.safeParse({ ...base, opKey: 'manage_services.restart' }).success).toBe(false);
    expect(revokeSupervisedKeyRequestSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(revokeSupervisedKeyRequestSchema.safeParse({ ...base, reason: '   ' }).success).toBe(false);
  });
});
