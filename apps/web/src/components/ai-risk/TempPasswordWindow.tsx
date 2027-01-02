import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { Check, Copy, Loader2 } from "lucide-react";
import { Dialog } from "../shared/Dialog";
import { useUnsavedGuard } from "../settings/partnerSettings/useUnsavedGuard";
import { fetchWithAuth } from "../../stores/auth";
import { ActionError, handleActionError, runAction } from "../../lib/runAction";

/** Why a row has no button any more: what the server would say to another press. */
export type TempPasswordOutcome = "revealed" | "expired" | "forbidden" | "unavailable";

export interface TempPasswordReveal {
  /** Asks for the password of a row and shows it in the window. A second call while one is open does nothing. */
  reveal(intentId: string, rowId: string): void;
  /** Known in this page since the list was read. */
  outcomes: Record<string, TempPasswordOutcome>;
  /** To be drawn beside the list, not in a row: closing a row must not take the password away. */
  window: ReactNode;
}

const stayOpen = () => {};
/** The server's answers that another press would get again (`routes/actionIntents.ts`). */
const LASTING: Record<string, TempPasswordOutcome | undefined> = {
  forbidden: "forbidden",
  not_found: "unavailable",
  already_revealed: "revealed",
  reveal_expired: "expired",
};
/** The password is still there: the server takes it away only when it gives it. */
const CAN_BE_TRIED_AGAIN = ["decrypt_failed", "Secret material is empty"];
const lastingOutcome = (err: unknown): TempPasswordOutcome | undefined => {
  const body = err instanceof ActionError ? (err.body as { error?: unknown } | null | undefined) : undefined;
  return typeof body?.error === "string" ? LASTING[body.error] : undefined;
};

export function useTempPasswordOutcomeText(): (outcome: TempPasswordOutcome) => string {
  const { t } = useTranslation("security");
  return (outcome) => {
    switch (outcome) {
      case "revealed": return t("aiRiskApprovalHistoryFeed.tempPasswordAlreadyRevealed");
      case "expired": return t("aiRiskApprovalHistoryFeed.tempPasswordExpired");
      case "forbidden": return t("aiRiskApprovalHistoryFeed.tempPasswordForbidden");
      case "unavailable": return t("aiRiskApprovalHistoryFeed.tempPasswordUnavailable");
    }
  };
}

/**
 * The temporary password of a reset, which the server gives once. It lives in
 * this state only, and only until Done.
 */
export function useTempPasswordReveal(): TempPasswordReveal {
  const { t } = useTranslation("security");
  const outcomeText = useTempPasswordOutcomeText();
  // `password: null`: the request runs.
  const [shown, setShown] = useState<{ intentId: string; rowId: string; password: string | null } | null>(null);
  const [outcomes, setOutcomes] = useState<Record<string, TempPasswordOutcome>>({});
  const busy = useRef(false);
  // The button that opened the window is gone with the password: the focus goes to its row.
  const focusRow = useRef<string | null>(null);

  useUnsavedGuard(shown !== null && shown.password !== null, t("aiRiskApprovalHistoryFeed.tempPasswordLeave"));

  const settle = (intentId: string, rowId: string, outcome: TempPasswordOutcome) => {
    focusRow.current = rowId;
    setOutcomes((prev) => ({ ...prev, [intentId]: outcome }));
  };

  const reveal = async (intentId: string, rowId: string) => {
    if (busy.current) return;
    busy.current = true;
    setShown({ intentId, rowId, password: null });
    const failed = t("aiRiskApprovalHistoryFeed.tempPasswordRevealFailed");
    try {
      const password = await runAction<string>({
        request: () => fetchWithAuth(`/action-intents/${intentId}/reveal-secret`, { method: "POST" }),
        errorFallback: failed,
        friendly: (code) => {
          const outcome = LASTING[code];
          if (outcome) return outcomeText(outcome);
          return CAN_BE_TRIED_AGAIN.includes(code) ? failed : undefined;
        },
        parseSuccess: (body) => {
          const value = (body as { data?: { temporaryPassword?: unknown } } | null)?.data?.temporaryPassword;
          if (typeof value !== "string" || value === "") throw new Error("no password in the answer");
          return value;
        },
      });
      setShown({ intentId, rowId, password });
    } catch (err) {
      busy.current = false;
      const outcome = lastingOutcome(err);
      if (outcome) settle(intentId, rowId, outcome);
      setShown(null);
      handleActionError(err, failed);
    }
  };

  const done = () => {
    if (!shown || shown.password === null) return;
    busy.current = false;
    settle(shown.intentId, shown.rowId, "revealed");
    setShown(null);
  };

  // After the effect of `Dialog`, which gives the focus back to a button that is still there.
  useEffect(() => {
    if (shown || focusRow.current === null) return;
    const row = focusRow.current;
    focusRow.current = null;
    // Back may have opened another tab meanwhile, which has no such row.
    const place = document.querySelector<HTMLElement>(`[data-entry="${CSS.escape(row)}"] button`)
      ?? document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    place?.focus();
  }, [shown]);

  return {
    reveal: (intentId, rowId) => void reveal(intentId, rowId),
    outcomes,
    window: shown && <TempPasswordWindow password={shown.password} onDone={done} />,
  };
}

function TempPasswordWindow({ password, onDone }: { password: string | null; onDone: () => void }) {
  const { t } = useTranslation(["security", "common"]);
  const titleId = useId();
  const warningId = useId();
  const fieldRef = useRef<HTMLInputElement>(null);
  const [copy, setCopy] = useState<"copied" | "failed" | null>(null);

  // To the secret itself: its name, its value and the warning are then read in one go.
  useEffect(() => {
    if (password !== null) fieldRef.current?.focus();
  }, [password]);

  const copyPassword = async () => {
    if (password === null) return;
    // Emptied first, so that a second copy is said again.
    setCopy(null);
    try {
      await navigator.clipboard.writeText(password);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  };

  return (
    // Only Done closes it: the password cannot be shown again.
    <Dialog open onClose={stayOpen} title={t("aiRiskApprovalHistoryFeed.tempPasswordTitle")} labelledBy={titleId} maxWidth="md" className="space-y-4 p-6">
      <h2 id={titleId} className="text-base font-semibold">
        {t("aiRiskApprovalHistoryFeed.tempPasswordTitle")}
      </h2>
      {password !== null && (
        <>
          {/* No spelling check and no memory of the browser's: some send or keep what stands in a field. */}
          <input
            ref={fieldRef}
            type="text"
            readOnly
            value={password}
            autoComplete="off"
            spellCheck={false}
            aria-labelledby={titleId}
            aria-describedby={warningId}
            onFocus={(event) => event.currentTarget.select()}
            className="h-10 w-full rounded-md border bg-background px-3 font-mono text-sm"
            data-testid="temp-password-value"
          />
          <p id={warningId} className="text-sm text-muted-foreground">
            {t("aiRiskApprovalHistoryFeed.tempPasswordShownOnce")}
          </p>
        </>
      )}
      {/* Both stand in the window before their text comes. */}
      <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        {password === null && (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            {t("aiRiskApprovalHistoryFeed.tempPasswordRevealing")}
          </>
        )}
        {copy === "copied" && (
          <>
            <Check className="h-4 w-4 text-success-ink" aria-hidden="true" />
            {t("aiRiskApprovalHistoryFeed.tempPasswordCopied")}
          </>
        )}
      </div>
      <div role="alert" className="text-sm text-destructive">
        {copy === "failed" && t("aiRiskApprovalHistoryFeed.tempPasswordCopyFailed")}
      </div>
      {/* There from the start: without a control in it, Tab would leave the window while the request runs. */}
      <div className="flex justify-end gap-2">
        <button
          type="button"
          aria-disabled={password === null}
          onClick={() => void copyPassword()}
          className="inline-flex items-center gap-1.5 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="temp-password-copy"
        >
          <Copy className="h-4 w-4" aria-hidden="true" />
          {t("aiRiskApprovalHistoryFeed.tempPasswordCopy")}
        </button>
        <button
          type="button"
          aria-disabled={password === null}
          onClick={onDone}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          data-testid="temp-password-done"
        >
          {t("common:actions.done")}
        </button>
      </div>
    </Dialog>
  );
}
