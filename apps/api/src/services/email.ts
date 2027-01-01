import type { AlertOwnerKind } from '@breeze/shared';
import nodemailer, { type Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { captureException } from './sentry';
import { recordEmailSendFailure, recordEmailSendSuccess, recordResendQuotaHeaders } from './emailMetrics';
import {
  escapeHtml,
  getSupportEmail,
  renderButton,
  renderLayout,
  renderLinkRow,
} from './emailLayout';
import { defaultEmailReplyTo } from './emailReplyTo';
import { mailPurposePolicy, type MailPurpose, type PartnerLaneMailPurpose, type PlatformMailPurpose } from './emailDomains/mailPurposes';
import { platformFallbackFrom, resolveSender, type HeldReason, type SendTrigger } from './emailDomains/senderResolution';

export type { HeldReason, SendTrigger } from './emailDomains/senderResolution';
import {
  renderPartnerEmail,
  type PartnerEmailCustom,
} from './emailTemplates/renderPartnerEmail';

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType?: string;
}

/** Which transport produced a failure, and whatever structure it reported. */
export interface EmailTransportErrorFields {
  transport: 'resend' | 'smtp' | 'mailgun';
  /** HTTP status, for the two API transports. */
  statusCode?: number;
  /** Resend's own error name, e.g. `validation_error`. */
  providerErrorName?: string;
  /** nodemailer's parsed SMTP reply code. Absent when it reported `false`. */
  smtpResponseCode?: number;
  /** nodemailer's raw SMTP reply line. */
  smtpResponse?: string;
}

/**
 * A transport failure with its structure intact.
 *
 * WHY: the partner lane has to tell "the relay refused this SENDER" (fall back
 * to EMAIL_FROM, spec §8.4) from "the relay refused this MESSAGE" (throw), and
 * before this class the only evidence was a flattened string — see the `static`
 * adapter's classifier and W02 plan amendment 7.
 *
 * `message` is IDENTICAL to what this service threw before. Three live matchers
 * key on that text (services/reportNarrativeDelivery.ts:138, :145, :146), so a
 * reworded message would silently reclassify narrative-delivery failures. This
 * class adds fields; it never edits prose.
 */
export class EmailTransportError extends Error implements EmailTransportErrorFields {
  readonly transport: 'resend' | 'smtp' | 'mailgun';
  readonly statusCode?: number;
  readonly providerErrorName?: string;
  readonly smtpResponseCode?: number;
  readonly smtpResponse?: string;

  constructor(message: string, fields: EmailTransportErrorFields, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EmailTransportError';
    this.transport = fields.transport;
    this.statusCode = fields.statusCode;
    this.providerErrorName = fields.providerErrorName;
    this.smtpResponseCode = fields.smtpResponseCode;
    this.smtpResponse = fields.smtpResponse;
  }
}

/**
 * A partner-lane send that was refused rather than moved to the platform
 * sender (senderResolution.ts `HeldReason`). Nothing was sent on either lane.
 * There is no hold queue: `retryAt` is when trying again can succeed. Queue
 * and outbox senders reschedule to it within their own maximum age, and
 * synchronous routes answer with a 4xx (services/emailDomains/heldSend.ts).
 */
function missingTrigger(purpose: string): 'internal' {
  if (mailPurposePolicy(purpose as MailPurpose).lane === 'partner') {
    console.warn('[email] partner-lane send without a trigger; counted as internal', { purpose });
  }
  return 'internal';
}

export class EmailSendHeldError extends Error {
  readonly reason: HeldReason;
  readonly partnerId: string;
  readonly purpose: string;
  readonly retryAt: Date;

  constructor(fields: { reason: HeldReason; partnerId: string; purpose: string; retryAt: Date }) {
    super(
      fields.reason === 'domain_suspended'
        ? `Email not sent: partner ${fields.partnerId}'s sending domain is suspended by an administrator ` +
          `(purpose ${fields.purpose}). It was held, not sent from the platform sender.`
        : `Email not sent: partner ${fields.partnerId} reached its daily partner-lane send cap ` +
          `(purpose ${fields.purpose}). It was held, not sent from the platform sender; ` +
          'the cap resets at 00:00 UTC.',
    );
    this.name = 'EmailSendHeldError';
    this.reason = fields.reason;
    this.partnerId = fields.partnerId;
    this.purpose = fields.purpose;
    this.retryAt = fields.retryAt;
  }
}

export interface SendEmailBase {
  to: string | string[];
  cc?: string | string[];
  subject: string;
  html: string;
  text?: string;
  replyTo?: string | string[];
  // Custom RFC headers for threading + loop-prevention (Phase 4):
  // Message-ID, In-Reply-To, References, Auto-Submitted. Flat map; each
  // provider maps it natively (Resend/SMTP `headers`, Mailgun `h:` fields).
  headers?: Record<string, string>;
  attachments?: EmailAttachment[];
}

/**
 * A message whose sender has already been decided. The ONLY shape that reaches
 * a transport. `services/emailDomains/**` uses it for the `static` and `fake`
 * adapters and the test send, which hand a custom From to the platform
 * transport (plan index amendment 2).
 */
export interface RawEmailMessage extends SendEmailBase {
  from: string;
}

/**
 * Every send declares WHAT IT IS; `services/emailDomains/mailPurposes.ts`
 * decides who it is from. A partner-lane send also declares WHO CAUSED IT
 * (`trigger`, #12249): `external` for mail an outsider can make Breeze send
 * (inbound autoresponse, portal self-registration and password reset,
 * trust-page access confirmation), `internal` otherwise. It picks the daily
 * bucket; see senderResolution.ts `SendTrigger`. There is no raw `from`: an unclassified send does
 * not compile (spec G5), and a spoofed envelope address is unrepresentable.
 *
 * A partner-lane purpose MUST state its partner — `null` is allowed and means
 * "the platform sender", for call sites that cannot always resolve one. It has
 * to come from a row the call site already read or from the verified auth
 * context, never from request input (spec §8.1).
 */
export type SendEmailParams = SendEmailBase & (
  | { purpose: PlatformMailPurpose; partnerId?: never; partnerName?: never; trigger?: never }
  | { purpose: PartnerLaneMailPurpose; trigger: SendTrigger; partnerId: string | null; partnerName?: string | null }
);

export interface InvoiceEmailParams {
  invoiceNumber: string;
  partnerName: string;
  total: string;
  dueDate: string;
  portalUrl: string;
  supportEmail?: string;
  // Deposit-aware payment-request fields (optional — omitted for pre-deposit
  // callers, in which case "Amount due now" just equals the total). Wording is
  // intentionally the same for ALL invoices; there's no behavioral copy fork.
  amountDueNow?: string;
  amountPaid?: string;
  /** Optional free-text note from the sender, shown above the "View invoice" CTA. */
  message?: string;
  /** Sender-chosen subject line; falls back to the standard one. */
  subject?: string;
  /** Whether the caller is attaching the PDF — drives the "A PDF copy is attached" copy. */
  pdfAttached?: boolean;
  /** Partner's configured plain-text signature, rendered muted under the CTA. */
  signature?: string;
  /** True when the linked page can take payment (payable status + partner has
   *  Stripe connected) — flips the CTA to "View & pay invoice". */
  payEnabled?: boolean;
  /** Partner-saved template override; null/absent uses code defaults. */
  custom?: PartnerEmailCustom | null;
}

/**
 * Two audiences, each with its own text: an MSP staff account (platform lane —
 * account recovery must never depend on a partner's DNS, spec §8.2) and a
 * customer's portal login (partner lane, `support` stream). The purpose is
 * therefore a caller decision, and it drags `partnerId` with it.
 */
export type PasswordResetEmailParams = {
  to: string | string[];
  name?: string;
  resetUrl: string;
  supportEmail?: string;
} & (
  | { purpose: 'auth.password_reset' }
  | {
    purpose: 'portal.password_reset'; trigger: SendTrigger; partnerId: string | null; partnerName?: string | null;
    /** The customer whose portal it is, from the org row. */
    orgName: string | null;
    expiresInMinutes: number;
  }
);

export interface PortalInviteEmailParams {
  to: string | string[];
  inviteUrl: string;
  orgName?: string;
  inviterName?: string;
  message?: string;
  supportEmail?: string;
  /**
   * The partner that owns the org this invite belongs to — the `support`
   * stream's sender once W04 lands. Must come from a row the call site already
   * read or from the verified auth context, never from request input (§8.1).
   */
  partnerId: string | null;
  partnerName?: string;
  /** Who caused this send (#12249); picks the daily bucket. */
  trigger: SendTrigger;
  /** Partner-saved template override; null/absent uses code defaults. */
  custom?: PartnerEmailCustom | null;
  /**
   * Portal registration W4 (#11381), spec §5.5: the invitation-bound "Sign in
   * with Microsoft" link (the invite link with `&method=microsoft`), present
   * only when Microsoft is effective for the org. It becomes the primary button.
   */
  microsoftUrl?: string;
  /**
   * Portal registration W7 (#11384) D12: the invitation-bound "Sign in with
   * Google" link (the invite link with `&method=google`), present only when
   * Google is effective for the org. A primary button: the only one when
   * Microsoft is absent, the second when it is present.
   */
  googleUrl?: string;
  /**
   * Whether the org's effective policy allows password sign-in. False
   * (`sso_only`): the email never offers a password.
   */
  passwordAllowed: boolean;
}

/**
 * A decision on a portal access request (portal registration W3, #11380, OD3),
 * sent to the person who asked. Partner lane, `support` stream, like the
 * invite: `partnerId` must come from a row the call site already read or from
 * the verified auth context, never from request input (§8.1).
 */
export interface PortalAccessDecisionEmailParams {
  to: string | string[];
  orgName?: string;
  partnerId: string | null;
  partnerName?: string;
  /** Who caused this send (#12249); picks the daily bucket. */
  trigger: SendTrigger;
}

export interface PortalAccessApprovedEmailParams extends PortalAccessDecisionEmailParams {
  /** The portal sign-in page, built with `buildPortalUrl` at the call site. */
  loginUrl: string;
}

export type PortalAccessDeclinedEmailParams = PortalAccessDecisionEmailParams;

/**
 * Portal registration W6 (#11383): the two mails of the self-registration
 * flow. Partner lane, `support` stream; `partnerId` comes from the org row the
 * caller read, never from request input. There is deliberately NO `name`:
 * nothing the requester typed may appear in a mail sent to an address they
 * may not own.
 */
export interface PortalSelfRegistrationLinkEmailParams {
  to: string;
  verifyUrl: string;
  orgName: string;
  partnerId: string | null;
  partnerName: string | null;
  /** Who caused this send (#12249); picks the daily bucket. */
  trigger: SendTrigger;
}

export interface PortalSelfRegistrationExistingAccountEmailParams {
  to: string;
  loginUrl: string;
  forgotPasswordUrl: string;
  orgName: string;
  partnerId: string | null;
  partnerName: string | null;
  /** Who caused this send (#12249); picks the daily bucket. */
  trigger: SendTrigger;
}

/**
 * Portal registration W4 (#11381, plan D7): another organization proved the
 * Microsoft tenant one of this partner's orgs was linked to, so the link was
 * removed. Platform mail from Breeze to the partner's active admins; it never
 * names the organization that proved the tenant.
 */
export interface PortalEntraTenantDisplacedEmailParams {
  to: string | string[];
  partnerName: string;
  orgName: string;
  tenantId: string;
}

export type PortalDomainVerificationLostReason =
  | 'record_missing'
  | 'not_in_directory'
  | 'tenant_not_proven'
  | 'connection_missing'
  | 'stale'
  | 'displaced';

/**
 * Portal registration W5 (#11382): a customer org's domain stopped being
 * verified. Platform mail from Breeze to the partner's active admins.
 */
export interface PortalDomainVerificationLostEmailParams {
  to: string | string[];
  partnerName: string;
  orgName: string;
  domain: string;
  reason: PortalDomainVerificationLostReason;
}

/**
 * Portal registration W8 (#11385, plan D12): a directory deprovisioning run
 * was held for the MSP's approval. Platform mail from Breeze to the partner's
 * active admins. Counts only — it never names the people affected.
 */
export interface PortalDirectoryHeldEmailParams {
  to: string | string[];
  partnerName: string;
  orgName: string;
  source: 'entra' | 'google';
  /** Distinct portal accounts the held run would act on. */
  affected: number;
  /** The org's Portal tab in the dashboard, or null when no dashboard URL is configured. */
  portalTabUrl: string | null;
}

export interface VerificationEmailParams {
  to: string | string[];
  name?: string;
  verificationUrl: string;
  supportEmail?: string;
  /**
   * `auth.email_verification` for signup and resend; `auth.email_change_verify`
   * for the link sent to a NEW address during an email change. Both are
   * platform purposes — same lane, different delivery-event tag (§9.3).
   */
  purpose: 'auth.email_verification' | 'auth.email_change_verify';
}

export interface InviteEmailParams {
  to: string | string[];
  name?: string;
  inviterName?: string;
  orgName?: string;
  inviteUrl: string;
  supportEmail?: string;
  /** Owning partner's name: brands the layout footer and fills {{partner_name}}. */
  partnerName?: string;
  /** Days until the invite link expires; defaults to the invite TTL (7). */
  expiresDays?: number;
  /** Partner-saved template override; null/absent uses code defaults. */
  custom?: PartnerEmailCustom | null;
}

export interface AccountLockedEmailParams {
  to: string | string[];
  name?: string;
  // Reset link is required (not optional) — the whole point of this email is
  // to give the user a path back in if they're the legitimate owner and the
  // attacker is still firing wrong passwords every few seconds. Without a
  // reset link the user just has to wait 15 minutes hoping nobody tries
  // again, which is a bad experience and bad security.
  resetUrl: string;
  // 15 minutes in this rollout, but pass it explicitly so we can tune the
  // policy in one place (rate-limit.ts) and the email stays in sync.
  lockoutMinutes: number;
  supportEmail?: string;
}

export interface EmailChangedEmailParams {
  to: string | string[];
  name?: string | null;
  newEmail: string;
  supportEmail?: string;
  // SR2-17: true when a change was REQUESTED (a verification link was sent to
  // newEmail and the address has NOT moved yet); false/undefined keeps today's
  // "your email WAS changed" completed-change copy. Sent to the OLD address in
  // both cases so the abandoned mailbox's owner is always notified.
  pending?: boolean;
}

export interface SignupAttemptOnExistingAccountEmailParams {
  to: string | string[];
  name?: string | null;
  supportEmail?: string;
}

export type AlertSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface AlertNotificationEmailParams {
  to: string | string[];
  alertName: string;
  severity: AlertSeverity;
  summary: string;
  deviceName?: string;
  subjectName?: string;
  ownerKind?: AlertOwnerKind;
  occurredAt?: Date | string;
  dashboardUrl?: string;
  orgName?: string;
}

export interface EmailTemplate {
  subject: string;
  html: string;
  text: string;
}

type EmailProvider = 'resend' | 'smtp' | 'mailgun';
type EmailProviderSelection = EmailProvider | 'auto';

type ResendProviderConfig = {
  provider: 'resend';
  apiKey: string;
  from: string;
};

type SmtpProviderConfig = {
  provider: 'smtp';
  host: string;
  port: number;
  secure: boolean;
  /**
   * SMTP_REQUIRE_TLS — on a connection that does not start in TLS (`secure`
   * false), refuse to send unless the server offers STARTTLS and the upgrade
   * succeeds. Off by default: nodemailer then upgrades only when offered.
   */
  requireTLS: boolean;
  from: string;
  user?: string;
  pass?: string;
  /** #3905 — connection/greeting/socket deadline, ms. Never undefined. */
  timeoutMs: number;
};

type MailgunProviderConfig = {
  provider: 'mailgun';
  apiKey: string;
  domain: string;
  baseUrl: string;
  from: string;
  /** #3905 — whole-request deadline for the Mailgun API call, ms. */
  timeoutMs: number;
};

type ResolvedProviderConfig = ResendProviderConfig | SmtpProviderConfig | MailgunProviderConfig;

export class EmailService {
  private provider: EmailProvider;
  private resend: Resend | null = null;
  private smtpTransport: Transporter | null = null;
  private mailgunConfig: MailgunProviderConfig | null = null;
  private defaultFrom: string;
  /**
   * EMAIL_REPLY_TO (#3363), for platform-lane sends whose call site sets none.
   * An invalid value is ignored here (undefined) rather than failing the
   * service: the boot validator already warned about it once, and refusing to
   * send password resets over a reply address would be the worse outcome.
   */
  private defaultReplyTo: string | undefined;

  constructor() {
    const config = resolveEmailProviderConfig();
    this.provider = config.provider;
    this.defaultFrom = config.from;
    this.defaultReplyTo = defaultEmailReplyTo();

    if (config.provider === 'resend') {
      this.resend = new Resend(config.apiKey);
      return;
    }

    if (config.provider === 'mailgun') {
      this.mailgunConfig = config;
      return;
    }

    // #3905 — explicit deadlines. Without these nodemailer inherits its own
    // defaults (2min connect, 30s greeting, 10min socket), so a mail server
    // that accepts the TCP connection and then goes silent holds the send for
    // ten minutes. Quote/invoice sends are best-effort and swallow failures,
    // so an unbounded hang is strictly worse than a bounded failure: the
    // caller can record `send_email_reason` and show the "no email was
    // delivered" banner instead of leaking a worker (and, before the
    // deferred-send fix, a pooled Postgres connection and a row lock).
    //
    // All three take the same value on purpose. `socketTimeout` is an
    // INACTIVITY timeout, not a total-transfer budget, so it does not cap how
    // long a large PDF attachment may take to upload — only how long the
    // socket may stall mid-transfer.
    this.smtpTransport = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      ...(config.requireTLS ? { requireTLS: true } : {}),
      connectionTimeout: config.timeoutMs,
      greetingTimeout: config.timeoutMs,
      socketTimeout: config.timeoutMs,
      auth: config.user && config.pass
        ? {
          user: config.user,
          pass: config.pass
        }
        : undefined
    });
  }

  /**
   * Which platform transport this instance resolved to. Callers that need to
   * decide whether a real external send would occur (e.g. the sending-domains
   * `fake` provider, which must never make an external call) branch on this
   * instead of re-deriving provider selection themselves.
   */
  transportKind(): EmailProvider {
    return this.provider;
  }

  async sendEmail(params: SendEmailParams): Promise<void> {
    const { to, cc, subject, html, text, replyTo, headers, attachments } = params;

    const resolved = await resolveSender({
      purpose: params.purpose,
      partnerId: params.partnerId ?? null,
      partnerName: params.partnerName ?? null,
      // A platform purpose returns before the bucket is read. A partner-lane
      // caller that bypassed the type counts as internal (the cap still
      // applies) and is logged, since internal is the bucket an outsider must
      // never be able to spend.
      trigger: params.trigger ?? missingTrigger(params.purpose),
      defaultFrom: this.defaultFrom,
    });

    if (resolved.lane === 'held') {
      throw new EmailSendHeldError({
        reason: resolved.reason, partnerId: resolved.partnerId, purpose: params.purpose, retryAt: resolved.retryAt,
      });
    }

    if (resolved.lane === 'partner') {
      // Dynamic so a platform-lane send never loads the provider registry, the
      // Resend SDK or BullMQ — and so `email.ts -> partnerLaneSend.ts ->
      // providerRegistry.ts -> adapters/static.ts -> email.ts` is not a static
      // import cycle (plan amendment 1).
      const { sendOnPartnerLane } = await import('./emailDomains/partnerLaneSend');
      const outcome = await sendOnPartnerLane({
        message: {
          to,
          cc,
          subject,
          html,
          text,
          // Reply-To precedence (spec §8.3): the call site's replyTo, then the
          // identity's default, then none. Tickets therefore keep
          // {slug}@TICKETS_INBOUND_DOMAIN and quotes/invoices keep
          // partner.billingEmail, because those call sites set replyTo.
          replyTo: replyTo ?? resolved.replyTo ?? undefined,
          headers,
          attachments,
          from: resolved.from,
        },
        purpose: params.purpose,
        partnerId: resolved.partnerId,
        domainId: resolved.domainId,
        stream: resolved.stream,
      });
      if (outcome.delivered) return;

      // Definitively not sent (spec §8.4). Put it on the platform lane with the
      // purpose's fallback From — the exact envelope this send site produced
      // before the feature existed. Deliberately rebuilt from the ORIGINAL
      // params: no X-Breeze-Outbound, no partner tags, and the call site's own
      // Reply-To rather than the identity's, whose domain is the one that just
      // refused us (then the platform default, as on any platform-lane send).
      await this.deliverRaw({
        to,
        cc,
        subject,
        html,
        text,
        replyTo: replyTo ?? this.defaultReplyTo,
        headers,
        attachments,
        from: platformFallbackFrom(params.purpose, this.defaultFrom, params.partnerName ?? null),
      });
      return;
    }

    // Platform lane: the call site's Reply-To, then EMAIL_REPLY_TO (#3363),
    // then none. `??`, not `||`, so a call site that sets one (tickets set the
    // partner's inbound ticket address) always wins. The partner lane above
    // never takes the platform default: it sends from the partner's own
    // domain, and the default would route the partner's customers' replies to
    // the platform operator.
    await this.deliverRaw({
      to,
      cc,
      subject,
      html,
      text,
      replyTo: replyTo ?? this.defaultReplyTo,
      headers,
      attachments,
      from: resolved.from,
    });
  }

  /**
   * @internal The one raw entry point: it takes an explicit From and asks no
   * questions. Only `services/emailDomains/**` may call it (enforced by
   * `email.deliverRawScope.test.ts`) — product code calls `sendEmail` and
   * declares a purpose, or the classification G5 depends on leaks away.
   */
  async deliverRaw(message: RawEmailMessage): Promise<void> {
    // Exactly one breeze_email_send_total sample per call; the error is
    // rethrown untouched.
    try {
      await this.sendViaProvider(message);
    } catch (err) {
      recordEmailSendFailure('platform', this.provider, err instanceof EmailTransportError ? err.providerErrorName : undefined);
      throw err;
    }
    recordEmailSendSuccess('platform', this.provider);
  }

  private async sendViaProvider(message: RawEmailMessage): Promise<void> {
    const { to, cc, subject, html, text, from, replyTo, headers, attachments } = message;
    const sender = from;

    if (this.provider === 'resend') {
      if (!this.resend) {
        throw new Error('Resend transport is not initialized');
      }

      const { error, headers: responseHeaders } = await this.resend.emails.send({
        from: sender,
        to,
        cc,
        subject,
        html,
        text,
        replyTo,
        headers,
        attachments: attachments?.map((a) => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType
        }))
      });
      // Error responses carry it too, which is when it matters most.
      recordResendQuotaHeaders(responseHeaders);
      if (error) {
        // Text unchanged; the SDK's own name/statusCode now ride along so the
        // partner lane can classify without regex-matching prose.
        const detail = error as { name?: unknown; statusCode?: unknown };
        throw new EmailTransportError(`Resend error: ${error.message}`, {
          transport: 'resend',
          providerErrorName: typeof detail.name === 'string' ? detail.name : undefined,
          statusCode: typeof detail.statusCode === 'number' ? detail.statusCode : undefined,
        }, { cause: error });
      }
      return;
    }

    if (this.provider === 'mailgun') {
      if (!this.mailgunConfig) {
        throw new Error('Mailgun config is not initialized');
      }

      await sendViaMailgun(this.mailgunConfig, {
        from: sender,
        to,
        cc,
        subject,
        html,
        text,
        replyTo,
        headers,
        attachments
      });
      return;
    }

    if (!this.smtpTransport) {
      throw new Error('SMTP transport is not initialized');
    }

    // Lift Message-ID / In-Reply-To / References (case-insensitive) out of the
    // generic `headers` map into nodemailer's dedicated options. Passing a
    // `Message-ID` header AND letting nodemailer auto-generate its own would emit
    // TWO Message-Id headers; using the `messageId` option makes our anchor the
    // single canonical Message-Id so SMTP threading round-trips. The remaining
    // headers (e.g. Auto-Submitted) stay in the generic map.
    const { messageId, inReplyTo, references, rest } = liftThreadingHeaders(headers);

    try {
      await this.smtpTransport.sendMail({
        from: sender,
        to,
        cc,
        subject,
        html,
        text,
        replyTo,
        messageId,
        inReplyTo,
        references,
        headers: rest,
        attachments: attachments?.map((a) => ({
          filename: a.filename,
          content: a.content,
          contentType: a.contentType
        }))
      });
    } catch (err) {
      // nodemailer's error is the only one that already carried structure, so
      // the message is simply forwarded. `responseCode` is `false` — not
      // missing — when the reply had no leading digits, which is why this is a
      // typeof check and not a truthiness check.
      const detail = err as { responseCode?: unknown; response?: unknown } | null;
      throw new EmailTransportError(
        err instanceof Error ? err.message : String(err),
        {
          transport: 'smtp',
          smtpResponseCode: typeof detail?.responseCode === 'number' ? detail.responseCode : undefined,
          smtpResponse: typeof detail?.response === 'string' ? detail.response : undefined,
        },
        { cause: err },
      );
    }
  }

  async sendPasswordReset(params: PasswordResetEmailParams): Promise<void> {
    if (params.purpose === 'portal.password_reset') {
      const template = buildPortalPasswordResetTemplate(params);
      await this.sendEmail({
        to: params.to,
        subject: template.subject,
        html: template.html,
        text: template.text,
        purpose: 'portal.password_reset',
        trigger: params.trigger,
        partnerId: params.partnerId,
        partnerName: params.partnerName ?? null,
      });
      return;
    }
    const template = buildPasswordResetTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'auth.password_reset'
    });
  }

  async sendVerificationEmail(params: VerificationEmailParams): Promise<void> {
    const template = buildVerificationTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: params.purpose
    });
  }

  async sendInvite(params: InviteEmailParams): Promise<void> {
    const template = buildStaffInviteTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'auth.staff_invite'
    });
  }

  async sendAlertNotification(params: AlertNotificationEmailParams): Promise<void> {
    const template = buildAlertNotificationTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'staff.alert_notification'
    });
  }

  async sendAccountLocked(params: AccountLockedEmailParams): Promise<void> {
    const template = buildAccountLockedTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'auth.account_locked'
    });
  }

  async sendEmailChanged(params: EmailChangedEmailParams): Promise<void> {
    const template = buildEmailChangedTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'auth.email_changed'
    });
  }

  async sendSignupAttemptOnExistingAccount(params: SignupAttemptOnExistingAccountEmailParams): Promise<void> {
    const template = buildSignupAttemptOnExistingAccountTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'auth.signup_existing_account'
    });
  }

  async sendPortalInvite(params: PortalInviteEmailParams): Promise<void> {
    const template = buildPortalInviteTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'portal.invite',
      trigger: params.trigger,
      partnerId: params.partnerId,
      partnerName: params.partnerName ?? null,
    });
  }

  async sendPortalAccessApproved(params: PortalAccessApprovedEmailParams): Promise<void> {
    const template = buildPortalAccessApprovedTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'portal.access_request.approved',
      trigger: params.trigger,
      partnerId: params.partnerId,
      partnerName: params.partnerName ?? null,
    });
  }

  async sendPortalAccessDeclined(params: PortalAccessDeclinedEmailParams): Promise<void> {
    const template = buildPortalAccessDeclinedTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'portal.access_request.declined',
      trigger: params.trigger,
      partnerId: params.partnerId,
      partnerName: params.partnerName ?? null,
    });
  }

  async sendPortalSelfRegistrationLink(params: PortalSelfRegistrationLinkEmailParams): Promise<void> {
    const template = buildPortalSelfRegistrationLinkTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'portal.self_registration.verify',
      trigger: params.trigger,
      partnerId: params.partnerId,
      partnerName: params.partnerName,
    });
  }

  async sendPortalSelfRegistrationExistingAccount(params: PortalSelfRegistrationExistingAccountEmailParams): Promise<void> {
    const template = buildPortalSelfRegistrationExistingAccountTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'portal.self_registration.existing_account',
      trigger: params.trigger,
      partnerId: params.partnerId,
      partnerName: params.partnerName,
    });
  }

  async sendPortalEntraTenantDisplaced(params: PortalEntraTenantDisplacedEmailParams): Promise<void> {
    const template = buildPortalEntraTenantDisplacedTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'partner.portal_entra_tenant.displaced',
    });
  }

  async sendPortalDomainVerificationLost(params: PortalDomainVerificationLostEmailParams): Promise<void> {
    const template = buildPortalDomainVerificationLostTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'partner.portal_domain_verification.lost',
    });
  }

  async sendPortalDirectoryHeld(params: PortalDirectoryHeldEmailParams): Promise<void> {
    const template = buildPortalDirectoryHeldTemplate(params);
    await this.sendEmail({
      to: params.to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      purpose: 'partner.portal_directory.held',
    });
  }
}

let cachedService: EmailService | null = null;
let emailServiceAvailable: boolean | null = null;

/**
 * Get the email service instance.
 * Returns null if email is not configured.
 * This allows graceful degradation - callers should handle null appropriately.
 */
export function getEmailService(): EmailService | null {
  // Check if we've already determined availability
  if (emailServiceAvailable === false) {
    return null;
  }

  if (!cachedService) {
    try {
      cachedService = new EmailService();
      emailServiceAvailable = true;
    } catch (err) {
      emailServiceAvailable = false;
      const reason = err instanceof Error ? err.message : 'unknown error';
      console.warn(`Email service not configured: ${reason}`);
      // A malformed VALUE is an incident: the verdict is cached for the life of
      // the process, so every outbound email in the product stops until someone
      // restarts with a corrected env. An UNSET var is the supported
      // self-hosted-without-email state and stays log-only. See
      // EmailConfigValueError.
      if (err instanceof EmailConfigValueError) captureException(err);
      return null;
    }
  }

  return cachedService;
}

/**
 * An email env var whose VALUE is malformed — as opposed to email simply not
 * being configured, which is a supported self-hosted state.
 *
 * The distinction matters because `getEmailService` collapses every config
 * failure into "email is not configured" + a `console.warn`, then caches that
 * verdict for the life of the process. For an operator who never set email up
 * that is correct and silent by design. For an operator who typed
 * `SMTP_TIMEOUT_MS=30s` it means ALL outbound mail — password resets,
 * verification, invites, quotes, invoices, alerts — stops until someone
 * notices, with nothing but a log line to notice. Only this class is reported
 * to Sentry (#3905 review): a typo is an incident, an unset var is not.
 */
class EmailConfigValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmailConfigValueError';
  }
}

function getEnvString(name: string): string | undefined {
  const value = process.env[name];
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseEmailProviderSelection(): EmailProviderSelection {
  const raw = (process.env.EMAIL_PROVIDER ?? 'auto').trim().toLowerCase();

  if (raw === 'auto' || raw === 'resend' || raw === 'smtp' || raw === 'mailgun') {
    return raw;
  }

  throw new EmailConfigValueError(`EMAIL_PROVIDER must be one of: auto, resend, smtp, mailgun (received "${raw}")`);
}

function parseSmtpPort(): number {
  const raw = getEnvString('SMTP_PORT');
  if (!raw) {
    return 587;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new EmailConfigValueError(`SMTP_PORT must be an integer between 1 and 65535 (received "${raw}")`);
  }

  return parsed;
}

/**
 * #3905 — parse a transport deadline in milliseconds.
 *
 * Deliberately THROWS on a malformed value rather than falling back to the
 * default. `resolveEmailProviderConfig` is called from `getEmailService`,
 * which turns a config error into a null service + a startup warning — so a
 * typo surfaces as "email is not configured", not as a transport that is
 * silently unbounded again. Silently defaulting is how an operator who typed
 * `SMTP_TIMEOUT_MS=30s` ends up back at the ten-minute nodemailer default with
 * no signal that their setting was ignored.
 *
 * Range: 1s-10min. Below a second no real mail server completes a handshake;
 * above ten minutes the bound stops being one.
 */
function parseTransportTimeoutMs(name: string, defaultMs: number): number {
  const raw = getEnvString(name);
  if (!raw) {
    return defaultMs;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || String(parsed) !== raw || parsed < 1000 || parsed > 600_000) {
    throw new EmailConfigValueError(`${name} must be an integer between 1000 and 600000 milliseconds (received "${raw}")`);
  }

  return parsed;
}

/** SMTP connection/greeting/socket deadline. 30s is generous for a handshake
 *  and, being an inactivity timeout, does not cap a slow attachment upload. */
const DEFAULT_SMTP_TIMEOUT_MS = 30_000;

/** Mailgun whole-request deadline. Larger than the SMTP one because
 *  `AbortSignal.timeout` bounds the ENTIRE request including the multipart
 *  attachment upload, not just an idle socket — a multi-MB proposal PDF on a
 *  slow uplink must still be able to finish. */
const DEFAULT_MAILGUN_TIMEOUT_MS = 120_000;

function parseSmtpSecure(): boolean {
  const raw = getEnvString('SMTP_SECURE');
  if (!raw) {
    return false;
  }

  const normalized = raw.toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false;
  }

  throw new EmailConfigValueError(`SMTP_SECURE must be a boolean value (received "${raw}")`);
}

/**
 * SMTP_REQUIRE_TLS. Unset is false (opportunistic STARTTLS, the long-standing
 * default). An unrecognised value is rejected like SMTP_SECURE: a typo in a
 * setting meant to require encryption must not quietly send in the clear.
 */
function parseSmtpRequireTls(): boolean {
  const raw = getEnvString('SMTP_REQUIRE_TLS');
  if (!raw) {
    return false;
  }

  const normalized = raw.toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false;
  }

  throw new EmailConfigValueError(`SMTP_REQUIRE_TLS must be a boolean value (received "${raw}")`);
}

function resolveResendConfig(resendApiKey: string | undefined, emailFrom: string | undefined): ResendProviderConfig {
  if (!resendApiKey) {
    throw new Error('RESEND_API_KEY is not set');
  }
  if (!emailFrom) {
    throw new Error('EMAIL_FROM is not set');
  }

  return {
    provider: 'resend',
    apiKey: resendApiKey,
    from: emailFrom
  };
}

function resolveSmtpConfig(
  smtpHost: string | undefined,
  smtpFrom: string | undefined,
  smtpUser: string | undefined,
  smtpPass: string | undefined
): SmtpProviderConfig {
  if (!smtpHost) {
    throw new Error('SMTP_HOST is not set');
  }
  if (!smtpFrom) {
    throw new Error('SMTP_FROM (or EMAIL_FROM fallback) is not set');
  }
  if ((smtpUser && !smtpPass) || (!smtpUser && smtpPass)) {
    throw new Error('SMTP_USER and SMTP_PASS must either both be set or both be omitted');
  }

  return {
    provider: 'smtp',
    host: smtpHost,
    port: parseSmtpPort(),
    secure: parseSmtpSecure(),
    requireTLS: parseSmtpRequireTls(),
    from: smtpFrom,
    user: smtpUser,
    pass: smtpPass,
    timeoutMs: parseTransportTimeoutMs('SMTP_TIMEOUT_MS', DEFAULT_SMTP_TIMEOUT_MS)
  };
}

function resolveMailgunConfig(
  mailgunApiKey: string | undefined,
  mailgunDomain: string | undefined,
  mailgunBaseUrl: string | undefined,
  mailgunFrom: string | undefined
): MailgunProviderConfig {
  if (!mailgunApiKey) {
    throw new Error('MAILGUN_API_KEY is not set');
  }
  if (!mailgunDomain) {
    throw new Error('MAILGUN_DOMAIN is not set');
  }
  if (!mailgunFrom) {
    throw new Error('MAILGUN_FROM (or EMAIL_FROM fallback) is not set');
  }

  return {
    provider: 'mailgun',
    apiKey: mailgunApiKey,
    domain: mailgunDomain,
    baseUrl: normalizeBaseUrl(mailgunBaseUrl ?? 'https://api.mailgun.net'),
    from: mailgunFrom,
    timeoutMs: parseTransportTimeoutMs('MAILGUN_TIMEOUT_MS', DEFAULT_MAILGUN_TIMEOUT_MS)
  };
}

// Exported for the System page drift test (system/connections/customStatus.drift.test.ts),
// which checks emailStatus against this resolver. Not for other callers.
export function resolveEmailProviderConfig(): ResolvedProviderConfig {
  const selection = parseEmailProviderSelection();
  const resendApiKey = getEnvString('RESEND_API_KEY');
  const emailFrom = getEnvString('EMAIL_FROM');
  const smtpHost = getEnvString('SMTP_HOST');
  const smtpFrom = getEnvString('SMTP_FROM') ?? emailFrom;
  const smtpUser = getEnvString('SMTP_USER');
  const smtpPass = process.env.SMTP_PASS && process.env.SMTP_PASS.length > 0
    ? process.env.SMTP_PASS
    : undefined;
  const mailgunApiKey = getEnvString('MAILGUN_API_KEY');
  const mailgunDomain = getEnvString('MAILGUN_DOMAIN');
  const mailgunBaseUrl = getEnvString('MAILGUN_BASE_URL');
  const mailgunFrom = getEnvString('MAILGUN_FROM') ?? emailFrom;

  if (selection === 'resend') {
    return resolveResendConfig(resendApiKey, emailFrom);
  }

  if (selection === 'smtp') {
    return resolveSmtpConfig(smtpHost, smtpFrom, smtpUser, smtpPass);
  }

  if (selection === 'mailgun') {
    return resolveMailgunConfig(mailgunApiKey, mailgunDomain, mailgunBaseUrl, mailgunFrom);
  }

  if (resendApiKey && emailFrom) {
    return resolveResendConfig(resendApiKey, emailFrom);
  }

  if (smtpHost && smtpFrom) {
    return resolveSmtpConfig(smtpHost, smtpFrom, smtpUser, smtpPass);
  }

  if (mailgunApiKey && mailgunDomain && mailgunFrom) {
    return resolveMailgunConfig(mailgunApiKey, mailgunDomain, mailgunBaseUrl, mailgunFrom);
  }

  throw new Error(
    'Set EMAIL_PROVIDER=resend with RESEND_API_KEY and EMAIL_FROM, EMAIL_PROVIDER=smtp with SMTP_HOST and SMTP_FROM, or EMAIL_PROVIDER=mailgun with MAILGUN_API_KEY and MAILGUN_DOMAIN (EMAIL_FROM/MAILGUN_FROM required)'
  );
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/**
 * Split the threading headers (Message-ID / In-Reply-To / References) — matched
 * case-insensitively — out of the generic `headers` map so they can be passed via
 * nodemailer's dedicated `messageId` / `inReplyTo` / `references` options. This
 * prevents a duplicate Message-Id (nodemailer auto-generates one when the option
 * is absent, so passing it ALSO in `headers` would emit two). The `rest` map
 * carries everything else (e.g. Auto-Submitted) unchanged.
 */
function liftThreadingHeaders(headers: Record<string, string> | undefined): {
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  rest: Record<string, string> | undefined;
} {
  if (!headers) return { rest: undefined };
  let messageId: string | undefined;
  let inReplyTo: string | undefined;
  let references: string | undefined;
  const rest: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    switch (name.toLowerCase()) {
      case 'message-id':
        messageId = value;
        break;
      case 'in-reply-to':
        inReplyTo = value;
        break;
      case 'references':
        references = value;
        break;
      default:
        rest[name] = value;
    }
  }
  return {
    messageId,
    inReplyTo,
    references,
    rest: Object.keys(rest).length > 0 ? rest : undefined,
  };
}

function buildMailgunEndpoint(config: MailgunProviderConfig): string {
  return `${config.baseUrl}/v3/${encodeURIComponent(config.domain)}/messages`;
}

/**
 * #3905 — the Mailgun POST with its deadline translated.
 *
 * An aborted `fetch` rejects with a bare `TimeoutError: The operation was
 * aborted due to timeout`, which names neither the transport nor the budget
 * that expired. Callers persist the failure as an opaque `send_failed` reason
 * and an operator then has to guess whether Mailgun was down, slow, or simply
 * bounded too tightly — so re-throw with both facts attached, preserving the
 * original as `cause`. Non-timeout failures (DNS, TLS, connection refused)
 * pass through untouched: they already carry a usable message.
 */
async function mailgunFetch(config: MailgunProviderConfig, init: RequestInit): Promise<Response> {
  try {
    return await fetch(buildMailgunEndpoint(config), init);
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new Error(`Mailgun request timed out after ${config.timeoutMs}ms`, { cause: err });
    }
    throw err;
  }
}

async function sendViaMailgun(
  config: MailgunProviderConfig,
  params: RawEmailMessage
): Promise<void> {
  const authToken = Buffer.from(`api:${config.apiKey}`).toString('base64');
  const recipients = Array.isArray(params.to) ? params.to : [params.to];
  const ccs = params.cc ? (Array.isArray(params.cc) ? params.cc : [params.cc]) : [];
  const replyTos = params.replyTo
    ? (Array.isArray(params.replyTo) ? params.replyTo : [params.replyTo])
    : [];

  // #3905 — a whole-request deadline. Both fetches previously passed no
  // AbortSignal, so a Mailgun endpoint that accepted the connection and then
  // stalled had NO client-side bound at all. `AbortSignal.timeout` is created
  // per send (not shared) because its clock starts at construction.
  const signal = AbortSignal.timeout(config.timeoutMs);

  // Attachments require multipart/form-data; otherwise keep the simpler
  // urlencoded body (matches the long-standing contract + the email.test.ts
  // assertions). fetch sets the multipart Content-Type/boundary automatically.
  let response: Response;
  if (params.attachments && params.attachments.length > 0) {
    const body = new FormData();
    body.set('from', params.from);
    body.set('subject', params.subject);
    for (const recipient of recipients) body.append('to', recipient);
    for (const cc of ccs) body.append('cc', cc);
    if (params.text) body.set('text', params.text);
    body.set('html', params.html);
    for (const replyTo of replyTos) body.append('h:Reply-To', replyTo);
    if (params.headers) {
      for (const [name, value] of Object.entries(params.headers)) {
        if (name.toLowerCase() === 'reply-to') continue;
        body.set(`h:${name}`, value);
      }
    }
    for (const attachment of params.attachments) {
      const blob = new Blob([new Uint8Array(attachment.content)], {
        type: attachment.contentType ?? 'application/octet-stream'
      });
      body.append('attachment', blob, attachment.filename);
    }
    response = await mailgunFetch(config, {
      method: 'POST',
      headers: { Authorization: `Basic ${authToken}` },
      body,
      signal
    });
  } else {
    const body = new URLSearchParams();
    body.set('from', params.from);
    body.set('subject', params.subject);
    for (const recipient of recipients) body.append('to', recipient);
    for (const cc of ccs) body.append('cc', cc);
    if (params.text) body.set('text', params.text);
    body.set('html', params.html);
    for (const replyTo of replyTos) body.append('h:Reply-To', replyTo);
    if (params.headers) {
      for (const [name, value] of Object.entries(params.headers)) {
        if (name.toLowerCase() === 'reply-to') continue;
        body.set(`h:${name}`, value);
      }
    }
    response = await mailgunFetch(config, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authToken}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString(),
      signal
    });
  }

  if (!response.ok) {
    const message = await response.text().catch(() => '');
    const details = message ? `: ${message}` : '';
    // `Mailgun API error (<status>)<details>` is matched verbatim by
    // services/reportNarrativeDelivery.ts:145-146. Only the shape changes.
    throw new EmailTransportError(`Mailgun API error (${response.status})${details}`, {
      transport: 'mailgun',
      statusCode: response.status,
    });
  }
}

export const BODY_PARA = 'margin: 0 0 12px; font-size: 15px; line-height: 1.55; color: #1f2937;';
export const MUTED_PARA = 'margin: 12px 0 0; font-size: 13px; line-height: 1.55; color: #6b7280;';

export function supportFooter(explicit: string | undefined, prefix: string): string | undefined {
  const support = getSupportEmail(explicit);
  return support ? `${prefix} ${support}.` : undefined;
}

function buildPasswordResetTemplate(params: PasswordResetEmailParams): EmailTemplate {
  const name = params.name?.trim() || 'there';
  const subject = 'Reset your Breeze password';
  const preheader = 'Use the link below to set a new Breeze password.';
  const body = `
      <p style="${BODY_PARA}">Hi ${escapeHtml(name)},</p>
      <p style="${BODY_PARA}">A password reset was requested for your Breeze account. Use the button below to set a new one.</p>
      ${renderButton('Reset password', params.resetUrl)}
      <p style="${MUTED_PARA}">If you did not request this, you can safely ignore this email.</p>
  `;
  const html = renderLayout({
    title: subject,
    preheader,
    heading: 'Reset your password',
    body,
    footer: supportFooter(params.supportEmail, 'Need help? Contact'),
  });

  const support = getSupportEmail(params.supportEmail);
  const text = [
    `Hi ${name},`,
    'A password reset was requested for your Breeze account.',
    `Reset your password: ${params.resetUrl}`,
    'If you did not request this, you can safely ignore this email.',
    support ? `Need help? Contact ${support}.` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject, html, text };
}

function durationText(minutes: number): string {
  const [n, unit] = minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/**
 * The password mail of a customer's portal login. The customer knows the portal
 * and their service company, not Breeze, so neither Breeze nor the platform's
 * support address may appear in it.
 */
function buildPortalPasswordResetTemplate(
  params: Extract<PasswordResetEmailParams, { purpose: 'portal.password_reset' }>,
): EmailTemplate {
  const orgName = params.orgName?.replace(/\s+/g, ' ').trim();
  const partnerName = params.partnerName?.trim();
  const subject = `Reset your password for ${orgName ? `${orgName}'s portal` : 'your customer portal'}`;
  const portal = `${orgName ? `${orgName}'s` : 'your'} customer portal${partnerName ? `, provided by ${partnerName}` : ''}`;
  const lead = `Someone, hopefully you, asked for a new password for ${portal}. Choose a new password within ${durationText(params.expiresInMinutes)}:`;
  const expired = "If the link has expired, ask for a new one on the portal's sign-in page.";
  const ignore = "If you didn't ask for this, ignore this email. Your password stays as it is.";
  const html = renderLayout({
    title: subject,
    preheader: lead,
    heading: 'Choose a new password',
    body: `
      <p style="${BODY_PARA}">${escapeHtml(lead)}</p>
      ${renderButton('Choose a new password', params.resetUrl)}
      <p style="${MUTED_PARA}">${escapeHtml(expired)}</p>
      <p style="${MUTED_PARA}">${escapeHtml(ignore)}</p>
    `,
    brandName: partnerName || 'Customer portal',
  });
  const text = [lead, `Choose a new password: ${params.resetUrl}`, expired, ignore].join('\n');
  return { subject, html, text };
}

/**
 * The portal invite. Which sign-in methods it offers follows the org's
 * effective policy (W4 #11381, spec §5.5; W7 #11384 D12):
 *  - password only (no SSO method): unchanged — one "Set your password" button;
 *  - one SSO method and password: "Sign in with Microsoft" or "Sign in with
 *    Google" is the button, and "Or set a password" a secondary link;
 *  - both SSO methods: two primary buttons, Microsoft then Google, then the
 *    password link when allowed;
 *  - `sso_only`: the SSO button(s) only; no password line, link or wording.
 * The subject never changes. A partner's custom button label was written for
 * the password button, so it never relabels an SSO one.
 */
export function buildPortalInviteTemplate(params: Omit<PortalInviteEmailParams, 'trigger'>): EmailTemplate {
  const orgName = params.orgName?.trim();
  const inviter = params.inviterName?.trim();
  const customMessage = params.message?.trim();
  const messageBlock = customMessage
    ? `<p style="${BODY_PARA}">${escapeHtml(customMessage)}</p>`
    : '';
  const custom = params.custom ?? null;
  // The SSO buttons, in display order (an empty URL is absent).
  const ssoButtons = [
    params.microsoftUrl ? { url: params.microsoftUrl, label: 'Sign in with Microsoft', provider: 'Microsoft' } : null,
    params.googleUrl ? { url: params.googleUrl, label: 'Sign in with Google', provider: 'Google' } : null,
  ].filter((b): b is { url: string; label: string; provider: string } => b !== null);
  const [firstSso, ...moreSso] = ssoButtons;
  const passwordOnly = !firstSso && params.passwordAllowed;
  // No password and no SSO URL (a caller that offers neither): the plain
  // invite link; its page offers what the org allows.
  const primary = firstSso
    ? {
      url: firstSso.url,
      label: firstSso.label,
      preheader: `Sign in with ${ssoButtons.map((b) => b.provider).join(' or ')} to access your support portal.`,
    }
    : passwordOnly
      ? { url: params.inviteUrl, label: undefined, preheader: 'Set your password to access your support portal.' }
      : { url: params.inviteUrl, label: 'Accept your invite', preheader: 'Accept your invite to access your support portal.' };
  const passwordSecondary = Boolean(firstSso) && params.passwordAllowed;
  const rendered = renderPartnerEmail({
    id: 'portal_invite',
    custom: !passwordOnly && custom ? { ...custom, buttonLabel: null } : custom,
    vars: {
      requester_name: inviter ?? '',
      partner_name: params.partnerName ?? '',
      // A custom body's `{{invite_url}}` is the link that works for this invitee.
      invite_url: params.passwordAllowed ? params.inviteUrl : primary.url,
      org_name: orgName ?? '',
    },
    ctaUrl: primary.url,
    ctaLabel: primary.label,
    ...(moreSso.length > 0 ? { extraCtas: moreSso.map(({ label, url }) => ({ label, url })) } : {}),
    footer: supportFooter(params.supportEmail, 'Need help? Contact'),
    preheader: primary.preheader,
    bodyBeforeCta: messageBlock,
    bodyAfterCta: passwordSecondary ? renderLinkRow([{ label: 'Or set a password', url: params.inviteUrl }]) : '',
  });
  const support = getSupportEmail(params.supportEmail);
  const actionLines = firstSso
    ? [...ssoButtons.map((b) => `${b.label}: ${b.url}`), passwordSecondary ? `Or set a password: ${params.inviteUrl}` : null]
    : [passwordOnly ? `Set your password: ${params.inviteUrl}` : `Accept your invite: ${params.inviteUrl}`];
  const text = [
    orgName ? `You're invited to the ${orgName} support portal.` : `You're invited to your support portal.`,
    customMessage || null,
    ...actionLines,
    'This invite link expires in 7 days.',
    support ? `Need help? Contact ${support}.` : null
  ].filter(Boolean).join('\n');
  return { subject: rendered.subject, html: rendered.html, text };
}

/**
 * Portal access request approved (W3 #11380, OD3): an SSO-origin or add-in
 * request now has browser access. One button to the portal sign-in page. No
 * support footer: the platform support address is not the customer's IT
 * provider.
 */
export function buildPortalAccessApprovedTemplate(params: Omit<PortalAccessApprovedEmailParams, 'trigger'>): EmailTemplate {
  const orgName = params.orgName?.trim();
  const subject = orgName ? `You can now sign in to the ${orgName} portal` : 'You can now sign in to your portal';
  const lead = orgName
    ? `Your request for access to the ${orgName} portal was approved.`
    : 'Your request for portal access was approved.';
  const html = renderLayout({
    title: subject,
    preheader: lead,
    heading: 'You can now sign in',
    body: `
      <p style="${BODY_PARA}">${escapeHtml(lead)}</p>
      ${renderButton('Sign in', params.loginUrl)}
    `,
    brandName: params.partnerName?.trim() || undefined,
  });
  const text = [lead, `Sign in: ${params.loginUrl}`].join('\n');
  return { subject, html, text };
}

/**
 * Self-registration verify link (W6 #11383): the only copy that proves the
 * address is the requester's. No requester-typed text; `orgName` comes from
 * the org row.
 */
export function buildPortalSelfRegistrationLinkTemplate(params: Omit<PortalSelfRegistrationLinkEmailParams, 'trigger'>): EmailTemplate {
  const orgName = params.orgName.trim();
  const subject = `Confirm your request for access to ${orgName}'s portal`;
  const lead = `Someone, hopefully you, asked for access to ${orgName}'s customer portal with this address. Confirm within 30 minutes:`;
  const ignore = "If you didn't ask for this, ignore this email.";
  const html = renderLayout({
    title: subject,
    preheader: lead,
    heading: 'Confirm your request',
    body: `
      <p style="${BODY_PARA}">${escapeHtml(lead)}</p>
      ${renderButton('Confirm my request', params.verifyUrl)}
      <p style="${BODY_PARA}">${escapeHtml(ignore)}</p>
    `,
    brandName: params.partnerName?.trim() || undefined,
  });
  const text = [lead, `Confirm my request: ${params.verifyUrl}`, ignore].join('\n');
  return { subject, html, text };
}

/** Self-registration for an address that already has a portal account (W6 #11383). */
export function buildPortalSelfRegistrationExistingAccountTemplate(params: Omit<PortalSelfRegistrationExistingAccountEmailParams, 'trigger'>): EmailTemplate {
  const orgName = params.orgName.trim();
  const subject = `You already have an account for ${orgName}'s portal`;
  const lead = `You already have an account for ${orgName}'s customer portal. Sign in, or reset your password if you have forgotten it. If you can't sign in, contact your IT provider.`;
  const html = renderLayout({
    title: subject,
    preheader: lead,
    heading: 'You already have an account',
    body: `
      <p style="${BODY_PARA}">${escapeHtml(lead)}</p>
      ${renderButton('Sign in', params.loginUrl)}
      ${renderLinkRow([{ label: 'Reset your password', url: params.forgotPasswordUrl }])}
    `,
    brandName: params.partnerName?.trim() || undefined,
  });
  const text = [lead, `Sign in: ${params.loginUrl}`, `Reset your password: ${params.forgotPasswordUrl}`].join('\n');
  return { subject, html, text };
}

/** Portal access request declined (W3 #11380, spec §5.10): neutral, no link. */
export function buildPortalAccessDeclinedTemplate(params: Omit<PortalAccessDeclinedEmailParams, 'trigger'>): EmailTemplate {
  const orgName = params.orgName?.trim();
  const subject = 'Your portal access request';
  const copy = orgName
    ? `Your request for access to the ${orgName} portal was not approved. If you think this is a mistake, contact your IT provider.`
    : 'Your request for portal access was not approved. If you think this is a mistake, contact your IT provider.';
  const html = renderLayout({
    title: subject,
    preheader: 'An update on your portal access request.',
    heading: subject,
    body: `<p style="${BODY_PARA}">${escapeHtml(copy)}</p>`,
    brandName: params.partnerName?.trim() || undefined,
  });
  return { subject, html, text: copy };
}

/**
 * Microsoft tenant link removed (portal registration W4 #11381, plan D7): sent
 * after commit to the displaced partner's active admins. A notice, not a call
 * to action: no link, and the org that proved the tenant is never named.
 * Breeze-branded (platform mail to MSP staff), same idiom as
 * partnerTrustPartnerMail.ts.
 */
export function buildPortalEntraTenantDisplacedTemplate(params: PortalEntraTenantDisplacedEmailParams): EmailTemplate {
  const orgName = params.orgName.trim();
  const subject = `Microsoft tenant link removed from ${orgName}`;
  const lead = `${orgName} was linked to the Microsoft tenant ${params.tenantId}. An administrator of that tenant proved it for another organization in Breeze, so the link was removed from ${orgName}.`;
  const impact = `Microsoft sign-in to the ${orgName} portal and Breeze AI for Office no longer work for that tenant, and people signed in through it were signed out.`;
  const next = "If you didn't expect this, contact the tenant's administrator.";
  const why = `You're receiving this because you administer ${params.partnerName} in Breeze.`;
  const html = renderLayout({
    title: subject,
    preheader: `The Microsoft tenant link was removed from ${orgName}.`,
    heading: 'Microsoft tenant link removed',
    body: `
      <p style="${BODY_PARA}">${escapeHtml(lead)}</p>
      <p style="${BODY_PARA}">${escapeHtml(impact)}</p>
      <p style="${BODY_PARA}">${escapeHtml(next)}</p>
      <p style="${MUTED_PARA}">${escapeHtml(why)}</p>
    `,
    footer: supportFooter(undefined, 'Need help? Contact'),
  });
  const text = [lead, impact, next, why].join('\n');
  return { subject, html, text };
}

const PORTAL_DOMAIN_LOST_REASON_TEXT: Record<PortalDomainVerificationLostReason, string> = {
  record_missing: 'the DNS verification record was not found on two consecutive daily checks',
  not_in_directory: "the domain is no longer a verified domain in the customer's Microsoft 365 or Google Workspace directory",
  tenant_not_proven: "the organization's Microsoft Entra tenant is no longer proven",
  connection_missing: 'the Microsoft 365 or Google Workspace connection used to verify it was removed',
  stale: 'it could not be re-checked for 7 days',
  displaced: "another organization proved control of the domain while this organization's evidence no longer checked out",
};

/**
 * Domain verification lost (portal registration W5 #11382): sent to the
 * partner's active admins when a customer org's domain stops being verified.
 * A notice with no link. Breeze-branded platform mail, same idiom as
 * buildPortalEntraTenantDisplacedTemplate.
 */
export function buildPortalDomainVerificationLostTemplate(params: PortalDomainVerificationLostEmailParams): EmailTemplate {
  const orgName = params.orgName.trim();
  const domain = params.domain.trim();
  const subject = `Domain verification lost: ${domain}`;
  const lead = `${domain} is no longer verified for ${orgName}, because ${PORTAL_DOMAIN_LOST_REASON_TEXT[params.reason]}.`;
  const impact = `Portal self-registration and Google sign-in for ${domain} stop until it is verified again under Organization › Domains.`;
  const why = `You're receiving this because you administer ${params.partnerName} in Breeze.`;
  const html = renderLayout({
    title: subject,
    preheader: `${domain} is no longer verified for ${orgName}.`,
    heading: 'Domain verification lost',
    body: `
      <p style="${BODY_PARA}">${escapeHtml(lead)}</p>
      <p style="${BODY_PARA}">${escapeHtml(impact)}</p>
      <p style="${MUTED_PARA}">${escapeHtml(why)}</p>
    `,
    footer: supportFooter(undefined, 'Need help? Contact'),
  });
  const text = [lead, impact, why].join('\n');
  return { subject, html, text };
}

const PORTAL_DIRECTORY_NAME: Record<PortalDirectoryHeldEmailParams['source'], string> = {
  entra: 'Microsoft Entra',
  google: 'Google Workspace',
};

/**
 * Directory deprovisioning run held (portal registration W8 #11385, plan
 * D8a/D12): sent once per held run, after commit, to the partner's active
 * admins. Names the org, the directory and the count, and links to the org's
 * Portal tab — never the people (the panel lists them to an authorized MSP
 * user). Breeze-branded platform mail, same idiom as
 * buildPortalDomainVerificationLostTemplate.
 */
export function buildPortalDirectoryHeldTemplate(params: PortalDirectoryHeldEmailParams): EmailTemplate {
  const orgName = params.orgName.trim();
  const directory = PORTAL_DIRECTORY_NAME[params.source];
  const accounts = `${params.affected} portal account${params.affected === 1 ? '' : 's'}`;
  const subject = `Portal sign-ins held for your review: ${orgName}`;
  const lead = `${orgName}'s ${directory} directory reports ${accounts} whose people were disabled or removed there. Breeze has held these sign-in changes for your review instead of applying them.`;
  const impact = 'Until your team applies or dismisses them, those people can still sign in to the customer portal.';
  const where = params.portalTabUrl
    ? 'Review them on the organization\'s Portal tab.'
    : `Review them under Settings › Organizations › ${orgName} › Portal.`;
  const why = `You're receiving this because you administer ${params.partnerName} in Breeze.`;
  const html = renderLayout({
    title: subject,
    preheader: `${accounts} held for your review in ${orgName}.`,
    heading: 'Portal sign-ins held for your review',
    body: `
      <p style="${BODY_PARA}">${escapeHtml(lead)}</p>
      <p style="${BODY_PARA}">${escapeHtml(impact)}</p>
      <p style="${BODY_PARA}">${escapeHtml(where)}</p>
      ${params.portalTabUrl ? renderButton('Review held changes', params.portalTabUrl) : ''}
      <p style="${MUTED_PARA}">${escapeHtml(why)}</p>
    `,
    footer: supportFooter(undefined, 'Need help? Contact'),
  });
  const text = [lead, impact, where, params.portalTabUrl ? `Review held changes: ${params.portalTabUrl}` : null, why]
    .filter((line): line is string => line !== null)
    .join('\n');
  return { subject, html, text };
}

function buildVerificationTemplate(params: VerificationEmailParams): EmailTemplate {
  const name = params.name?.trim() || 'there';
  const subject = 'Verify your email for Breeze RMM';
  const preheader = 'Confirm your email address to finish setting up Breeze.';
  const body = `
      <p style="${BODY_PARA}">Hi ${escapeHtml(name)},</p>
      <p style="${BODY_PARA}">Welcome to Breeze. Please confirm your email address so we can finish setting up your account.</p>
      ${renderButton('Verify email', params.verificationUrl)}
      <p style="${MUTED_PARA}">This link expires in 24 hours. If you did not sign up for Breeze, you can safely ignore this email.</p>
  `;
  const html = renderLayout({
    title: subject,
    preheader,
    heading: 'Verify your email',
    body,
    footer: supportFooter(params.supportEmail, 'Need help? Contact'),
  });

  const support = getSupportEmail(params.supportEmail);
  const text = [
    `Hi ${name},`,
    'Welcome to Breeze. Please confirm your email address so we can finish setting up your account.',
    `Verify your email: ${params.verificationUrl}`,
    'This link expires in 24 hours. If you did not sign up for Breeze, you can safely ignore this email.',
    support ? `Need help? Contact ${support}.` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject, html, text };
}

// SR2-21 (Q5 option b): a signup was attempted against an address that ALREADY
// has an account. The existing holder is notified — but is deliberately NOT sent
// the signup/verification link (that would let an attacker drive a verification
// flow against someone else's mailbox). No token, no button: just "you already
// have an account, sign in".
function buildSignupAttemptOnExistingAccountTemplate(
  params: SignupAttemptOnExistingAccountEmailParams,
): EmailTemplate {
  const name = params.name?.trim() || 'there';
  const subject = 'A Breeze sign-up was attempted with your email';
  const preheader = 'You already have a Breeze account — no new account was created.';
  const body = `
      <p style="${BODY_PARA}">Hi ${escapeHtml(name)},</p>
      <p style="${BODY_PARA}">Someone tried to create a Breeze account with this address. You already have one — sign in, or reset your password if you've forgotten it.</p>
      <p style="${MUTED_PARA}">No new account was created and no action is required. If this wasn't you, you can safely ignore this email.</p>
  `;
  const html = renderLayout({
    title: subject,
    preheader,
    heading: 'You already have a Breeze account',
    body,
    footer: supportFooter(params.supportEmail, 'Need help? Contact'),
  });

  const support = getSupportEmail(params.supportEmail);
  const text = [
    `Hi ${name},`,
    "Someone tried to create a Breeze account with this address. You already have one — sign in, or reset your password if you've forgotten it.",
    "No new account was created and no action is required. If this wasn't you, you can safely ignore this email.",
    support ? `Need help? Contact ${support}.` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject, html, text };
}

/** Mirrors INVITE_TOKEN_TTL_SECONDS (routes/auth/schemas.ts): 7 days. */
const DEFAULT_INVITE_EXPIRES_DAYS = 7;

/**
 * Caller verification (#6354 W03) link email to the CONTACT. Names the exact
 * request and offers "This is not me"; never carries a challenge number or the
 * reverse code (those exist only on the anonymous page). Partner-supplied text
 * is escaped. Sent on the partner support stream
 * (`security.caller_verification_link`).
 */
export function buildCallerVerificationTemplate(p: {
  partnerName: string; technicianLabel: string; requestLabel: string; url: string;
}): EmailTemplate {
  const subject = 'Review a support request';
  const request = `${p.technicianLabel} from ${p.partnerName} wants to ${p.requestLabel}.`;
  const caution = `If you are not sure, hang up and call ${p.partnerName} on the number you already have.`;
  const body = `<p style="${BODY_PARA}">${escapeHtml(request)}</p>
    ${renderButton('Review request', p.url)}
    <p style="${MUTED_PARA}">The page shows the request and lets you choose “This is not me”. This link expires in 10 minutes.</p>
    <p style="${MUTED_PARA}">${escapeHtml(caution)}</p>`;
  return {
    subject,
    html: renderLayout({ title: subject, preheader: request, heading: subject, body, brandName: p.partnerName }),
    text: [request, `Review request: ${p.url}`, 'The link expires in 10 minutes.',
      'Choose “This is not me” if you did not request this.', caution].join('\n\n'),
  };
}

export function buildStaffInviteTemplate(params: InviteEmailParams): EmailTemplate {
  const name = params.name?.trim() || 'there';
  const inviter = params.inviterName?.trim() || 'A teammate';
  const orgName = params.orgName?.trim() ?? '';
  const expiresDays = params.expiresDays ?? DEFAULT_INVITE_EXPIRES_DAYS;
  const rendered = renderPartnerEmail({
    id: 'staff_invite',
    custom: params.custom ?? null,
    vars: {
      name,
      inviter_name: inviter,
      org_name: orgName,
      partner_name: params.partnerName ?? '',
      invite_url: params.inviteUrl,
      expires_days: String(expiresDays),
    },
    ctaUrl: params.inviteUrl,
    brandName: params.partnerName?.trim() || undefined,
    footer: supportFooter(params.supportEmail, 'Questions? Contact'),
    preheader: orgName
      ? `Accept your invitation to ${orgName} on Breeze.`
      : 'Accept your invitation to Breeze.',
  });

  const support = getSupportEmail(params.supportEmail);
  const text = [
    rendered.bodyText,
    support ? `Questions? Contact ${support}.` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject: rendered.subject, html: rendered.html, text };
}

export function buildInvoiceTemplate(params: InvoiceEmailParams): EmailTemplate {
  const number = params.invoiceNumber.trim();
  const dueNow = params.amountDueNow ?? params.total;
  const pdfAttached = params.pdfAttached ?? true;
  const paidLine = params.amountPaid
    ? `<p style="${MUTED_PARA}">Paid to date: ${escapeHtml(params.amountPaid)} of ${escapeHtml(params.total)}.</p>`
    : '';
  const note = params.message?.trim();
  const messageBlock = note
    ? `<p style="${BODY_PARA}">${escapeHtml(note).replace(/\r?\n/g, '<br>')}</p>`
    : '';
  const signature = params.signature?.trim();
  const signatureBlock = signature
    ? `<p style="${MUTED_PARA}">${escapeHtml(signature).replace(/\r?\n/g, '<br>')}</p>`
    : '';

  const custom = params.custom ?? null;
  const perSendSubject = params.subject?.trim() || null;
  const customHtml = custom?.html?.trim() || null;
  const rendered = renderPartnerEmail({
    id: 'invoice_send',
    custom: {
      subject: perSendSubject ?? custom?.subject ?? null,
      heading: custom?.heading ?? null,
      buttonLabel: custom?.buttonLabel ?? null,
      html: customHtml,
    },
    vars: {
      invoice_number: number,
      partner_name: params.partnerName,
      total: dueNow,
      due_date: params.dueDate ?? '',
      portal_url: params.portalUrl,
      pdf_attached: pdfAttached ? '1' : '0',
    },
    ctaUrl: params.portalUrl,
    ctaLabel: params.payEnabled ? 'View & pay invoice' : 'View invoice',
    brandName: params.partnerName,
    footer: supportFooter(params.supportEmail, 'Questions about this invoice? Contact'),
    preheader: `Invoice ${number} — ${params.total}${params.dueDate ? `, due ${params.dueDate}` : ''}.`,
    bodyBeforeCta: `${messageBlock}${paidLine}`,
    bodyAfterCta: signatureBlock,
  });

  const support = getSupportEmail(params.supportEmail);
  const text = [
    'Hi there,',
    `${params.partnerName} has sent you invoice ${number}.${pdfAttached ? ' A PDF copy is attached.' : ''}`,
    note || null,
    params.dueDate ? `Amount due now: ${dueNow} by ${params.dueDate}.` : `Amount due now: ${dueNow}.`,
    params.amountPaid ? `Paid to date: ${params.amountPaid} of ${params.total}.` : null,
    `${params.payEnabled ? 'View & pay invoice' : 'View invoice'}: ${params.portalUrl}`,
    signature || null,
    support ? `Questions about this invoice? Contact ${support}.` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject: rendered.subject, html: rendered.html, text };
}

export interface QuoteOutcomeEmailParams {
  outcome: 'accepted' | 'declined';
  quoteNumber: string;
  /** Customer organization name — the subject's "who". */
  orgName: string;
  /** Signer name when the customer path recorded one. */
  signerName?: string | null;
  /** Verbatim customer note from a decline. Escaped; newlines preserved. */
  declineReason?: string | null;
  /** Invoice auto-issued by the accept, when one was. */
  invoiceNumber?: string | null;
  /** Deep link to the quote in the web app; omitted when no app base is configured. */
  quoteUrl?: string | null;
  /** #10361: draft contracts the accept created and nobody has activated yet. */
  draftContractCount?: number | null;
}

/**
 * INTERNAL notification to the MSP tech who sent a quote — the customer
 * responded (2026-08-21 decline-completion spec §A). Breeze-branded (default
 * brand: this goes TO the MSP, unlike the customer-facing templates above).
 * Before this, both outcomes were silent: a decline wrote the row and returned,
 * and the reason the customer typed was never shown to anyone.
 */
export function buildQuoteOutcomeTemplate(params: QuoteOutcomeEmailParams): EmailTemplate {
  const verb = params.outcome === 'accepted' ? 'accepted' : 'declined';
  const subject = `Quote ${params.quoteNumber} ${verb} — ${params.orgName}`;
  const who = params.signerName?.trim()
    ? `${params.signerName.trim()} at ${params.orgName}`
    : params.orgName;
  const reason = params.declineReason?.trim();
  const reasonBlock = reason
    ? `<p style="${BODY_PARA}">Their note:</p>
       <blockquote style="margin: 0 0 12px; padding: 10px 14px; border-left: 3px solid #d1d5db; font-size: 14px; line-height: 1.55; color: #374151;">${escapeHtml(reason).replace(/\r?\n/g, '<br>')}</blockquote>`
    : '';
  const invoiceLine = params.outcome === 'accepted' && params.invoiceNumber
    ? `<p style="${BODY_PARA}">Invoice <strong>${escapeHtml(params.invoiceNumber)}</strong> has been issued and emailed to the customer.</p>`
    : '';
  // #10361: the recurring half of an accept lands as draft contracts that bill
  // nothing until someone activates them — say so, or approved revenue waits
  // unnoticed in the contracts list.
  const drafts = params.outcome === 'accepted' ? Math.max(0, Math.trunc(params.draftContractCount ?? 0)) : 0;
  const draftContractText = drafts === 0
    ? null
    : drafts === 1
      ? '1 recurring contract was created as a draft. Review and activate it to start billing.'
      : `${drafts} recurring contracts were created as drafts. Review and activate them to start billing.`;
  const draftContractLine = draftContractText ? `<p style="${BODY_PARA}">${escapeHtml(draftContractText)}</p>` : '';
  const body = `
      <p style="${BODY_PARA}">${escapeHtml(who)} has <strong>${verb}</strong> quote <strong>${escapeHtml(params.quoteNumber)}</strong>.</p>
      ${reasonBlock}
      ${invoiceLine}
      ${draftContractLine}
      ${params.quoteUrl ? renderButton('View quote', params.quoteUrl) : ''}
  `;
  const html = renderLayout({
    title: subject,
    preheader: `${params.orgName} ${verb} ${params.quoteNumber}.`,
    heading: `Quote ${verb}`,
    body,
  });
  const text = [
    `${who} has ${verb} quote ${params.quoteNumber}.`,
    reason ? `Their note: ${reason}` : null,
    params.outcome === 'accepted' && params.invoiceNumber ? `Invoice ${params.invoiceNumber} has been issued and emailed to the customer.` : null,
    draftContractText,
    params.quoteUrl ? `View quote: ${params.quoteUrl}` : null,
  ]
    .filter(Boolean)
    .join('\n');
  return { subject, html, text };
}

function buildAlertNotificationTemplate(params: AlertNotificationEmailParams): EmailTemplate {
  const subjectName = params.subjectName || params.deviceName;
  const subjectLabel = params.ownerKind && params.ownerKind !== 'device' ? 'Subject' : 'Device';
  const severityLabel = params.severity.toUpperCase();
  const subject = `Alert ${severityLabel}: ${params.alertName}`;
  const timestamp = formatTimestamp(params.occurredAt);
  const { bg: pillBg, fg: pillFg } = alertSeverityPalette(params.severity);
  const preheader = [
    severityLabel,
    subjectName ? `on ${subjectName}` : null,
    timestamp ? `at ${timestamp}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  const details = [
    subjectName ? `${subjectLabel}: ${subjectName}` : null,
    `Severity: ${severityLabel}`,
    timestamp ? `Detected: ${timestamp}` : null,
  ].filter(Boolean) as string[];

  const body = `
      <p style="margin: 0 0 12px; font-size: 12px; font-weight: 600; letter-spacing: 0.6px; text-transform: none;">
        <span style="display: inline-block; padding: 4px 10px; border-radius: 999px; background: ${pillBg}; color: ${pillFg}; font-size: 12px; letter-spacing: 0.6px;">${severityLabel}</span>
      </p>
      <p style="${BODY_PARA}">${escapeHtml(params.summary)}</p>
      <div style="margin: 12px 0 16px; padding: 12px 14px; border-radius: 8px; background: #f7fafc;">
        ${details
    .map((detail) => `<p style="margin: 0 0 6px; font-size: 13px; line-height: 1.5; color: #374151;">${escapeHtml(detail)}</p>`)
    .join('')}
      </div>
      ${params.dashboardUrl ? renderButton('View details', params.dashboardUrl) : ''}
  `;

  const orgSupport = params.orgName ? `${params.orgName} support` : 'Breeze support';
  const html = renderLayout({
    title: params.alertName,
    preheader,
    heading: params.alertName,
    body,
    footer: `If you have questions, contact ${orgSupport}.`,
  });

  const text = [
    `${params.alertName} (${severityLabel})`,
    params.summary,
    subjectName ? `${subjectLabel}: ${subjectName}` : undefined,
    timestamp ? `Detected: ${timestamp}` : undefined,
    params.dashboardUrl ? `View details: ${params.dashboardUrl}` : undefined,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject, html, text };
}

function buildAccountLockedTemplate(params: AccountLockedEmailParams): EmailTemplate {
  const name = params.name?.trim() || 'there';
  const subject = 'Your Breeze account was temporarily locked';
  const preheader = `We locked sign-ins for ${params.lockoutMinutes} minutes after repeated failed attempts.`;
  const body = `
      <p style="${BODY_PARA}">Hi ${escapeHtml(name)},</p>
      <p style="${BODY_PARA}">We blocked sign-ins to your Breeze account after 5 unsuccessful attempts. You can try again in ${params.lockoutMinutes} minutes, or reset your password using the button below.</p>
      ${renderButton('Reset password', params.resetUrl)}
      <p style="${MUTED_PARA}"><strong>If this wasn't you</strong>, someone may be trying to guess your password. Reset your password immediately and review recent activity. If MFA isn't already enabled on your account, turn it on after you sign back in.</p>
  `;
  const html = renderLayout({
    title: subject,
    preheader,
    heading: 'Account temporarily locked',
    body,
    footer: supportFooter(params.supportEmail, 'Need help? Contact'),
  });

  const support = getSupportEmail(params.supportEmail);
  const text = [
    `Hi ${name},`,
    `We blocked sign-ins to your Breeze account after 5 unsuccessful attempts. Try again in ${params.lockoutMinutes} minutes, or reset your password.`,
    `Reset your password: ${params.resetUrl}`,
    "If this wasn't you, someone may be trying to guess your password. Reset your password immediately and review recent activity.",
    support ? `Need help? Contact ${support}.` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject, html, text };
}

function buildEmailChangedTemplate(params: EmailChangedEmailParams): EmailTemplate {
  const name = params.name?.trim() || 'there';

  // SR2-17: a REQUESTED change has NOT moved the address yet — a verification
  // link went to the new address and the account keeps this (old) address until
  // it is confirmed. Say exactly that so the owner of the abandoned mailbox can
  // act while they still control the account.
  if (params.pending) {
    const subject = 'Email change requested on your Breeze account';
    const preheader = `A change to ${params.newEmail} was requested. Your email has not changed yet.`;
    const body = `
      <p style="${BODY_PARA}">Hi ${escapeHtml(name)},</p>
      <p style="${BODY_PARA}">Someone requested to change your Breeze account email to <strong>${escapeHtml(params.newEmail)}</strong>. We sent a verification link to that address. <strong>Your email will not change until that link is confirmed</strong>, and this address stays in control of the account until then.</p>
      <p style="${MUTED_PARA}"><strong>If you did not request this change</strong>, no action is required to keep your current email — but your account may be compromised, so change your password and contact support to secure it.</p>
    `;
    const html = renderLayout({
      title: subject,
      preheader,
      heading: 'Email change requested',
      body,
      footer: supportFooter(params.supportEmail, 'If you did not request this change, contact'),
    });

    const support = getSupportEmail(params.supportEmail);
    const text = [
      `Hi ${name},`,
      `Someone requested to change your Breeze account email to ${params.newEmail}. We sent a verification link to that address.`,
      'Your email will not change until that link is confirmed, and this address stays in control of the account until then.',
      'If you did not request this change, no action is required to keep your current email, but your account may be compromised — change your password and contact support to secure it.',
      support ? `Contact ${support}.` : null,
    ]
      .filter(Boolean)
      .join('\n');

    return { subject, html, text };
  }

  const subject = 'Your Breeze account email was changed';
  const preheader = `The email on your Breeze account was changed to ${params.newEmail}.`;
  const body = `
      <p style="${BODY_PARA}">Hi ${escapeHtml(name)},</p>
      <p style="${BODY_PARA}">Your Breeze account email was changed to <strong>${escapeHtml(params.newEmail)}</strong>.</p>
      <p style="${MUTED_PARA}"><strong>If you did not make this change</strong>, your account may be compromised. Contact support immediately to secure it.</p>
  `;
  const html = renderLayout({
    title: subject,
    preheader,
    heading: 'Account email changed',
    body,
    footer: supportFooter(params.supportEmail, 'If you did not make this change, contact'),
  });

  const support = getSupportEmail(params.supportEmail);
  const text = [
    `Hi ${name},`,
    `Your Breeze account email was changed to ${params.newEmail}.`,
    'If you did not make this change, your account may be compromised. Contact support immediately to secure it.',
    support ? `Contact ${support}.` : null,
  ]
    .filter(Boolean)
    .join('\n');

  return { subject, html, text };
}

function formatTimestamp(value?: Date | string): string | null {
  if (!value) {
    return null;
  }

  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const formatted = date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  });
  return `${formatted} UTC`;
}

function alertSeverityPalette(severity: AlertSeverity): { bg: string; fg: string } {
  switch (severity) {
    case 'critical':
      return { bg: '#dc2626', fg: '#ffffff' };
    case 'high':
      return { bg: '#c2410c', fg: '#ffffff' };
    case 'medium':
      return { bg: '#fde68a', fg: '#78350f' };
    case 'low':
      return { bg: '#1d4ed8', fg: '#ffffff' };
    case 'info':
    default:
      return { bg: '#475569', fg: '#ffffff' };
  }
}
