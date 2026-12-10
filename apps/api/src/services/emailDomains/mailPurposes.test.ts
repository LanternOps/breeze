import { describe, expect, it } from 'vitest';
import {
  MAIL_PURPOSES,
  mailPurposePolicy,
  type MailPurpose,
  type PartnerMailStream,
} from './mailPurposes';

const ALL_PURPOSES = Object.keys(MAIL_PURPOSES) as MailPurpose[];
const STREAMS: PartnerMailStream[] = ['support', 'billing', 'general'];

describe('MAIL_PURPOSES registry (spec §8.1, §8.2)', () => {
  it('classifies every purpose into exactly one well-formed lane', () => {
    expect(ALL_PURPOSES.length).toBeGreaterThan(0);
    for (const purpose of ALL_PURPOSES) {
      const policy = mailPurposePolicy(purpose);
      if (policy.lane === 'platform') {
        expect(Object.keys(policy)).toEqual(['lane']);
        continue;
      }
      expect(policy.lane).toBe('partner');
      expect(STREAMS).toContain(policy.stream);
      expect(['default', 'partner_display_name']).toContain(policy.fallbackFrom);
    }
  });

  it('mailPurposePolicy returns the registry entry itself, not a copy', () => {
    for (const purpose of ALL_PURPOSES) {
      expect(mailPurposePolicy(purpose)).toBe(MAIL_PURPOSES[purpose]);
    }
  });

  // Spec §8.2 is normative. Pinning the exact classification here makes the
  // review artefact (the table) a test, not a comment: a later wave that wants
  // to move mail onto a partner's domain has to edit this list on purpose.
  it('pins the §8.2 classification of every purpose', () => {
    expect(MAIL_PURPOSES).toEqual({
      'auth.password_reset': { lane: 'platform' },
      'auth.email_verification': { lane: 'platform' },
      'auth.email_change_verify': { lane: 'platform' },
      'auth.email_changed': { lane: 'platform' },
      'auth.signup_existing_account': { lane: 'platform' },
      'auth.staff_invite': { lane: 'platform' },
      'auth.account_locked': { lane: 'platform' },
      'security.mfa_enrollment': { lane: 'platform' },
      'security.caller_rejection': { lane: 'platform' },
      'account.deletion_requested': { lane: 'platform' },
      'account.deletion_declined': { lane: 'platform' },
      'account.purge_warning': { lane: 'platform' },
      'account.trust_review_received': { lane: 'platform' },
      'account.trust_approved': { lane: 'platform' },
      'ops.alert': { lane: 'platform' },
      'staff.ai_budget_alert': { lane: 'platform' },
      'staff.autopay': { lane: 'platform' },
      'staff.contract_renewal': { lane: 'platform' },
      'staff.trust_declaration_reminder': { lane: 'platform' },
      'staff.quote_outcome': { lane: 'platform' },
      'staff.agreement_outcome': { lane: 'platform' },
      'staff.audit_retention_reduction': { lane: 'platform' },
      'staff.sending_domain_status': { lane: 'platform' },
      'staff.alert_notification': { lane: 'platform' },
      'staff.workspace_drift_report': { lane: 'platform' },
      'staff.report_failure': { lane: 'platform' },
      'staff.access_review_notice': { lane: 'platform' },
      'staff.trust_access_request': { lane: 'platform' },
      'staff.pam_elevation_request': { lane: 'platform' },
      'staff.connection_health_digest': { lane: 'platform' },
      'partner.portal_entra_tenant.displaced': { lane: 'platform' },
      'partner.portal_domain_verification.lost': { lane: 'platform' },
      'partner.portal_directory.held': { lane: 'platform' },
      'deployment.invite': { lane: 'platform' },
      'ticket.staff_notification': { lane: 'platform' },
      'ticket.customer_notification': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'portal.invite': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'portal.password_reset': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'portal.access_request.approved': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'portal.access_request.declined': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'portal.self_registration.verify': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'portal.self_registration.existing_account': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'security.caller_verification_link': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'quote.sent': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
      'quote.acceptance_recorded': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
      'agreement.sent': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
      'agreement.signed_copy': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
      'billing.notice': { lane: 'partner', stream: 'billing', fallbackFrom: 'default' },
      'invoice.sent': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
      'report.delivery': { lane: 'partner', stream: 'general', fallbackFrom: 'partner_display_name' },
      'customer.connection_health_digest': { lane: 'partner', stream: 'general', fallbackFrom: 'partner_display_name' },
      'trust.access_verification': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'trust.access_granted': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
      'trust.access_denied': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
    });
  });

  it('uses the company name for every customer purpose', () => {
    const branded = ALL_PURPOSES.filter((p) => {
      const policy = mailPurposePolicy(p);
      return policy.lane === 'partner' && policy.fallbackFrom === 'partner_display_name';
    });
    expect(branded.sort()).toEqual([
      'agreement.sent',
      'agreement.signed_copy',
      'customer.connection_health_digest',
      'invoice.sent',
      'portal.access_request.approved',
      'portal.access_request.declined',
      'portal.invite',
      'portal.password_reset',
      'portal.self_registration.existing_account',
      'portal.self_registration.verify',
      'quote.acceptance_recorded',
      'quote.sent',
      'report.delivery',
      'security.caller_verification_link',
      'ticket.customer_notification',
      'trust.access_denied',
      'trust.access_granted',
      'trust.access_verification',
    ]);
  });

  // Index amendment 5: the test send bypasses sendEmail entirely, so its
  // `sending_domain.test` tag is NOT a mail purpose and must never appear here
  // — an entry with no send site fails the "no dead entries" scan
  // (mailPurposes.callSites.test.ts). `staff.sending_domain_status` was the
  // other half of this guard until W03, which added it together with its send
  // site, services/emailDomains/statusMail.ts.
  it('does not carry tag-only purposes', () => {
    expect(ALL_PURPOSES).not.toContain('sending_domain.test');
  });

  // A purpose outside the registry can only reach mailPurposePolicy by
  // bypassing TypeScript (G5 is compile-time only). Fail open to the
  // platform lane rather than throwing — resolveSender (senderResolution.ts)
  // is responsible for logging when this happens; this module stays
  // dependency-free and pure.
  it('falls back to the platform lane for a purpose not in the registry', () => {
    expect(mailPurposePolicy('nope' as never)).toEqual({ lane: 'platform' });
  });
});
