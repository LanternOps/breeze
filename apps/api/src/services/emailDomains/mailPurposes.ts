/**
 * The mail-purpose registry (partner sending domains, spec §8.1/§8.2).
 *
 * Every outbound email declares WHAT IT IS; this one file decides who it is
 * FROM. That inversion is the point: the classification becomes a single
 * reviewable list instead of a `from:` argument scattered across 27 call
 * sites, platform purposes short-circuit before any lookup, and the purpose
 * doubles as the delivery-event tag in W06.
 *
 * Adding a purpose is a product decision, not a mechanical one. The rules
 * (spec §8.2):
 *   - Mail from Breeze to the PARTNER'S OWN STAFF stays on the platform
 *     sender. Account recovery must never depend on the partner's DNS, and
 *     staff mailboxes usually live on the very domain being sent from.
 *   - Customer-facing mail goes on a partner stream.
 *   - Agent-deployment invites stay on the platform sender: they carry
 *     installer links to arbitrary typed addresses, which is exactly the
 *     shape hosted abuse takes, so the recipient must see Breeze's name and
 *     abuse contact.
 *
 * This module imports nothing. It must stay free of the db, config and
 * transport layers so a platform purpose can be resolved with no I/O.
 */

export type PartnerMailStream = 'support' | 'billing' | 'general';

export type MailPurposePolicy =
  | { lane: 'platform' }
  | {
      lane: 'partner';
      stream: PartnerMailStream;
      /**
       * The From used when no partner sending identity applies.
       *   'default'              → the bare EMAIL_FROM.
       *   'partner_display_name' → `"<Partner name>" <EMAIL_FROM address>`
       *                            (EMAIL_FROM's own display name, if set, wins).
       * Every customer purpose uses the company name except billing.notice
       * (autopay notices, which kept the bare EMAIL_FROM when they shipped).
       * Staff and security mail stays on the platform lane and is not listed here.
       */
      fallbackFrom: 'default' | 'partner_display_name';
    };

export const MAIL_PURPOSES = {
  // ---- platform lane: auth and account recovery ---------------------------
  'auth.password_reset': { lane: 'platform' },
  'auth.email_verification': { lane: 'platform' },
  'auth.email_change_verify': { lane: 'platform' },
  'auth.email_changed': { lane: 'platform' },
  'auth.signup_existing_account': { lane: 'platform' },
  'auth.staff_invite': { lane: 'platform' },
  'auth.account_locked': { lane: 'platform' },
  'security.mfa_enrollment': { lane: 'platform' },
  // Caller verification (#6354): a caller answered "This is not me" —
  // security reviewers of the org are told to review the incident.
  'security.caller_rejection': { lane: 'platform' },
  'account.deletion_requested': { lane: 'platform' },
  'account.deletion_declined': { lane: 'platform' },
  'account.purge_warning': { lane: 'platform' },
  // #8713. Breeze → the partner's own admins about the partner's trust
  // review: the request was received, or the partner is now trusted. Platform
  // lane: account mail to the partner's staff must not depend on, or appear to
  // come from, a partner sending domain. Send site:
  // services/partnerTrustPartnerMail.ts.
  'account.trust_review_received': { lane: 'platform' },
  'account.trust_approved': { lane: 'platform' },

  // ---- platform lane: operations and MSP staff notices --------------------
  'ops.alert': { lane: 'platform' },
  'staff.ai_budget_alert': { lane: 'platform' },
  'staff.autopay': { lane: 'platform' },
  'staff.contract_renewal': { lane: 'platform' },
  'staff.trust_declaration_reminder': { lane: 'platform' },
  'staff.quote_outcome': { lane: 'platform' },
  // #9075 W2b: the request creator (MSP staff) is told the client signed or
  // declined an agreement request. Send site: services/agreementOutcomeNotify.ts.
  'staff.agreement_outcome': { lane: 'platform' },
  // The partner's admins are told when an org's audit retention is shortened
  // (at the change, and again when the grace period ends and it applies).
  // Send site: services/auditRetentionNotice.ts.
  'staff.audit_retention_reduction': { lane: 'platform' },
  // W03. The notice that a partner's own sending domain is verified / at risk
  // / failed / suspended / auto-removed. PLATFORM on purpose: a mail saying
  // "your sending domain is broken" must never be sent from that domain
  // (spec §6.3). Its send site is services/emailDomains/statusMail.ts.
  'staff.sending_domain_status': { lane: 'platform' },
  'staff.alert_notification': { lane: 'platform' },
  'staff.workspace_drift_report': { lane: 'platform' },
  'staff.report_failure': { lane: 'platform' },
  // Settings → Access Reviews: "Email reviewers" to the assigned reviewer (MSP staff).
  'staff.access_review_notice': { lane: 'platform' },
  // Trust Center gated documents (#8770 W02d): a requester confirmed a request; MSP staff review it.
  // Send site: services/trustPage/access/emails.ts.
  'staff.trust_access_request': { lane: 'platform' },
  // PAM (#11231): a pending elevation request is waiting for a decision; every
  // permission holder for the org is told. Send site: services/pamElevationNotify.ts.
  'staff.pam_elevation_request': { lane: 'platform' },
  // Connection health daily digest to MSP staff and grant owners (spec 2026-10-15 §4).
  // Send site: services/connectionHealth/digest.ts.
  'staff.connection_health_digest': { lane: 'platform' },
  // Portal registration W4 (#11381, plan D7): Breeze tells a partner's admins
  // that another organization proved the Microsoft tenant one of their orgs was
  // linked to, so that link was removed. Platform lane, like the trust notices:
  // mail from Breeze to the partner's own staff. Send site:
  // services/portalEntraTenantProof.ts (EmailService.sendPortalEntraTenantDisplaced).
  'partner.portal_entra_tenant.displaced': { lane: 'platform' },
  // Portal registration W5 (#11382): Breeze tells a partner's admins that a
  // customer org's domain is no longer verified. Platform lane, like the entra
  // notice above. Send site: EmailService.sendPortalDomainVerificationLost.
  'partner.portal_domain_verification.lost': { lane: 'platform' },
  // Portal registration W8 (#11385): Breeze tells a partner's admins that a
  // customer org's directory deprovisioning run is held for their approval.
  // Platform lane, like the W5 notice above. Send site:
  // EmailService.sendPortalDirectoryHeld (services/portalDirectory/notify.ts).
  'partner.portal_directory.held': { lane: 'platform' },
  'deployment.invite': { lane: 'platform' },
  'ticket.staff_notification': { lane: 'platform' },

  // ---- partner lane -------------------------------------------------------
  'ticket.customer_notification': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  'portal.invite': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  'portal.password_reset': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  // Portal registration W3 (#11380, OD3): the decision on a portal access
  // request, to the person who asked. Customer-facing, same envelope as the
  // invite. Send sites: EmailService.sendPortalAccessApproved / ...Declined.
  'portal.access_request.approved': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  'portal.access_request.declined': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  // Portal registration W6 (#11383): the self-registration verify link and the
  // "you already have an account" mail. Customer-facing, same envelope as the
  // invite. Send sites: EmailService.sendPortalSelfRegistrationLink / ...ExistingAccount.
  'portal.self_registration.verify': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  'portal.self_registration.existing_account': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  // Caller verification (#6354 W03): the request-confirmation link sent to the
  // customer contact. Customer-facing, so it rides the partner's support stream
  // (their sending domain when verified, company-name fallback otherwise).
  'security.caller_verification_link': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  'quote.sent': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
  // #6635: "your provider recorded your acceptance" — sent to the customer
  // when a tech accepts on their behalf. Same envelope as the quote itself;
  // its own purpose so delivery history never reports it as a quote send.
  'quote.acceptance_recorded': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
  // #9075 W2b: the agreement request (signing link) emailed to the client's
  // recipients — the same envelope as a quote send. Send site:
  // services/agreementRequestEmail.ts.
  'agreement.sent': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
  // #9075 W2b: "Your signed copy" to the signer and every request recipient,
  // with the signed agreement attached. Customer-facing, its own purpose so
  // delivery history never reports it as a request send. Send site:
  // services/agreementSignedCopyEmail.ts.
  'agreement.signed_copy': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
  'billing.notice': { lane: 'partner', stream: 'billing', fallbackFrom: 'default' },
  'invoice.sent': { lane: 'partner', stream: 'billing', fallbackFrom: 'partner_display_name' },
  'report.delivery': { lane: 'partner', stream: 'general', fallbackFrom: 'partner_display_name' },
  // Connection health digest to CUSTOMER org users, sent only when the MSP turns
  // on customerAdminsNotified for their org (spec 2026-10-15 §6, W5). Same mail
  // as staff.connection_health_digest, but customer-facing, so it rides the
  // partner's stream. Send site: services/connectionHealth/digest.ts.
  'customer.connection_health_digest': { lane: 'partner', stream: 'general', fallbackFrom: 'partner_display_name' },
  // Trust Center gated documents (#8770 W02d): the outside requester's confirm link, grant and decline.
  // Customer-facing for the MSP, so the partner's support stream. Send site: services/trustPage/access/emails.ts.
  'trust.access_verification': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  'trust.access_granted': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
  'trust.access_denied': { lane: 'partner', stream: 'support', fallbackFrom: 'partner_display_name' },
} as const satisfies Record<string, MailPurposePolicy>;

export type MailPurpose = keyof typeof MAIL_PURPOSES;

/** The purposes whose registry entry is a partner-lane policy. */
export type PartnerLaneMailPurpose = {
  [K in MailPurpose]: (typeof MAIL_PURPOSES)[K] extends { lane: 'partner' } ? K : never;
}[MailPurpose];

export type PlatformMailPurpose = Exclude<MailPurpose, PartnerLaneMailPurpose>;

export function mailPurposePolicy(purpose: MailPurpose): MailPurposePolicy {
  // The `MailPurpose` parameter type is what makes an unclassified send a
  // compile error (G5) — but TypeScript is erased at runtime, so a caller that
  // bypasses the type (an `any`, a stale build, a deliberate `@ts-expect-error`
  // in a test) can still reach this with an unrecognized value. Fail open to
  // the platform lane rather than throwing and taking outbound mail down.
  return MAIL_PURPOSES[purpose] ?? { lane: 'platform' };
}
