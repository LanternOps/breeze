import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { ConfirmDialog } from "../shared/ConfirmDialog";
import { showToast } from "../shared/Toast";

/** One thing of a vendor (an organization, site or company) and the Breeze organization it is mapped to. */
export interface MappedThing {
  id: string;
  name: string;
  orgId: string | null;
  orgName: string | null;
}

/** The change that was asked for. The answer counts for the organization it names, `fromOrgId`, only. */
interface Move {
  id: string;
  name: string;
  fromOrgId: string;
  from: string;
  orgId: string | null;
  to: string;
  /** Another person moved it after the question was first asked. */
  changed: boolean;
}

interface Options {
  /** The thing as the newest list shows it. */
  current(id: string): MappedThing | undefined;
  orgName(orgId: string): string | undefined;
  isSaving(id: string): boolean;
  /** Sends the change, reads the list again, and says whether it was made. Never throws. */
  send(id: string, orgId: string | null): Promise<boolean>;
  moveText(names: { name: string; from: string; to: string }): ReactNode;
  unmapText(names: { name: string; from: string }): ReactNode;
  testId: string;
}

/**
 * Asks before a mapping that exists moves to another organization or goes; a
 * first mapping is sent at once. The field that started it stays on its old
 * value until then. Draw `question` once beside the list.
 */
export function useMappingMove({ current, orgName, isSaving, send, moveText, unmapText, testId }: Options) {
  const { t } = useTranslation("integrations");
  const [move, setMove] = useState<Move | null>(null);

  const ask = (thing: MappedThing, orgId: string | null, changed = false) => {
    if (thing.orgId === orgId) return;
    if (!thing.orgId) {
      void send(thing.id, orgId);
      return;
    }
    setMove({
      id: thing.id,
      name: thing.name,
      fromOrgId: thing.orgId,
      from: thing.orgName ?? orgName(thing.orgId) ?? thing.orgId,
      orgId,
      to: orgId ? (orgName(orgId) ?? orgId) : "",
      changed,
    });
  };

  const thing = move ? current(move.id) : undefined;
  const nowOrgId = thing?.orgId ?? null;
  const saving = move !== null && isSaving(move.id);

  // The list was read again while the question is open, and the thing is no longer where it was.
  const latest = useRef({ move, thing, ask });
  latest.current = { move, thing, ask };
  useEffect(() => {
    const { move: open, thing: now, ask: askAnew } = latest.current;
    if (!open || saving || nowOrgId === open.fromOrgId) return;
    if (now && nowOrgId === open.orgId) setMove(null); // What was asked for is there.
    else if (now?.orgId) askAnew(now, open.orgId, true);
    else {
      setMove(null);
      showToast({ type: "warning", message: t("mappingMove.changed", { name: open.name }) });
    }
  }, [nowOrgId, saving, t]);

  const confirm = async (answered: Move) => {
    if (await send(answered.id, answered.orgId)) setMove((open) => (open === answered ? null : open));
  };

  const question = move && (
    <ConfirmDialog
      open
      onClose={() => setMove(null)}
      onConfirm={() => void confirm(move)}
      title={t(move.orgId ? "mappingMove.title" : "mappingMove.unmapTitle", { name: move.name })}
      message={move.orgId ? moveText(move) : unmapText(move)}
      confirmLabel={t(move.orgId ? "mappingMove.action" : "mappingMove.unmapAction")}
      isLoading={saving}
      dialogTestId={`${testId}-move`}
      confirmTestId={`${testId}-move-confirm`}
    >
      {move.changed && (
        <p role="alert" className="mt-3 text-sm font-medium text-warning-strong">
          {t("mappingMove.changed", { name: move.name })}
        </p>
      )}
    </ConfirmDialog>
  );

  return { ask: (row: MappedThing, orgId: string | null) => ask(row, orgId), question };
}
