import { useId, useState } from "react";
import { usePermissions } from "../../lib/permissions";

import type { AiTicketDraft } from "@breeze/shared";

import { useDiscardGuard } from "../settings/useDiscardGuard";
import { Dialog } from "../shared/Dialog";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";

const BTN =
  "inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50";

const INPUT =
  "mt-1 w-full rounded-md border bg-background px-2 py-1 text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-primary";

export interface CreateTicketFromChatModalProps {
  draft: AiTicketDraft | null;
  orgName: string | null;
  deviceHostname: string | null;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (payload: {
    subject: string;
    description: string;
    status: "open" | "resolved";
    resolutionNote?: string;
    timeMinutes: number;
    billable?: boolean;
  }) => void;
}

export default function CreateTicketFromChatModal({
  draft,
  orgName,
  deviceHostname,
  busy,
  onCancel,
  onSubmit,
}: CreateTicketFromChatModalProps) {
  const { t } = useTranslation("ai");
  const { can } = usePermissions();
  const canManageBilling = can("time_entries", "manage_billing");
  // The window opens while Wisp still writes the draft. Kept here is only what a
  // person entered; every other field shows the draft as soon as there is one.
  const proposed = {
    subject: draft?.subject ?? "",
    description: draft?.problemSummary ?? "",
    resolutionNote: draft?.resolutionSummary ?? "",
    timeMinutes: String(draft?.suggestedTimeMinutes ?? 0),
  };
  const [entered, setEntered] = useState<Partial<typeof proposed>>({});
  const { subject, description, resolutionNote, timeMinutes } = { ...proposed, ...entered };
  const enter = (field: keyof typeof proposed, value: string) =>
    setEntered(({ [field]: _before, ...others }) =>
      value === proposed[field] ? others : { ...others, [field]: value });
  const proposedStatus = draft?.suggestedStatus ?? "open";
  const [chosenStatus, setStatus] = useState<"open" | "resolved" | null>(null);
  const status = chosenStatus ?? proposedStatus;
  const [billableOverride, setBillableOverride] = useState<boolean | undefined>(undefined);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty:
      subject !== proposed.subject ||
      description !== proposed.description ||
      resolutionNote !== proposed.resolutionNote ||
      timeMinutes !== proposed.timeMinutes ||
      status !== proposedStatus ||
      (billableOverride ?? true) !== true,
    busy,
    onClose: onCancel,
  });
  const titleId = useId();
  const about = [orgName ?? draft?.orgName, deviceHostname ?? draft?.deviceHostname].filter(Boolean).join(" - ");

  const resolutionMissing =
    status === "resolved" && resolutionNote.trim().length === 0;
  const canSubmit = !busy && subject.trim().length > 0 && !resolutionMissing;

  const submit = () => {
    if (!canSubmit) return;

    onSubmit({
      subject: subject.trim(),
      description: description.trim(),
      status,
      resolutionNote: status === "resolved" ? resolutionNote.trim() : undefined,
      timeMinutes: Math.max(0, Number.parseInt(timeMinutes, 10) || 0),
      ...(canManageBilling && billableOverride !== undefined ? { billable: billableOverride } : {}),
    });
  };

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={t("createTicketFromChatModal.title")}
      labelledBy={titleId}
      maxWidth="md"
      className="p-5"
    >
      <div data-testid="create-ticket-from-chat-modal">
        <h3 id={titleId} className="text-base font-semibold">
          {t("createTicketFromChatModal.title")}
        </h3>
        {about && (
          <p className="mt-1 text-xs text-muted-foreground" data-testid="create-ticket-from-chat-about">
            {about}
          </p>
        )}

        <div className="mt-4 space-y-3">
          <label className="block text-sm">
            <span className="text-muted-foreground">
              {t("createTicketFromChatModal.subject")}
            </span>
            <input
              aria-label={t("createTicketFromChatModal.subject")}
              value={subject}
              onChange={(e) => enter("subject", e.target.value)}
              maxLength={255}
              className={INPUT}
            />
          </label>

          <label className="block text-sm">
            <span className="text-muted-foreground">
              {t("createTicketFromChatModal.problem")}
            </span>
            <textarea
              aria-label={t("createTicketFromChatModal.problem")}
              value={description}
              onChange={(e) => enter("description", e.target.value)}
              rows={3}
              className={INPUT}
            />
          </label>

          <fieldset>
            <legend className="text-sm text-muted-foreground">
              {t("common:labels.status")}
            </legend>
            <div className="mt-1 flex gap-4">
              <label className="inline-flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="create-ticket-status"
                  checked={status === "open"}
                  onChange={() => setStatus("open")}
                />
                {t("createTicketFromChatModal.open")}
              </label>
              <label className="inline-flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="create-ticket-status"
                  checked={status === "resolved"}
                  onChange={() => setStatus("resolved")}
                />
                {t("createTicketFromChatModal.resolved")}
              </label>
            </div>
          </fieldset>

          {status === "resolved" && (
            <label className="block text-sm">
              <span className="text-muted-foreground">
                {t("createTicketFromChatModal.resolution")}
              </span>
              <textarea
                aria-label={t("createTicketFromChatModal.resolution")}
                value={resolutionNote}
                onChange={(e) => enter("resolutionNote", e.target.value)}
                rows={3}
                className={INPUT}
              />
              {resolutionMissing && (
                <span className="mt-1 block text-xs text-destructive-ink">
                  {t("createTicketFromChatModal.resolutionRequired")}
                </span>
              )}
            </label>
          )}

          <div className="flex items-center gap-4">
            <label className="block text-sm">
              <span className="text-muted-foreground">
                {t("createTicketFromChatModal.timeMinutes")}
              </span>
              <input
                aria-label={t("createTicketFromChatModal.timeMinutesAria")}
                type="number"
                min={0}
                value={timeMinutes}
                onChange={(e) => enter("timeMinutes", e.target.value)}
                className={`${INPUT} w-24`}
              />
            </label>
            {canManageBilling && (
              <label className="mt-6 inline-flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={billableOverride ?? true}
                  onChange={(e) => setBillableOverride(e.target.checked)}
                />
                {t("createTicketFromChatModal.billable")}
              </label>
            )}
          </div>
        </div>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            className={`${BTN} hover:bg-muted`}
            onClick={requestClose}
            disabled={busy}
          >
            {t("common:actions.cancel")}
          </button>
          <button
            type="button"
            className={`${BTN} bg-primary text-primary-foreground hover:bg-primary/90`}
            disabled={!canSubmit}
            onClick={submit}
          >
            {t("createTicketFromChatModal.createTicket")}
          </button>
        </div>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
