import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import type { SweepSummary } from "@breeze/shared";
import { ConfirmDialog } from "../../shared/ConfirmDialog";

const NAMES_SHOWN = 5;

/** What the question is about. The caller cancels exactly this, whatever the list shows meanwhile. */
export interface SweepCancelRequest {
  /** The sweep, or the group. */
  id: string;
  group?: boolean;
  /** The active sweeps it stops. */
  sweeps: SweepSummary[];
}

const waiting = (sweeps: SweepSummary[]) => sweeps.reduce((sum, s) => sum + s.progress.queued, 0);
/** Also those whose device has not fetched its scan yet: the list does not tell them apart. */
const handedOut = (sweeps: SweepSummary[]) => sweeps.reduce((sum, s) => sum + s.progress.running, 0);

/** Asks before a sweep, or every sweep of a group, is cancelled: which, on how many devices, and what happens there. */
export default function SweepCancelDialog({ request, onClose, onConfirm }: {
  request: SweepCancelRequest;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation("security");
  const { sweeps, group } = request;
  const [queued, running] = [waiting(sweeps), handedOut(sweeps)];
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      title={group ? t("sweeps.cancelDialog.titleMany", { count: sweeps.length }) : t("sweeps.cancelDialog.title", { count: queued + running })}
      message={t("sweeps.cancelDialog.message")}
      confirmLabel={group ? t("sweeps.cancelDialog.confirmMany") : t("sweeps.cancelDialog.confirm")}
      cancelLabel={t("sweeps.cancelDialog.keep")}
      confirmTestId="sweep-cancel-confirm"
      dialogTestId="sweep-cancel-dialog"
    >
      <ul className="space-y-1 text-sm">
        {sweeps.slice(0, NAMES_SHOWN).map((s) => (
          <li key={s.id} className="wrap-break-word">
            {s.ruleSets.map((r) => r.name ?? r.id).join(", ")} · {s.orgName ?? s.orgId}
          </li>
        ))}
        {sweeps.length > NAMES_SHOWN && (
          <li className="text-muted-foreground">{t("threatActionDialog.more", { count: sweeps.length - NAMES_SHOWN })}</li>
        )}
      </ul>
      <p className="mt-2 text-sm text-muted-foreground">
        {group && <>{t("threatActionDialog.devices", { count: queued + running })} </>}
        {t("sweeps.cancelDialog.progress", { queued, running })}
      </p>
    </ConfirmDialog>
  );
}
