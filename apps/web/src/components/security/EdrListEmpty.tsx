import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { useMayConnectIntegration } from "@/lib/connectIntegration";
import { fetchWithAuth } from "../../stores/auth";
import ReadFailed from "../shared/ReadFailed";
import { EmptyState, LoadingState, NoMatchState, readBody, useRead } from "../shared/states";

interface Props {
  id: "s1" | "huntress";
  provider: "SentinelOne" | "Huntress";
  /** The provider's status, which answers `integration: null` when there is no connection. */
  statusUrl: string;
  /** The provider's tab on the Integrations page. */
  integrationHref: string;
  /** What the list holds, in the plural (`NoMatchState`). */
  object: string;
  noneText: string;
  filtered: boolean;
  onClearFilters: () => void;
}

/** An empty provider list: a filter without a match, no connection, or a connected provider that found nothing. */
export default function EdrListEmpty({ id, provider, statusUrl, integrationHref, object, noneText, filtered, onClearFilters }: Props) {
  const { t } = useTranslation("security");
  const mayConnect = useMayConnectIntegration();
  const status = useRead(filtered ? null : statusUrl, async (url, signal) =>
    readBody<{ integration?: { id: string } | null }>(await fetchWithAuth(url, { signal })));
  if (filtered) return <NoMatchState object={object} onClearFilters={onClearFilters} testId={`${id}-no-match`} />;
  if (status.data === null && status.error === null)
    return <LoadingState layout="block" testId={`${id}-connection-loading`} />;
  if (status.data?.integration === null)
    return (
      <EmptyState
        title={t("securityEdrPage.notConnectedTitle", { provider })}
        description={mayConnect ? t("securityEdrPage.notConnectedDescription", { provider }) : undefined}
        testId={`${id}-not-connected`}
        action={mayConnect ? (
          <a
            href={integrationHref}
            data-testid={`${id}-connect`}
            className="inline-flex items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t("securityEdrPage.connectProvider", { provider })}
          </a>
        ) : undefined}
      />
    );
  return (
    <div className="space-y-3">
      {status.error && status.error.kind !== "forbidden" && (
        <ReadFailed
          variant="warning"
          message={t("securityEdrSummaryPanel.providerFailed", { provider })}
          onRetry={status.reload}
          testId={`${id}-connection-failed`}
          retryTestId={`${id}-connection-retry`}
        />
      )}
      <EmptyState
        title={noneText}
        description={status.error?.kind === "forbidden" ? t("securityEdrSummaryPanel.providerDenied", { provider }) : undefined}
        testId={`${id}-none`}
      />
    </div>
  );
}
