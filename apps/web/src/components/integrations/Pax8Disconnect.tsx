import { useEffect, useRef, useState } from "react";
import { Unplug } from "lucide-react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { navigateTo } from "@/lib/navigation";
import { scrollWithinNearest } from "@/lib/scrollWithin";
import { loginPathWithNext } from "../../lib/authScope";
import { usePermissions } from "../../lib/permissions";
import { ActionError, handleActionError, mayHaveHappened, runAction } from "../../lib/runAction";
import { fetchWithAuth } from "../../stores/auth";
import { ConfirmDialog } from "../shared/ConfirmDialog";

/** What the server kept of a disconnected connection (`disconnected` of GET /pax8/integration). */
export interface Pax8Kept {
  name: string;
  mappedOrganizations: number;
  linkedSubscriptions: number;
}

/** What the page knows right after a disconnect, until the server's own numbers arrive. */
export type Pax8KeptSoFar = { [Key in "mappedOrganizations" | "linkedSubscriptions"]: number | null };

interface OpenOrder {
  openOrders: number;
  orderId: string;
  orgId: string;
  organizationName: string;
}

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

function openOrderOf(err: unknown): OpenOrder | null {
  return err instanceof ActionError && err.code === "PAX8_ORDER_OPEN" ? (err.body as OpenOrder) : null;
}

function KeptList({ mappedOrganizations, linkedSubscriptions }: Pax8KeptSoFar) {
  const { t } = useTranslation("integrations");
  return (
    <ul className="list-disc space-y-1 pl-5">
      <li>
        {mappedOrganizations === null
          ? t("pax8Integration.disconnect.keptMapping")
          : t("pax8Integration.disconnect.keptCustomers", { count: mappedOrganizations })}
      </li>
      <li>
        {linkedSubscriptions === null
          ? t("pax8Integration.disconnect.keptLinks")
          : t("pax8Integration.disconnect.keptSubscriptions", { count: linkedSubscriptions })}
      </li>
      <li>{t("pax8Integration.disconnect.keptOrders")}</li>
    </ul>
  );
}

/**
 * The button and its question. Only for a person who may use it: the route asks
 * for billing:manage, and the page holds a connection only for a person with
 * access to every organization.
 */
export function Pax8DisconnectButton({
  mappedCustomers,
  disabled,
  onDisconnected,
  onUncertain,
}: {
  /** Null when the companies could not be read: the question then names no number. */
  mappedCustomers: number | null;
  disabled: boolean;
  onDisconnected: () => void;
  /** The answer got lost, so the disconnect may have happened. */
  onUncertain: () => Promise<void>;
}) {
  const { t } = useTranslation("integrations");
  const { can } = usePermissions();
  // The number the question was opened with: a list that is read again does not change it.
  const [question, setQuestion] = useState<{ mappedCustomers: number | null } | null>(null);
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<OpenOrder | null>(null);
  const refusedRef = useRef<HTMLDivElement>(null);
  // It can stand below the window, and there is no toast. The effect runs after the
  // question gave the focus back to the button, which scrolls as well.
  useEffect(() => {
    if (refused && refusedRef.current) scrollWithinNearest(refusedRef.current);
  }, [refused]);

  if (!can("billing", "manage")) return null;

  const disconnect = async () => {
    setSending(true);
    setRefused(null);
    const failed = t("pax8Integration.disconnect.failed");
    try {
      await runAction({
        request: () => fetchWithAuth("/pax8/integration/disconnect", { method: "POST" }),
        errorFallback: failed,
        successMessage: t("pax8Integration.disconnect.done"),
        onUnauthorized: UNAUTHORIZED,
        friendly: (code) => (/mfa required/i.test(code) ? t("pax8Integration.mfaRequiredHint") : undefined),
        suppressErrorToast: (_status, code) => code === "PAX8_ORDER_OPEN",
      });
      onDisconnected();
    } catch (err) {
      setRefused(openOrderOf(err));
      handleActionError(err, failed);
      if (mayHaveHappened(err)) await onUncertain();
    } finally {
      setQuestion(null);
      setSending(false);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setRefused(null);
          setQuestion({ mappedCustomers });
        }}
        disabled={disabled}
        className="inline-flex h-10 items-center gap-2 rounded-md border border-destructive/40 px-4 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
        data-testid="pax8-disconnect"
      >
        <Unplug className="h-4 w-4" />
        {t("pax8Integration.disconnect.button")}
      </button>
      {refused && (
        <div
          ref={refusedRef}
          role="alert"
          className="w-full rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
          data-testid="pax8-disconnect-refused"
        >
          <p>
            {t("pax8Integration.disconnect.orderOpen", {
              count: refused.openOrders,
              customer: refused.organizationName,
            })}
          </p>
          <a
            href={`/settings/organizations/${refused.orgId}#pax8/${refused.orderId}`}
            className="mt-1 inline-block font-medium text-primary-ink underline"
          >
            {t("pax8Integration.disconnect.openOrder", { customer: refused.organizationName })}
          </a>
        </div>
      )}
      <ConfirmDialog
        open={question !== null}
        onClose={() => {
          if (!sending) setQuestion(null);
        }}
        onConfirm={() => void disconnect()}
        title={t("pax8Integration.disconnect.title")}
        message={t("pax8Integration.disconnect.stops")}
        confirmLabel={t("pax8Integration.disconnect.button")}
        variant="destructive"
        isLoading={sending}
        confirmTestId="pax8-disconnect-confirm"
        scrollBody
      >
        <div className="space-y-2 text-sm text-muted-foreground">
          <p>{t("pax8Integration.disconnect.stays")}</p>
          <KeptList mappedOrganizations={question?.mappedCustomers ?? null} linkedSubscriptions={null} />
        </div>
      </ConfirmDialog>
    </>
  );
}

/** Above the form to connect: Pax8 was disconnected, and what connecting again finds. */
export function Pax8DisconnectedNotice({ kept }: { kept: Pax8KeptSoFar }) {
  const { t } = useTranslation("integrations");
  return (
    <div
      role="status"
      className="mb-4 space-y-2 rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
      data-testid="pax8-disconnected-notice"
    >
      <p className="font-medium text-foreground">{t("pax8Integration.disconnect.noticeTitle")}</p>
      <p>{t("pax8Integration.disconnect.noticeKept")}</p>
      <KeptList {...kept} />
      <p>{t("pax8Integration.disconnect.otherAccount")}</p>
    </div>
  );
}
