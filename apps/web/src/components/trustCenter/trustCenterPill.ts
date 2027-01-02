import { trustCopyFor, trustStatusPillRole } from '@breeze/shared';
import type { TrustControlAssessment } from '@breeze/shared';
import type { StatusPillRole } from '@/components/billing/shared/statusPillRoles';

/** Pill props for a control assessment. `trustStatusPillRole` yields a subset of
 *  the shared StatusPill roles, so this is a typed passthrough rather than a
 *  second hue vocabulary. The label is the public page's word in `locale`. */
export function controlStatusPill(status: TrustControlAssessment['status'], locale: string | undefined): { role: StatusPillRole; label: string } {
  return { role: trustStatusPillRole(status), label: trustCopyFor(locale).statuses[status] };
}

/** Published pages read as a positive state, unpublished as neutral. */
export function publicationPillRole(publishedAt: string | null): StatusPillRole {
  return publishedAt ? 'success' : 'neutral';
}
