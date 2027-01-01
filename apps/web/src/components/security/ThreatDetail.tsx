import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  Shield,
  ShieldCheck,
  ShieldOff,
  Trash2,
  Undo2,
} from "lucide-react";
import { fetchWithAuth } from "@/stores/auth";
import { formatDateTime as formatUserDateTime } from "@/lib/dateTimeFormat";
import { formatNumber, friendlyFetchError } from "@/lib/utils";
import { errorKindOf, HttpError, throwIfNotOk, type LoadErrorKind } from "@/lib/httpError";
import { runAction, ActionError } from "@/lib/runAction";
import type { ThreatActionFailure, YaraThreatRuleView } from "@breeze/shared";
import { showToast } from "../shared/Toast";
import AccessDenied from "../shared/AccessDenied";
import { ReadRegion, useRead } from "../shared/states";
import { deviceDisplayLabel, deviceLabelWithHostname } from "../../lib/deviceDisplayLabel";
import ThreatRulePanel from "./ThreatRulePanel";
import { threatStatusLabel } from "./securityLabels";
import {
  ThreatActionDialog,
  threatActionLabel,
  type ThreatActionRequest,
} from "./ThreatActionDialog";
import {
  hasThreatRequest,
  runThreatRequest,
  threatRequestKey,
  useThreatRequests,
} from "./threatRequests";
import { getThreatDetails } from "./detectionRules/ruleSetsApi";
import { offeredThreatActions, type BreezeThreatAction } from "./threatActions";
import { SEVERITY_CHIP } from "../shared/chipTones";

type ThreatSeverity = "low" | "medium" | "high" | "critical";
type ThreatStatus = "active" | "quarantined" | "removed" | "restored";
type ThreatDetailData = {
  id: string;
  deviceId: string;
  orgId?: string;
  deviceName: string;
  deviceDisplayName?: string | null;
  name: string;
  category: string;
  severity: ThreatSeverity;
  status: ThreatStatus;
  detectedAt: string;
  filePath: string;
  providerId?: string;
  provider?: { id?: string; name?: string } | null;
  removedAt?: string | null;
  restoredAt?: string | null;
};
type TimelineEvent = {
  id: string;
  title: string;
  description: string;
  // Null when the API has no record of when it happened; never invent one.
  timestamp: string | null;
  icon: ComponentType<{
    className?: string;
  }>;
};
/** Defender found it and holds the file (#3695): no Breeze rule fired. */
const isDefenderThreat = (threat: ThreatDetailData) => threat.providerId === "windows_defender";
/**
 * Breeze can restore only a file that it moved itself. Defender does not say
 * where it keeps a file, so the server refuses that restore.
 */
const offeredFor = (threat: ThreatDetailData, rule: YaraThreatRuleView | null) =>
  offeredThreatActions(threat.status).filter(
    (action) => action !== "restore" || !isDefenderThreat(threat) || Boolean(rule?.quarantinedTo),
  );
const ACTION_ICON = { quarantine: Shield, restore: CheckCircle2, remove: Trash2 };
const severityBadge: Record<ThreatSeverity, string> = {
  low: SEVERITY_CHIP.low,
  medium: SEVERITY_CHIP.medium,
  high: SEVERITY_CHIP.high,
  critical: SEVERITY_CHIP.critical,
};
interface ThreatDetailProps {
  threatId?: string;
  timezone?: string;
}
const RELATED_SHOWN_MAX = 5;
type RelatedThreats = {
  /** The device's other threats that the answer held, not all of them shown. */
  items: ThreatDetailData[];
  /** How many other threats the device has; null when the answer does not say. */
  total: number | null;
};
const NO_RELATED: RelatedThreats = { items: [], total: null };
/** null: the read failed. */
const readRelated = async (
  threat: ThreatDetailData,
): Promise<RelatedThreats | null> => {
  try {
    const res = await fetchWithAuth(
      `/security/threats/${encodeURIComponent(threat.deviceId)}?limit=100`,
      // Not the selected organization: that one can leave this device's threats out.
      { orgIdOverride: threat.orgId },
    );
    throwIfNotOk(res);
    const payload = await res.json();
    if (!Array.isArray(payload.data)) return null;
    const rows = payload.data as ThreatDetailData[];
    const items = rows.filter((item) => item.id !== threat.id);
    const total = payload.pagination?.total;
    // This threat is one of the device's own, so the rest is one fewer. A list
    // that does not count even this one says nothing about the others.
    return {
      items,
      total:
        typeof total === "number" && total > 0
          ? Math.max(total - 1, items.length)
          : null,
    };
  } catch (err) {
    console.error("[ThreatDetail] related threats:", err);
    return null;
  }
};
const formatThreatDate = (value: string, timezone?: string): string => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatUserDateTime(date, { timeZone: timezone });
};
const timelineOf = (
  threat: ThreatDetailData,
  t: TFunction<"security">,
  detected = `${threat.name} was detected on ${deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName)}.`,
): TimelineEvent[] => {
  const events: TimelineEvent[] = [
    {
      id: `${threat.id}-detected`,
      title: t("securityThreatDetail.threatDetected"),
      description: detected,
      timestamp: threat.detectedAt,
      icon: AlertTriangle,
    },
  ];
  // Only events with a real record. The API does not stamp quarantine time
  // (quarantine leaves resolved_at null), so that entry shows the reported
  // state without a timestamp; removal is stamped by `removedAt`, a restore by
  // `restoredAt`.
  if (threat.status === "quarantined") {
    events.push({
      id: `${threat.id}-quarantined`,
      title: t("securityThreatDetail.threatQuarantined"),
      description: t(
        "securityThreatDetail.threatWasMovedToQuarantineByPolicy",
      ),
      timestamp: null,
      icon: ShieldOff,
    });
  }
  if (threat.status === "removed") {
    events.push({
      id: `${threat.id}-removed`,
      title: t("securityThreatDetail.threatRemoved"),
      description: t(
        "securityThreatDetail.threatFileWasRemovedFromEndpointStorage",
      ),
      timestamp: threat.removedAt ?? null,
      icon: ShieldCheck,
    });
  }
  if (threat.status === "restored") {
    events.push({
      id: `${threat.id}-restored`,
      title: t("securityThreatDetail.fileRestored"),
      description: t("securityThreatDetail.fileWasPutBack"),
      timestamp: threat.restoredAt ?? null,
      icon: Undo2,
    });
  }
  return events;
};
const FRAME = "rounded-lg border bg-card p-6 shadow-xs";
/** A long name breaks in place of making the panel around it wider. */
const NARROW = "min-w-0 wrap-anywhere";
type PartProps = {
  timezone?: string;
  /** False inside another panel, which has the frame. */
  framed?: boolean;
};
const PartHeading = ({ framed, children }: { framed: boolean; children: ReactNode }) =>
  framed ? (
    <h2 className="text-lg font-semibold">{children}</h2>
  ) : (
    <h3 className="text-sm font-semibold">{children}</h3>
  );
function ThreatTimeline({ events, timezone, framed = true }: PartProps & { events: TimelineEvent[] }) {
  const { t } = useTranslation("security");
  return (
    <div className={framed ? FRAME : undefined}>
      <div className="flex items-center justify-between">
        <PartHeading framed={framed}>{t("securityThreatDetail.timeline")}</PartHeading>
        {framed && <Clock className="h-5 w-5 text-muted-foreground" />}
      </div>
      <div className="mt-4 space-y-4">
        {events.map((event) => (
          <div
            key={event.id}
            className="flex items-start gap-4 rounded-md border bg-muted/30 px-4 py-3"
          >
            <div className="rounded-full border bg-background p-2">
              <event.icon className="h-4 w-4 text-muted-foreground" />
            </div>
            <div className={framed ? undefined : NARROW}>
              <p className="text-sm font-medium">{event.title}</p>
              <p className="text-xs text-muted-foreground">
                {event.description}
              </p>
              {event.timestamp && (
                <p className="text-xs text-muted-foreground">
                  {formatThreatDate(event.timestamp, timezone)}
                </p>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
/** `related` null: the read failed. */
function RelatedThreatsPanel({ related, timezone, framed = true }: PartProps & { related: RelatedThreats | null }) {
  const { t } = useTranslation("security");
  return (
    <div className={framed ? FRAME : undefined} data-testid="security-threat-related">
      <PartHeading framed={framed}>{t("securityThreatDetail.relatedThreats")}</PartHeading>
      <p className="text-sm text-muted-foreground">
        {t("securityThreatDetail.otherDetectionsOnThisDevice")}
      </p>
      <div className="mt-4 space-y-3">
        {related === null ? (
          <p data-testid="security-threat-related-error" role="alert" className="text-sm text-destructive">
            {t("securityThreatDetail.relatedLoadFailed")}
          </p>
        ) : related.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {related.total === 0
              ? t("securityThreatDetail.noRelatedThreats")
              : t("securityThreatDetail.noneAmongThreatsRead")}
          </p>
        ) : (
          related.items.slice(0, RELATED_SHOWN_MAX).map((item) => (
            <div
              key={item.id}
              className="flex items-center justify-between rounded-md border bg-muted/30 px-4 py-3"
            >
              <div className={framed ? undefined : NARROW}>
                <p className="text-sm font-medium">{item.name}</p>
                <p className="text-xs text-muted-foreground">
                  {formatThreatDate(item.detectedAt, timezone)}
                </p>
              </div>
              <span
                className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${severityBadge[item.severity]}`}
              >
                {framed ? item.severity : t(/* i18n-dynamic */ `securityThreatList.${item.severity}`)}
              </span>
            </div>
          ))
        )}
        {related !== null &&
          related.items.length > 0 &&
          related.total !==
            Math.min(related.items.length, RELATED_SHOWN_MAX) && (
            <p className="text-xs text-muted-foreground">
              {related.total === null
                ? t("securityThreatDetail.moreRelatedPossible")
                : t("securityThreatDetail.relatedShownOfTotal", {
                    shown: formatNumber(
                      Math.min(
                        related.items.length,
                        RELATED_SHOWN_MAX,
                      ),
                    ),
                    total: formatNumber(related.total),
                  })}
            </p>
          )}
      </div>
    </div>
  );
}
/**
 * What only a Breeze threat has: the rule that found it, its timeline and the
 * other threats of its device, without the frame of the page. Give it a new
 * `version` to read them again.
 */
export function ThreatDetailParts({ threatId, version = "", label, errorTitle, detectedOn, testId }: {
  threatId: string;
  version?: string;
  label: string;
  errorTitle: string;
  /** The sentence of the first step of the timeline, in the language of the viewer. */
  detectedOn: (threat: string, device: string) => string;
  testId: string;
}) {
  const { t } = useTranslation("security");
  const read = useRead(`${threatId}/${version}`, async () => {
    const details = await getThreatDetails(threatId);
    const threat = details.threat as unknown as ThreatDetailData;
    return { threat, rule: details.rule ?? null, related: await readRelated(threat) };
  });
  return (
    <ReadRegion read={read} label={label} errorTitle={errorTitle} layout="block" size="sm" testId={testId}>
      {({ threat, rule, related }) => (
        <div className="space-y-6">
          {rule && <ThreatRulePanel rule={rule} framed={false} />}
          <ThreatTimeline events={timelineOf(threat, t, detectedOn(threat.name, deviceDisplayLabel(threat.deviceDisplayName, threat.deviceName)))} framed={false} />
          <RelatedThreatsPanel related={related} framed={false} />
        </div>
      )}
    </ReadRegion>
  );
}
export default function ThreatDetail({
  threatId,
  timezone,
}: ThreatDetailProps) {
  const { t } = useTranslation("security");
  const [threat, setThreat] = useState<ThreatDetailData | null>(null);
  // null = the related-threats read failed (shown as an error, not as "none").
  const [relatedThreats, setRelatedThreats] = useState<RelatedThreats | null>(NO_RELATED);
  const [rule, setRule] = useState<YaraThreatRuleView | null>(null);
  const [failure, setFailure] = useState<ThreatActionFailure | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [loading, setLoading] = useState(true);
  const [request, setRequest] = useState<ThreatActionRequest | null>(null);
  const inFlight = useThreatRequests();
  const acting = threat !== null && inFlight.has(threatRequestKey(threat.id));
  const readSeq = useRef(0);
  const [error, setError] = useState<string>();
  const [errorKind, setErrorKind] = useState<LoadErrorKind>("none");
  const fetchThreat = useCallback(async () => {
    // Only the newest read may write: an answer for an earlier threat can come later.
    const seq = ++readSeq.current;
    const isCurrent = () => seq === readSeq.current;
    setRequest(null);
    setLoading(true);
    setError(undefined);
    setErrorKind("none");
    setNotFound(false);
    // Never show the previous threat (or its rule) under a new load's error.
    setThreat(null);
    setRule(null);
    if (!threatId) {
      setThreat(null);
      setRule(null);
      setRelatedThreats(NO_RELATED);
      setLoading(false);
      return;
    }
    // The selected threat comes from its own /details read (#6267 W04-5). The
    // related ones are read by its device: a page of every device's threats
    // could leave this device's out and still look like "none".
    try {
      const details = await getThreatDetails(threatId);
      if (!isCurrent()) return;
      const selected = details.threat as unknown as ThreatDetailData;
      setThreat(selected);
      setRule(details.rule ?? null);
      setFailure(details.lastActionFailure ?? null);
      // A failed related read is surfaced, never shown as "no related threats".
      const related = await readRelated(selected);
      if (isCurrent()) setRelatedThreats(related);
    } catch (err) {
      if (!isCurrent()) return;
      // HttpError keeps the status, so a 403 renders AccessDenied and a 404
      // is "not found" — never another threat picked from the list (#2472).
      if (err instanceof HttpError && err.status === 404) {
        setThreat(null);
        setRule(null);
        setNotFound(true);
        return;
      }
      const kind = errorKindOf(err);
      setErrorKind(kind);
      // 'denied' renders AccessDenied, which supplies its own copy.
      if (kind === "other") setError(friendlyFetchError(err));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [threatId]);
  useEffect(() => {
    fetchThreat();
  }, [fetchThreat]);
  const fetchThreatRef = useRef(fetchThreat);
  fetchThreatRef.current = fetchThreat;
  const threatActionSuccessMessage: Record<BreezeThreatAction, string> = {
    quarantine: t("securityThreatDetail.quarantineQueued"),
    restore: t("securityThreatDetail.restoreQueued"),
    remove: t("securityThreatDetail.removeQueued"),
  };
  const failureMessage: Record<BreezeThreatAction, string> = {
    quarantine: t("securityThreatDetail.quarantineFailed"),
    restore: t("securityThreatDetail.restoreFailed"),
    remove: t("securityThreatDetail.removeFailed"),
  };
  const ask = (action: BreezeThreatAction) => {
    if (!threat || hasThreatRequest(threatRequestKey(threat.id))) return;
    setRequest({ action, targets: [{ ...threat, threatName: threat.name }] });
  };
  const performThreatAction = async (id: string, action: BreezeThreatAction) => {
    setError(undefined);
    try {
      await runThreatRequest(threatRequestKey(id), async () => {
        await runAction({
          request: () =>
            fetchWithAuth(`/security/threats/${id}/${action}`, { method: "POST" }),
          errorFallback: t("securityThreatDetail.actionFailed"),
          successMessage: threatActionSuccessMessage[action],
        });
      });
      await fetchThreatRef.current();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // let the auth redirect handle it
      if (!(err instanceof ActionError)) showToast({ message: String(err), type: "error" });
    }
  };
  const timeline = useMemo(() => (threat ? timelineOf(threat, t) : []), [threat, t]);
  const formatDateTime = (value: string): string => formatThreatDate(value, timezone);
  if (loading) {
    return (
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("securityThreatDetail.loadingThreatDetails")}
        </div>
      </div>
    );
  }
  // A 403 is terminal for this user — a retry hits the same permission gate. Stop
  // before the detail panels: falling through would paint the "no threat
  // selected" empty state and tell someone who may not see the data that
  // nothing was found. Fabricated emptiness is worse than an error. (#2472)
  if (errorKind === "denied") {
    return (
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <AccessDenied testId="security-threat-detail-denied" />
      </div>
    );
  }
  if (!threat) {
    return (
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        {notFound ? (
          <p data-testid="security-threat-detail-not-found" className="text-sm text-muted-foreground">
            {t("securityThreatDetail.notFound")}
          </p>
        ) : error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t("securityThreatDetail.noThreatSelected")}
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="space-y-6">
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}

      <div className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold">
          {t("securityThreatDetail.threatDetail")}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t("securityThreatDetail.investigateContainAndResolveThisDetection")}
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-lg font-semibold">{threat.name}</h2>
                <p className="text-sm capitalize text-muted-foreground">
                  {threat.category}
                </p>
              </div>
              <span
                className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-semibold ${severityBadge[threat.severity]}`}
              >
                {t(/* i18n-dynamic */ `securityThreatList.${threat.severity}`)}
              </span>
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div>
                <p className="text-xs uppercase text-muted-foreground">
                  {t("securityThreatDetail.filePath")}
                </p>
                <p className="text-sm font-medium">{threat.filePath || "-"}</p>
              </div>
              <div>
                <p className="text-xs uppercase text-muted-foreground">
                  {t("securityThreatDetail.provider")}
                </p>
                <p className="text-sm font-medium">
                  {threat.provider?.name ??
                    threat.providerId ??
                    t("securityThreatDetail.providerUnknown")}
                </p>
              </div>
              <div>
                <p className="text-xs uppercase text-muted-foreground">
                  {t("securityThreatDetail.detected")}
                </p>
                <p className="text-sm font-medium">
                  {formatDateTime(threat.detectedAt)}
                </p>
              </div>
              <div>
                <p className="text-xs uppercase text-muted-foreground">
                  {t("securityThreatDetail.status")}
                </p>
                <p className="text-sm font-medium">
                  {threatStatusLabel(threat.status, t)}
                </p>
              </div>
              <div className="sm:col-span-2">
                <p className="text-xs uppercase text-muted-foreground">
                  {t("securityThreatDetail.threatID")}
                </p>
                <p className="text-sm font-medium">{threat.id}</p>
              </div>
            </div>
            <div className="mt-6 flex flex-wrap gap-3">
              {offeredFor(threat, rule).map((action) => {
                const Icon = ACTION_ICON[action];
                return (
                  <button
                    key={action}
                    type="button"
                    // Not `disabled`: the question returns the focus here.
                    aria-disabled={acting}
                    title={acting ? t("threatActionDialog.threatInFlight") : undefined}
                    onClick={() => ask(action)}
                    className="inline-flex items-center gap-2 rounded-md border bg-background px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                  >
                    {acting ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Icon className="h-4 w-4" />
                    )}
                    {threatActionLabel(t, action)}
                  </button>
                );
              })}
            </div>
            {/* Only while the action can be tried again: after that it is history. */}
            {failure && offeredFor(threat, rule).includes(failure.action) && (
              <div
                data-testid="security-threat-action-failure"
                className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm"
              >
                <p className="font-medium text-destructive">{failureMessage[failure.action]}</p>
                <p className="break-words">
                  {failure.error || t("securityThreatDetail.failedWithoutReason")}
                </p>
                <p className="text-xs text-muted-foreground">{formatDateTime(failure.at)}</p>
              </div>
            )}
          </div>

          <ThreatTimeline events={timeline} timezone={timezone} />
        </div>

        <div className="space-y-6">
          <div className="rounded-lg border bg-card p-6 shadow-xs">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold">
                {t("securityThreatDetail.deviceInfo")}
              </h2>
              <ShieldCheck className="h-5 w-5 text-muted-foreground" />
            </div>
            <div className="mt-4 space-y-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">
                  {t("securityThreatDetail.device")}
                </span>
                <span className="font-medium">{deviceLabelWithHostname(threat.deviceDisplayName, threat.deviceName)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">
                  {t("securityThreatDetail.threatStatus")}
                </span>
                <span className="font-medium">{threatStatusLabel(threat.status, t)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-muted-foreground">
                  {t("securityThreatDetail.severity")}
                </span>
                <span className="font-medium">
                  {t(/* i18n-dynamic */ `securityThreatList.${threat.severity}`)}
                </span>
              </div>
            </div>
          </div>

          {rule && !isDefenderThreat(threat) && <ThreatRulePanel rule={rule} />}

          <RelatedThreatsPanel related={relatedThreats} timezone={timezone} />
        </div>
      </div>
      {request && (
        <ThreatActionDialog
          request={request}
          onClose={() => setRequest(null)}
          onConfirm={() => {
            setRequest(null);
            void performThreatAction(request.targets[0].id, request.action as BreezeThreatAction);
          }}
        />
      )}
    </div>
  );
}
