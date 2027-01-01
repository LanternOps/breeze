import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { DevicePatchApprovalEvaluation, DevicePatchEffectiveApproval } from '@breeze/shared';
import { useJwtClaims } from '../../lib/authScope';
import { useAuthStore, fetchWithAuth } from '../../stores/auth';
import PatchApprovalModal from '../patches/PatchApprovalModal';

type ApprovablePatch = {
  id?: string;
  scope?: 'machine' | 'user' | null;
  approvalStatus?: string;
  effectiveApproval?: DevicePatchEffectiveApproval | null;
  /** Installed, and only the restart is missing. */
  awaitingRestart?: unknown;
};

/** A person's approval is what is missing: under a ring, and on a device that follows none. */
const WAITS_FOR_A_PERSON: ReadonlySet<string> = new Set(['awaiting_manual_approval', 'no_ring_resolved']);

/** How many devices a ring covers, as the Patches page counts them; null when it cannot be read. */
async function readRingDeviceCount(ringId: string): Promise<number | null> {
  try {
    const response = await fetchWithAuth('/update-rings');
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: unknown } | null;
    const rings = Array.isArray(body?.data) ? (body.data as Array<{ id?: unknown; deviceCount?: unknown }>) : [];
    const count = rings.find((ring) => ring.id === ringId)?.deviceCount;
    return typeof count === 'number' ? count : null;
  } catch {
    return null;
  }
}

/**
 * Approve on a pending row of the device's Patches tab (#15178). It is the
 * Patches page's own review, for the ring this device follows (or for all
 * organizations when it follows none), so it asks for more than one device and
 * says so.
 *
 * Offered only where a person's approval is what is missing, and only to those
 * the API lets approve. `canRun` is the caller's devices:execute.
 */
export function useDevicePatchApproval({ evaluation, canRun, onDecided }: {
  evaluation: DevicePatchApprovalEvaluation | null;
  canRun: boolean;
  onDecided: () => unknown;
}): { approveAction: (patch: ApprovablePatch, name: string) => ReactNode; approvalDialog: ReactNode } {
  const { t } = useTranslation(['devices', 'patches']);
  const jwt = useJwtClaims();
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  // Rings and their approvals belong to the partner: an organization user has no say in them.
  const mayApprove = canRun && canManagePartnerWide
    && jwt.status === 'resolved' && (jwt.claims.scope === 'partner' || jwt.claims.scope === 'system');
  // Without the evaluation the ring is not known, and an approval without a ring counts for every organization.
  const ring = evaluation?.available ? evaluation.ring : undefined;

  const [review, setReview] = useState<{
    patch: { id: string; title: string; approvalStatus?: string };
    ring: { id: string; name: string | null } | null;
    deviceCount: number | null;
  } | null>(null);

  const open = async (id: string, title: string, approvalStatus: string | undefined) => {
    if (ring === undefined) return;
    const deviceCount = ring ? await readRingDeviceCount(ring.id) : null;
    setReview({ patch: { id, title, approvalStatus }, ring, deviceCount });
  };

  const approveAction = (patch: ApprovablePatch, name: string) => {
    const { id, effectiveApproval } = patch;
    if (!mayApprove || ring === undefined || !id || patch.scope === 'user' || patch.awaitingRestart) return null;
    if (effectiveApproval?.state !== 'needs_approval' || !WAITS_FOR_A_PERSON.has(effectiveApproval.reason)) return null;
    return (
      <button
        type="button"
        data-testid={`device-patch-${id}-approve`}
        aria-label={t('devicePatchStatusTab.approval.approveNamed', { patch: name })}
        onClick={() => void open(id, name, patch.approvalStatus)}
        className="mt-1.5 block w-fit rounded-md border px-2 py-0.5 text-xs font-medium hover:bg-muted"
      >
        {t('patches:patchApprovalModal.actions.approve.label')}
      </button>
    );
  };

  const approvalDialog = (
    <PatchApprovalModal
      open={review !== null}
      patch={review?.patch ?? null}
      ringId={review?.ring?.id ?? null}
      ringName={review?.ring?.name ?? null}
      ringDeviceCount={review?.deviceCount ?? null}
      onClose={() => setReview(null)}
      onSubmit={() => { onDecided(); }}
    />
  );

  return { approveAction, approvalDialog };
}
