// #12956 W03b: acknowledge an attempt Wisp could not confirm from its concern
// card. The same step-up flow as the trust section's list: the attempt is read
// off the suspension list (so the request echoes the kind and time the server
// sent), then `WispTrustAcknowledgeDialog` asks for the reason and a fresh factor.
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { showToast } from '@/components/shared/Toast';
import { useJwtClaims } from '@/lib/authScope';
import { usePermissions } from '@/lib/permissions';
import { findSuspendedAttempt } from '@/lib/wispTrustAttempt';
import type { ParsedWispAttempt } from '@/lib/wispTrustReport';
import WispTrustAcknowledgeDialog from '../aiAgents/WispTrustAcknowledgeDialog';

export default function WispConcernAcknowledge({
  concernId,
  orgId,
  intentId,
  target,
  onAcknowledged,
}: {
  concernId: string;
  /** The concern's organization; a partner-wide concern has none and offers nothing. */
  orgId: string | null;
  intentId: string;
  /** The restart in words, for the dialog's line. */
  target: string;
  /** The server acknowledged (or a re-read is due): the card reloads. */
  onAcknowledged: () => void;
}) {
  const { t } = useTranslation('ai');
  const jwt = useJwtClaims();
  const { permissions, can } = usePermissions();
  const [looking, setLooking] = useState(false);
  const [open, setOpen] = useState<{ attempt: ParsedWispAttempt } | null>(null);
  const mayAcknowledge =
    jwt.status === 'resolved' && jwt.claims.scope !== 'system' && permissions !== undefined && can('ai_agents', 'write');
  if (!orgId || !mayAcknowledge) return null;

  const start = async () => {
    setLooking(true);
    try {
      const found = await findSuspendedAttempt(orgId, intentId);
      if (found.status === 'found') setOpen({ attempt: found.attempt });
      else if (found.status === 'withheld') showToast({ type: 'error', message: t('wispConcerns.ack.withheld') });
      else showToast({ type: 'warning', message: t('wispConcerns.ack.notFound') });
    } catch (err) {
      console.error('[wisp] reading the attempt to acknowledge failed', err);
      showToast({ type: 'error', message: t('wispConcerns.ack.lookupFailed') });
    } finally {
      setLooking(false);
    }
  };

  return (
    <>
      <button
        type="button"
        data-testid={`wisp-concern-ack-${concernId}`}
        disabled={looking}
        onClick={() => void start()}
        className="mt-1 ml-3.5 inline-block rounded border px-1.5 py-0.5 text-[11px] hover:bg-muted disabled:opacity-50"
      >
        {t('wispConcerns.ack.button')}
      </button>
      {open && (
        <WispTrustAcknowledgeDialog
          open
          orgId={orgId}
          opKey={open.attempt.opKey}
          opLabel={target}
          attempts={[open.attempt]}
          describe={() => t('wispConcerns.proposal.attempt.unconfirmed', { target })}
          onClose={() => setOpen(null)}
          onChanged={() => {
            setOpen(null);
            onAcknowledged();
          }}
          onAcknowledged={() => {
            setOpen(null);
            onAcknowledged();
          }}
        />
      )}
    </>
  );
}
