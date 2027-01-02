import { useCallback, useEffect, useRef, useState } from "react";
import { fetchWithAuth } from "../../stores/auth";
import { runAction, handleActionError, ActionError } from "../../lib/runAction";
import { showToast } from "../shared/Toast";
import {
  listContracts,
  getContract,
  addContractLine,
  type ContractSummary,
  type ContractLine,
} from "../../lib/api/contracts";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useMayChange } from "../settings/PermissionFieldset";
import { useUnsavedForm } from "../settings/unsavedForms";
import { readJsonBody } from "@/lib/readJsonBody";
import { isSessionEnded, throwIfNotOk } from "@/lib/httpError";
import ReadFailed from "../shared/ReadFailed";
import { StateRegion } from "../shared/states/StateRegion";

const NEW_LINE = "__new__";
const MONEY_RE = /^\d+(\.\d{1,2})?$/;

/** Pax8 link/create writes are MFA-gated server-side; a 403 "MFA required" should
 *  read as a setup hint, mirroring the sibling actions in Pax8Integration. */
function isMfaError(err: unknown): boolean {
  return (
    err instanceof ActionError &&
    err.status === 403 &&
    /mfa required/i.test(err.message)
  );
}

/** Seed the new-line "Unit price" from the Pax8 subscription's sell price, which
 *  the partner sets per-subscription in Pax8 and is the accurate price to bill.
 *  The snapshot stores it as a numeric(12,2) string; coerce to a clean 2-decimal
 *  value that satisfies MONEY_RE, falling back to blank for missing, zero, or
 *  unparseable prices. */
function toPriceInput(value: string | null): string {
  if (value == null) return "";
  const n = Number.parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n.toFixed(2) : "";
}

interface LinkSubscriptionPickerProps {
  integrationId: string;
  subscription: {
    id: string;
    orgId: string;
    productName: string | null;
    quantity: number | null;
    unitPrice: string | null;
  };
  onDone: () => void;
  onCancel: () => void;
}

export default function LinkSubscriptionPicker({
  integrationId,
  subscription,
  onDone,
  onCancel,
}: LinkSubscriptionPickerProps) {
  const { t } = useTranslation("integrations");
  const [contracts, setContracts] = useState<ContractSummary[]>([]);
  const [contractId, setContractId] = useState("");
  const [lines, setLines] = useState<ContractLine[]>([]);
  const [lineId, setLineId] = useState("");
  const [newDesc, setNewDesc] = useState(subscription.productName ?? "");
  const [newPrice, setNewPrice] = useState(() =>
    toPriceInput(subscription.unitPrice),
  );
  const [newQuantity, setNewQuantity] = useState("");
  const [syncEnabled, setSyncEnabled] = useState(true);
  // Without a contract there is no field for the new line.
  useUnsavedForm(contractId !== "" || !syncEnabled);
  // The line this picker added, while it is not linked yet.
  const [createdLineId, setCreatedLineId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** Which of the two reads failed. */
  const [failed, setFailed] = useState<"contracts" | "lines" | null>(null);

  // Load-bearing reads: an empty dropdown must not be mistaken for "no contracts",
  // and an empty line list would invite a duplicate of a line that exists.
  const contractsRead = useRef(0);
  const loadContracts = useCallback(async () => {
    const read = ++contractsRead.current;
    try {
      const res = throwIfNotOk(await listContracts({ orgId: subscription.orgId }));
      const body = await readJsonBody<{ data?: ContractSummary[] }>(res);
      if (!Array.isArray(body.data)) throw new Error("no list of contracts");
      if (read !== contractsRead.current) return;
      setContracts(
        body.data.filter(
          (c) => c.status !== "cancelled" && c.status !== "expired",
        ),
      );
      setFailed(null);
    } catch (err) {
      if (read !== contractsRead.current) return;
      console.error("[LinkSubscriptionPicker] contracts read failed", err);
      setFailed(isSessionEnded(err) ? null : "contracts");
    }
  }, [subscription.orgId]);
  useEffect(() => {
    void loadContracts();
    return () => { contractsRead.current += 1; };
  }, [loadContracts]);

  const linesRead = useRef(0);
  const loadLines = async (id: string) => {
    const read = ++linesRead.current;
    try {
      const res = throwIfNotOk(await getContract(id));
      const body = await readJsonBody<{ data?: { lines?: ContractLine[] } }>(res);
      if (!Array.isArray(body.data?.lines)) throw new Error("the contract came without its lines");
      if (read !== linesRead.current) return;
      setLines(body.data.lines.filter((l) => l.lineType === "manual"));
      setFailed(null);
    } catch (err) {
      if (read !== linesRead.current) return;
      console.error("[LinkSubscriptionPicker] contract lines read failed", err);
      setFailed(isSessionEnded(err) ? null : "lines");
    }
  };
  const onContract = async (id: string) => {
    linesRead.current += 1;
    setContractId(id);
    setLineId("");
    setLines([]);
    setFailed(null);
    if (id) await loadLines(id);
  };

  const newPriceValid = MONEY_RE.test(newPrice.trim());
  const newQuantityValue = newQuantity.trim();
  const newQuantityValid = MONEY_RE.test(newQuantityValue);
  const newQuantityError = newQuantityValue === ""
    ? t("linkSubscriptionPicker.billingQuantityRequired")
    : !newQuantityValid
      ? t("linkSubscriptionPicker.billingQuantityInvalid")
      : null;
  const mayLink = useMayChange("billing", "manage", { partnerWide: true });
  // A new line is written to the contract before it is linked.
  const mayAddLine = useMayChange("contracts", "write");
  const canSubmit = mayLink &&
    !busy &&
    contractId !== "" &&
    lineId !== "" &&
    (lineId !== NEW_LINE || (mayAddLine && newDesc.trim() !== "" && newPriceValid && newQuantityValid));

  const submit = useCallback(async () => {
    if (!canSubmit) return;
    setBusy(true);
    try {
      let contractLineId = lineId;
      if (lineId === NEW_LINE) {
        const line = await runAction<{ id: string }>({
          request: () =>
            addContractLine(contractId, {
              lineType: "manual",
              description: newDesc.trim(),
              unitPrice: newPrice.trim(),
              taxable: false,
              manualQuantity: newQuantityValue,
            }),
          errorFallback: t(
            "linkSubscriptionPicker.couldNotCreateTheContractLine",
          ),
          parseSuccess: (d) => (d as { data: { id: string } }).data,
        });
        contractLineId = line.id;
        // The line exists from here on, whatever the link below answers: point
        // the picker at it, so that Link again repeats only the link.
        setLines((prev) => [
          ...prev,
          { id: line.id, lineType: "manual", description: newDesc.trim() } as ContractLine,
        ]);
        setLineId(line.id);
        setCreatedLineId(line.id);
      }
      await runAction({
        request: () =>
          fetchWithAuth("/pax8/subscriptions/link", {
            method: "POST",
            body: JSON.stringify({
              integrationId,
              subscriptionSnapshotId: subscription.id,
              contractLineId,
              syncEnabled,
            }),
          }),
        errorFallback: t("linkSubscriptionPicker.couldNotLinkTheSubscription"),
        successMessage: t("linkSubscriptionPicker.subscriptionLinked"),
      });
      onDone();
    } catch (err) {
      // Mirror the sibling Unlink/Pause buttons: surface MFA as an actionable hint
      // rather than the generic fallback (the 403 body is plain text, so runAction
      // can't recover it on its own).
      if (isMfaError(err)) {
        showToast({
          type: "error",
          message: t("linkSubscriptionPicker.mfaRequiredHint"),
        });
        return;
      }
      handleActionError(
        err,
        t("linkSubscriptionPicker.couldNotLinkTheSubscription"),
      );
    } finally {
      setBusy(false);
    }
  }, [
    canSubmit,
    lineId,
    contractId,
    newDesc,
    newPrice,
    newQuantityValue,
    subscription,
    integrationId,
    syncEnabled,
    onDone,
  ]);

  return (
    <div
      className="mt-2 rounded-md border bg-background/40 p-3 text-sm"
      data-testid="pax8-link-picker"
    >
      <StateRegion label={t("linkSubscriptionPicker.contract")}>
      {failed && (
        <div className="mb-2">
          <ReadFailed
            // Another read: what the one before is still waiting for does not hold this Retry.
            key={failed}
            message={failed === "contracts"
              ? t("linkSubscriptionPicker.couldNotLoadContractsForThisOrganizationClose")
              : t("linkSubscriptionPicker.couldNotLoadThisContractsLinesPickThe")}
            onRetry={() => (failed === "contracts" ? loadContracts() : loadLines(contractId))}
            testId="pax8-link-error"
            retryTestId="pax8-link-error-retry"
          />
        </div>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="text-xs text-muted-foreground">
            {t("linkSubscriptionPicker.contract")}
          </span>
          <select
            value={contractId}
            onChange={(e) => void onContract(e.target.value)}
            disabled={busy}
            data-testid="pax8-link-contract"
            className="h-9 w-full rounded-md border bg-background px-2 text-sm"
          >
            <option value="">
              {t("linkSubscriptionPicker.selectAContract")}
            </option>
            {contracts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        {contractId && (
          <label className="space-y-1">
            <span className="text-xs text-muted-foreground">
              {t("linkSubscriptionPicker.line")}
            </span>
            <select
              value={lineId}
              onChange={(e) => setLineId(e.target.value)}
              disabled={busy}
              data-testid="pax8-link-line"
              className="h-9 w-full rounded-md border bg-background px-2 text-sm"
            >
              <option value="">
                {t("linkSubscriptionPicker.selectALine")}
              </option>
              {lines.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.description}
                </option>
              ))}
              {/* Not under lines that could not be read: the line may be there already. */}
              {mayAddLine && (failed !== "lines" || lineId === NEW_LINE) && (
                <option value={NEW_LINE}>
                  {t("linkSubscriptionPicker.newManualLine")}
                </option>
              )}
            </select>
          </label>
        )}
      </div>
      </StateRegion>

      {!busy && createdLineId !== null && lineId === createdLineId && (
        <p role="status" className="mt-2 text-xs text-warning" data-testid="pax8-link-line-created">
          {t("linkSubscriptionPicker.lineCreatedNotLinked")}
        </p>
      )}

      {lineId === NEW_LINE && (
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          <input
            type="text"
            value={newDesc}
            placeholder={t("linkSubscriptionPicker.lineDescription")}
            onChange={(e) => setNewDesc(e.target.value)}
            data-testid="pax8-link-new-desc"
            className="h-9 rounded-md border bg-background px-3 text-sm"
          />
          <input
            type="text"
            inputMode="decimal"
            value={newPrice}
            placeholder={t("linkSubscriptionPicker.unitPriceEG3600")}
            onChange={(e) => setNewPrice(e.target.value)}
            data-testid="pax8-link-new-price"
            className="h-9 rounded-md border bg-background px-3 text-sm"
          />
          <div className="space-y-1">
            <label htmlFor="pax8-link-new-quantity" className="block text-xs font-medium">
              {t("linkSubscriptionPicker.billingQuantity")}
            </label>
            <input
              id="pax8-link-new-quantity"
              type="text"
              inputMode="decimal"
              value={newQuantity}
              onChange={(e) => setNewQuantity(e.target.value)}
              aria-invalid={!newQuantityValid}
              aria-describedby="pax8-link-new-quantity-help pax8-link-new-quantity-error"
              data-testid="pax8-link-new-quantity"
              className="h-9 w-full rounded-md border bg-background px-3 text-sm aria-invalid:border-destructive"
            />
            <p id="pax8-link-new-quantity-help" className="text-xs text-muted-foreground">
              {t("linkSubscriptionPicker.billingQuantityHelp")}
            </p>
            {newQuantityError && (
              <p id="pax8-link-new-quantity-error" role="alert" className="text-xs text-destructive">
                {newQuantityError}
              </p>
            )}
          </div>
        </div>
      )}

      <div className="mt-3 flex items-center justify-between">
        <label className="flex items-center gap-1 text-xs">
          <input
            type="checkbox"
            checked={syncEnabled}
            onChange={(e) => setSyncEnabled(e.target.checked)}
            data-testid="pax8-link-sync"
          />
          {t("linkSubscriptionPicker.trackQuantityForDrift")}
        </label>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            data-testid="pax8-link-cancel"
            className="h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t("common:actions.cancel")}
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!canSubmit}
            data-testid="pax8-link-submit"
            className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {t("linkSubscriptionPicker.linkSubscription")}
          </button>
        </div>
      </div>
    </div>
  );
}
