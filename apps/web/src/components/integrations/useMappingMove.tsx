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
  /** Another person moved it since the list was read. */
  changed: boolean;
}

interface Options {
  /** The thing as the newest list shows it. */
  current(id: string): MappedThing | undefined;
  orgName(orgId: string): string | undefined;
  isSaving(id: string): boolean;
  /** Reads the list again, shows it and returns it; null when it cannot be read. Never throws. */
  read(): Promise<readonly MappedThing[] | null>;
  /** Sends the change, reads the list again, and says whether it was made. Never throws. */
  send(id: string, orgId: string | null, source?: string): Promise<boolean>;
  moveText(names: { name: string; from: string; to: string }): ReactNode;
  unmapText(names: { name: string; from: string }): ReactNode;
  testId: string;
}

/**
 * Asks before a mapping that exists moves to another organization or goes; a
 * first mapping is sent at once. The field that started it stays on its old
 * value until then. The list is read again before anything is sent, so the
 * answer counts only while the thing is where the person saw it. Draw `question` once beside the list.
 */
export function useMappingMove({ current, orgName, isSaving, read, send, moveText, unmapText, testId }: Options) {
  const { t } = useTranslation("integrations");
  const [move, setMove] = useState<Move | null>(null);

  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const busy = (id: string) => checking.has(id) || isSaving(id);

  const openQuestion = (thing: MappedThing, fromOrgId: string, orgId: string | null, changed = false) =>
    setMove({
      id: thing.id,
      name: thing.name,
      fromOrgId,
      from: thing.orgName ?? orgName(fromOrgId) ?? fromOrgId,
      orgId,
      to: orgId ? (orgName(orgId) ?? orgId) : "",
      changed,
    });

  const closeQuestion = (id: string) => setMove((open) => (open?.id === id ? null : open));

  /** The thing is no longer where the person saw it: asks anew, or says that there is nothing left to ask. */
  const askAnew = (id: string, name: string, now: MappedThing | undefined, orgId: string | null) => {
    // The question about another thing is not replaced under the person's hand.
    const open = latest.current.move;
    if (now?.orgId && now.orgId !== orgId && (!open || open.id === id)) {
      openQuestion(now, now.orgId, orgId, true);
      return;
    }
    closeQuestion(id);
    showToast({ type: "warning", message: t("mappingMove.changed", { name }) });
  };

  const change = async (id: string, name: string, fromOrgId: string | null, orgId: string | null, source?: string) => {
    setChecking((ids) => new Set([...ids, id]));
    try {
      const rows = await read();
      if (!rows) {
        showToast({ type: "error", message: t("mappingMove.notRead", { name }) });
        return;
      }
      const now = rows.find((row) => row.id === id);
      if (!now || now.orgId !== fromOrgId) {
        askAnew(id, name, now, orgId);
        return;
      }
      if (await send(id, orgId, source)) closeQuestion(id);
    } finally {
      setChecking((ids) => new Set([...ids].filter((other) => other !== id)));
    }
  };

  const ask = (thing: MappedThing, orgId: string | null, source?: string) => {
    if (thing.orgId === orgId) return;
    if (thing.orgId) openQuestion(thing, thing.orgId, orgId);
    else void change(thing.id, thing.name, null, orgId, source);
  };

  const thing = move ? current(move.id) : undefined;
  const nowOrgId = thing?.orgId ?? null;
  const saving = move !== null && busy(move.id);

  // The list was read again while the question is open, and the thing is no longer where it was.
  const latest = useRef({ move, thing, askAnew });
  latest.current = { move, thing, askAnew };
  useEffect(() => {
    const { move: open, thing: now, askAnew: again } = latest.current;
    if (!open || saving || nowOrgId === open.fromOrgId) return;
    if (now && nowOrgId === open.orgId) setMove(null); // What was asked for is there.
    else again(open.id, open.name, now, open.orgId);
  }, [nowOrgId, saving]);

  const question = move && (
    <ConfirmDialog
      open
      onClose={() => setMove(null)}
      onConfirm={() => void change(move.id, move.name, move.fromOrgId, move.orgId)}
      title={move.orgId ? t("mappingMove.title", { name: move.name }) : t("mappingMove.unmapTitle", { name: move.name })}
      message={move.orgId ? moveText(move) : unmapText(move)}
      confirmLabel={move.orgId ? t("mappingMove.action") : t("mappingMove.unmapAction")}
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

  return { ask, busy, question, questionId: move?.id ?? null };
}
