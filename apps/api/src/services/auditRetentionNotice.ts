import { eq } from 'drizzle-orm';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { organizations } from '../db/schema';
import { getEmailService } from './email';
import { escapeHtml, renderLayout } from './emailLayout';
import { listActivePartnerAdmins } from './partnerAdminRecipients';
import { captureException } from './sentry';

export interface AuditRetentionReductionNotice {
  /** `scheduled`: the cut was saved and waits out the grace period. `enforced`: it now applies. */
  stage: 'scheduled' | 'enforced';
  orgId: string;
  previousRetentionDays: number;
  retentionDays: number;
  effectiveAt: Date;
  requestedByEmail?: string | null;
}

const dayLabel = (days: number) => (days === 1 ? '1 day' : `${days} days`);

/**
 * Tells the org's partner admins that the org's audit-log retention was
 * shortened: once when the shorter window is saved, and again when the grace
 * period ends and the prune job starts using it. The admins, not only the
 * person who made the change, hear about it, so a cut is never silent.
 *
 * Best effort: callers dispatch it unawaited after their write commits.
 * Failures are logged and reported, never thrown. The org read runs in its own
 * short system context that closes before the SMTP call.
 */
export async function notifyAuditRetentionReduction(input: AuditRetentionReductionNotice): Promise<void> {
  try {
    const emailService = getEmailService();
    if (!emailService) {
      console.warn('[auditRetentionNotice] no email service configured; skipping retention notice', {
        orgId: input.orgId,
        stage: input.stage,
      });
      return;
    }

    const [org] = await runOutsideDbContext(() => withSystemDbAccessContext(() => db
      .select({ name: organizations.name, partnerId: organizations.partnerId })
      .from(organizations)
      .where(eq(organizations.id, input.orgId))
      .limit(1)));
    if (!org?.partnerId) return;

    const recipients = await listActivePartnerAdmins(org.partnerId);
    const to = recipients.map((recipient) => recipient.email);
    if (to.length === 0) {
      console.warn('[auditRetentionNotice] no active Partner Admin recipients; skipping retention notice', {
        orgId: input.orgId,
        stage: input.stage,
      });
      return;
    }

    const effectiveDate = input.effectiveAt.toISOString();
    const previous = dayLabel(input.previousRetentionDays);
    const next = dayLabel(input.retentionDays);
    const by = input.requestedByEmail ? ` by ${input.requestedByEmail}` : '';

    const subject = input.stage === 'scheduled'
      ? `Audit log retention will be shortened: ${org.name}`
      : `Audit log retention shortened: ${org.name}`;
    const text = input.stage === 'scheduled'
      ? `Audit log retention for ${org.name} was changed${by} from ${previous} to ${next}. `
        + `The shorter window takes effect at ${effectiveDate}; until then, ${previous} still applies. `
        + 'Audit entries older than the new window will then be deleted. '
        + 'To keep them, set a longer retention before that time.'
      : `Audit log retention for ${org.name} is now in effect at ${next} (it was ${previous}). `
        + 'Audit entries older than the new window are being deleted.';

    const safeName = escapeHtml(org.name);
    const safeBy = input.requestedByEmail ? ` by <strong>${escapeHtml(input.requestedByEmail)}</strong>` : '';
    const safeDate = escapeHtml(effectiveDate);
    const body = input.stage === 'scheduled'
      ? `<p>Audit log retention for <strong>${safeName}</strong> was changed${safeBy} `
        + `from <strong>${escapeHtml(previous)}</strong> to <strong>${escapeHtml(next)}</strong>.</p>`
        + `<p>The shorter window takes effect at <strong>${safeDate}</strong>. Until then, ${escapeHtml(previous)} still applies. `
        + 'Audit entries older than the new window will then be deleted.</p>'
        + '<p>To keep them, set a longer retention before that time.</p>'
      : `<p>Audit log retention for <strong>${safeName}</strong> is now in effect at `
        + `<strong>${escapeHtml(next)}</strong> (it was ${escapeHtml(previous)}).</p>`
        + '<p>Audit entries older than the new window are being deleted.</p>';

    await emailService.sendEmail({
      to,
      subject,
      text,
      html: renderLayout({
        title: subject,
        preheader: input.stage === 'scheduled'
          ? `Audit log retention for ${org.name} will be shortened.`
          : `Audit log retention for ${org.name} was shortened.`,
        heading: subject,
        body,
      }),
      purpose: 'staff.audit_retention_reduction',
    });
  } catch (err) {
    console.error('[auditRetentionNotice] failed to send retention notice', {
      orgId: input.orgId,
      stage: input.stage,
      error: err instanceof Error ? err.message : err,
    });
    captureException(err, undefined, { job: 'audit-retention-notice', orgId: input.orgId, stage: input.stage });
  }
}
