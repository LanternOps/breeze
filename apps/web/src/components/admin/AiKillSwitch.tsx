import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Power, PowerOff, RefreshCw, Lock } from 'lucide-react';
import { fetchWithAuth } from '@/stores/auth';
import { runAction } from '@/lib/runAction';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { CHIP_TONE } from '../shared/chipTones';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { ReasonDialog } from './ReasonDialog';
import { useDialogAction } from './useDialogAction';
// Initializes the shared i18next singleton — see ThirdPartyCatalog.tsx for why
// this import must run before any island renders translated text.
import '../../lib/i18n';
import { useStableT } from '@/lib/i18n/useStableT';

interface AiKillStateRow {
  killed: boolean;
  epoch: number;
  reason: string | null;
  updatedBy: string | null;
  updatedByName: string | null;
  updatedByEmail: string | null;
  updatedAt: string;
}

const MIN_REASON_LENGTH = 3;

/**
 * Actor label for "Last changed by" (#4931). The API resolves `updatedBy` to a
 * name + email server-side, but both come back null for a deleted user or a row
 * flipped through the documented SQL fallback (`updated_by` NULL) — so degrade
 * to the raw UUID rather than showing nothing next to a filled-in reason.
 * Blank-but-present names are treated as absent; `users.name` is NOT NULL but
 * not non-empty.
 */
function actorLabel(row: AiKillStateRow): string | null {
  return row.updatedByName?.trim() || row.updatedByEmail?.trim() || row.updatedBy;
}

/**
 * Platform-admin UI for the global AI kill switch (#4208, follow-up to #3828 /
 * PR #4168). The API + MFA + audit surface already existed
 * (`routes/admin/aiKillState.ts`); this is the first UI on top of it. Prior to
 * this, production had zero platform admins so a direct SQL `UPDATE` was the
 * only operational path (`docs/deploy/ai-kill-switch.md`) — that runbook
 * fallback still works and remains documented, this just adds a console path
 * once an admin exists.
 */
export default function AiKillSwitch() {
  const { t } = useTranslation('admin');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [row, setRow] = useState<AiKillStateRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [requiresPlatformAdmin, setRequiresPlatformAdmin] = useState(false);
  const [error, setError] = useState<string>();
  /** The open question, with the switch as it was when it was asked: a later read does not turn it round. */
  const [asked, setAsked] = useState<{ killed: boolean } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // The card is taken away while the state is read again, and the button with it.
  const keepFocus = useFocusAfterAction(rootRef);
  const { busy, error: flipError, run, clearError } = useDialogAction();
  const latestRead = useRef(0);

  const fetchState = useCallback(async () => {
    const read = ++latestRead.current;
    const isLatest = () => read === latestRead.current;
    setLoading(true);
    setError(undefined);
    try {
      const response = await fetchWithAuth('/admin/ai-kill-state');
      if (!isLatest()) return;
      if (!response.ok) {
        if (response.status === 403) {
          setRequiresPlatformAdmin(true);
          setRow(null);
          return;
        }
        throw new Error(stableT('admin.aiKillSwitch.errors.load'));
      }
      const body = await response.json();
      if (!isLatest()) return;
      setRequiresPlatformAdmin(false);
      setRow(body.data as AiKillStateRow);
    } catch (err) {
      if (isLatest()) setError(err instanceof Error ? err.message : stableT('admin.aiKillSwitch.errors.generic'));
    } finally {
      if (isLatest()) setLoading(false);
    }
  }, [stableT]);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  const mfaFriendly = (code: string) =>
    (code === 'MFA_REQUIRED' ? t('admin.aiKillSwitch.errors.mfaRequired') : undefined);

  const handleFlip = async (nextKilled: boolean, reason: string) => {
    const result = await run(t('admin.aiKillSwitch.errors.flip'), (options) => runAction<{ killed: boolean; epoch: number }>({
      ...options,
      request: () => fetchWithAuth('/admin/ai-kill-state', {
        method: 'POST',
        body: JSON.stringify({ killed: nextKilled, reason }),
      }),
      // The route responds `{ data: { killed, epoch } }` (routes/admin/aiKillState.ts) —
      // unwrap here so `result` itself is the flat snapshot.
      parseSuccess: (data) => (data as { data: { killed: boolean; epoch: number } }).data,
      successMessage: nextKilled
        ? t('admin.aiKillSwitch.notice.killed')
        : t('admin.aiKillSwitch.notice.restored'),
      errorFallback: t('admin.aiKillSwitch.errors.flip'),
      friendly: mfaFriendly,
    }));
    if (!result.ok) return;
    // Apply the POST's own authoritative killed/epoch immediately — do NOT
    // wait on the fetchState() refetch below to reflect the new state. The
    // refetch's own try/catch never rethrows (it only sets `error`), so if
    // it fails right after this succeeds, the badge would otherwise still
    // show the PRE-flip state underneath the just-shown success toast — an
    // operator can't tell from the screen whether AI activity actually
    // stopped. Only provenance (updatedBy/updatedAt/reason) may lag until
    // the refetch below succeeds.
    const { killed, epoch } = result.data;
    setRow((prev) => (prev ? { ...prev, killed, epoch } : prev));
    setAsked(null);
    await fetchState();
  };

  if (requiresPlatformAdmin) {
    return (
      <div className="p-6">
        <h1 className="text-2xl font-semibold flex items-center gap-2 mb-6">
          <Power className="w-6 h-6" /> {t('admin.aiKillSwitch.title')}
        </h1>
        <div
          data-testid="ai-kill-switch-requires-platform-admin"
          className="bg-blue-50 border border-blue-200 text-blue-900 px-6 py-8 rounded flex items-start gap-4"
        >
          <Lock className="w-6 h-6 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold mb-1">{t('admin.aiKillSwitch.platformAdmin.title')}</div>
            <div className="text-sm">{t('admin.aiKillSwitch.platformAdmin.description')}</div>
          </div>
        </div>
      </div>
    );
  }

  const actor = row ? actorLabel(row) : null;
  const actorUuid = row?.updatedBy ?? null;
  // Tooltip carries the UUID only when it is NOT the visible label: two admins
  // can share a display name, and the UUID is what matches this row against the
  // audit log. Duplicating it when the actor never resolved adds nothing.
  const actorTitle = actor && actorUuid && actor !== actorUuid ? actorUuid : undefined;

  return (
    <div ref={rootRef} className="p-6">
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Power className="w-6 h-6" /> {t('admin.aiKillSwitch.title')}
          </h1>
          <p className="text-sm text-muted-foreground mt-1 max-w-2xl">{t('admin.aiKillSwitch.description')}</p>
        </div>
        <button
          data-testid="ai-kill-switch-refresh"
          onClick={fetchState}
          className="px-3 py-2 text-sm border rounded hover:bg-muted/50 flex items-center gap-1"
        >
          <RefreshCw className="w-4 h-4" /> {t('admin.aiKillSwitch.refresh')}
        </button>
      </div>

      {error && <div className={`border px-4 py-3 rounded mb-4 ${CHIP_TONE.danger}`}>{error}</div>}

      {loading ? (
        <div className="text-center py-12 text-muted-foreground">{t('admin.aiKillSwitch.loading')}</div>
      ) : row ? (
        <div className="border rounded p-6 bg-card text-card-foreground space-y-4 max-w-2xl">
          <div className="flex items-center gap-3">
            <span
              data-testid="ai-kill-switch-status-badge"
              className={`inline-flex items-center gap-2 border px-3 py-1.5 rounded text-sm font-medium ${
                row.killed ? CHIP_TONE.danger : CHIP_TONE.success
              }`}
            >
              {row.killed ? <PowerOff className="w-4 h-4" /> : <Power className="w-4 h-4" />}
              {row.killed ? t('admin.aiKillSwitch.status.killed') : t('admin.aiKillSwitch.status.active')}
            </span>
          </div>

          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
            <dt className="text-muted-foreground">{t('admin.aiKillSwitch.fields.epoch')}</dt>
            <dd data-testid="ai-kill-switch-epoch" className="font-mono">{row.epoch}</dd>
            <dt className="text-muted-foreground">{t('admin.aiKillSwitch.fields.updatedBy')}</dt>
            <dd data-testid="ai-kill-switch-updated-by" title={actorTitle}>
              {actor ?? t('admin.aiKillSwitch.fields.none')}
            </dd>
            <dt className="text-muted-foreground">{t('admin.aiKillSwitch.fields.updatedAt')}</dt>
            <dd data-testid="ai-kill-switch-updated-at">
              {row.updatedAt ? formatDateTime(row.updatedAt) : t('admin.aiKillSwitch.fields.none')}
            </dd>
            <dt className="text-muted-foreground">{t('admin.aiKillSwitch.fields.lastReason')}</dt>
            <dd data-testid="ai-kill-switch-last-reason">{row.reason ?? t('admin.aiKillSwitch.fields.none')}</dd>
          </dl>

          <p className="text-xs text-muted-foreground">{t('admin.aiKillSwitch.impactNote')}</p>

          <button
            data-testid="ai-kill-switch-toggle"
            onClick={() => {
              keepFocus();
              clearError();
              setAsked({ killed: row.killed });
            }}
            className={`px-4 py-2 text-sm rounded font-medium text-white flex items-center gap-2 ${
              row.killed ? 'bg-green-600 hover:bg-green-700' : 'bg-red-600 hover:bg-red-700'
            }`}
          >
            {row.killed ? <Power className="w-4 h-4" /> : <PowerOff className="w-4 h-4" />}
            {row.killed ? t('admin.aiKillSwitch.actions.restore') : t('admin.aiKillSwitch.actions.kill')}
          </button>
        </div>
      ) : null}

      {asked && (
        <ReasonDialog
          title={asked.killed ? t('admin.aiKillSwitch.confirm.restoreTitle') : t('admin.aiKillSwitch.confirm.killTitle')}
          message={asked.killed ? t('admin.aiKillSwitch.confirm.restoreDescription') : t('admin.aiKillSwitch.confirm.killDescription')}
          reasonLabel={t('admin.aiKillSwitch.confirm.reasonLabel')}
          placeholder={t('admin.aiKillSwitch.confirm.reasonPlaceholder')}
          minLength={MIN_REASON_LENGTH}
          confirmLabel={asked.killed ? t('admin.aiKillSwitch.confirm.restoreSubmit') : t('admin.aiKillSwitch.confirm.killSubmit')}
          variant={asked.killed ? 'warning' : 'destructive'}
          busy={busy}
          error={flipError}
          onClose={() => setAsked(null)}
          onConfirm={(reason) => void handleFlip(!asked.killed, reason)}
          dialogTestId="ai-kill-switch-confirm-modal"
          reasonTestId="ai-kill-switch-confirm-reason"
          confirmTestId="ai-kill-switch-confirm-submit"
        />
      )}
    </div>
  );
}
