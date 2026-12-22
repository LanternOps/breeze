import { describe, expect, it, vi } from 'vitest';

vi.mock('../db', () => ({ db: {} }));

import { PERMISSIONS } from './permissions';
import { REQUESTER_CHECKED_BY_TYPE, requesterToRecheck } from './commandAuthorizationCapture';
import { TEARDOWN_CLAIM_EXEMPT_TYPES } from './commandClaimEligibility';

const USER = '44444444-4444-4444-8444-444444444444';
const QUEUE = { kind: 'queue' as const, deliverWithinMs: 1000 };
const EXECUTE = PERMISSIONS.DEVICES_EXECUTE;

describe('requesterToRecheck: which commands carry a subject (#5137)', () => {
  it('a person\'s own queued command is re-checked on devices:execute by default', () => {
    expect(requesterToRecheck({ type: 'rollback_patches', userId: USER }, QUEUE)).toEqual({ permission: EXECUTE });
  });

  it('says when the session was a partner one, and nothing about any other', () => {
    const input = { type: 'rollback_patches', userId: USER };
    expect(requesterToRecheck(input, QUEUE, 'partner')).toEqual({ permission: EXECUTE, scope: 'partner' });
    for (const scope of ['organization', 'system', undefined] as const) {
      expect(requesterToRecheck(input, QUEUE, scope)).toEqual({ permission: EXECUTE });
    }
  });

  it.each([
    ['apply_audit_policy_baseline', PERMISSIONS.DEVICES_WRITE],
    ['vault_configure', PERMISSIONS.ORGS_WRITE],
    ['notify_user', PERMISSIONS.ENDPOINT_MESSAGES_SEND],
  ])('%s is re-checked on the permission its routes ask for, not devices:execute', (type, permission) => {
    expect(requesterToRecheck({ type, userId: USER }, QUEUE)).toEqual({ permission });
  });

  it('no requester: none (system, schedule, policy work)', () => {
    expect(requesterToRecheck({ type: 'rollback_patches' }, QUEUE)).toBeNull();
  });

  it('an AI origin that did not say it ran in the person\'s own session: none (API key, OAuth client, agent, flow)', () => {
    for (const kind of ['ai_assistant', 'ai_agent', 'flow'] as const) {
      expect(requesterToRecheck({ type: 'rollback_patches', userId: USER, aiOrigin: { kind } }, QUEUE)).toBeNull();
    }
  });

  it('a chat tool call in the person\'s own session is that person\'s command', () => {
    expect(requesterToRecheck(
      { type: 'rollback_patches', userId: USER, aiOrigin: { kind: 'ai_assistant' }, requesterSession: true }, QUEUE,
    )).toEqual({ permission: EXECUTE });
  });

  it('a caller can say the user id is not a person acting in their session', () => {
    expect(requesterToRecheck({ type: 'filesystem_analysis', userId: USER, requesterSession: false }, QUEUE)).toBeNull();
  });

  it('a command that may not wait for an offline device (reject policy) carries none', () => {
    expect(requesterToRecheck({ type: 'backup_restore', userId: USER }, { kind: 'reject' })).toBeNull();
  });

  it('types with their own requester check at claim keep it, and are not checked twice', () => {
    for (const type of REQUESTER_CHECKED_BY_TYPE) {
      expect(requesterToRecheck({ type, userId: USER }, QUEUE)).toBeNull();
    }
    for (const type of ['script', 'install_patches', 'reboot', 'software_uninstall', 'restart_service']) {
      expect(REQUESTER_CHECKED_BY_TYPE.has(type)).toBe(true);
    }
  });

  it('taking a message back carries none: cancelling it would leave the message on the screen', () => {
    expect(requesterToRecheck({ type: 'retract_message', userId: USER }, QUEUE)).toBeNull();
  });

  it('teardown and removal types carry none (the claim exempts them)', () => {
    for (const type of [...TEARDOWN_CLAIM_EXEMPT_TYPES, 'self_uninstall']) {
      expect(requesterToRecheck({ type, userId: USER }, QUEUE)).toBeNull();
    }
  });
});
