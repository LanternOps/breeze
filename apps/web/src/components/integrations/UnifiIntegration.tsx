import { AlertTriangle, CheckCircle2, Loader2, Unplug } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import "@/lib/i18n";
import { ErrorState, StateRegion } from "../shared/states";
import { IntegrationPanelHeader } from "./IntegrationPanelHeader";
import { useUnifiIntegration } from "./unifi/useUnifiIntegration";
import ConnectionChooser from "./unifi/ConnectionChooser";
import ConnectedSummaryCard from "./unifi/ConnectedSummaryCard";
import ControllersCard from "./unifi/ControllersCard";
import SiteMappingCard from "./unifi/SiteMappingCard";
import TelemetryCollectorsCard from "./unifi/TelemetryCollectorsCard";
import TelemetryViewerCard from "./unifi/TelemetryViewerCard";
import SyncHistoryCard from "./unifi/SyncHistoryCard";
import ApiKeysCard from "./unifi/ApiKeysCard";

export default function UnifiIntegration() {
  const { t } = useTranslation("integrations");
  // The hook reads once when it is mounted, so Retry mounts it again.
  const [attempt, setAttempt] = useState(0);
  return (
    <StateRegion label={t("unifiIntegration.unifiNetwork")}>
      <UnifiPanel key={attempt} onRetry={() => setAttempt((n) => n + 1)} />
    </StateRegion>
  );
}

function UnifiPanel({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation("integrations");
  const {
    isOrgScoped,
    status,
    apiKey,
    setApiKey,
    connectMode,
    setConnectMode,
    accountLabel,
    setAccountLabel,
    loading,
    loadError,
    connecting,
    syncing,
    disconnecting,
    hosts,
    hostsLoading,
    hostsError,
    hostsRejectedKeys,
    hostsComplete,
    hostKeys,
    savedMappings,
    mappingsState,
    loadDetails,
    handleKeysChanged,
    selection,
    setSelection,
    savingMappings,
    syncRuns,
    collectors,
    agents,
    agentsTruncated,
    translateDeviceStatus,
    collectorDrafts,
    savingCollector,
    removingCollector,
    selfHostedCollectors,
    controllerSites,
    controllerDraft,
    setControllerDraft,
    registeringController,
    savingControllerMappings,
    telemetrySite,
    telemetry,
    telemetryLoading,
    telemetryError,
    detailsError,
    sitesByOrg,
    isConnected,
    isSelfHosted,
    isCloud,
    needsReauth,
    hasError,
    loadHosts,
    loadSelfHosted,
    updateDraft,
    handleSaveMappings,
    handleRegisterController,
    handleSaveControllerMappings,
    handleSaveCollector,
    handleRemoveCollector,
    handleLoadTelemetry,
    handleConnect,
    handleConnectSelfHosted,
    handleSync,
    handleDisconnect,
  } = useUnifiIntegration();

  // `loadError` also holds what an action answered; only one that is there when
  // a read ends says that the connection could not be read.
  const [readFailed, setReadFailed] = useState(false);
  const [wasLoading, setWasLoading] = useState(loading);
  if (wasLoading !== loading) {
    setWasLoading(loading);
    setReadFailed(!loading && loadError !== null);
  }

  if (isOrgScoped) {
    return (
      <div className="space-y-6" data-testid="unifi-panel">
        <Header />
        <p
          className="text-center text-sm text-muted-foreground"
          data-testid="unifi-org-scope"
        >
          {t("unifiIntegration.theUniFiNetworkIntegrationIsAvailableToPartner")}
        </p>
      </div>
    );
  }

  if (loading || (!status && !loadError)) {
    return (
      <div
        className="flex items-center gap-2 py-12 text-sm text-muted-foreground"
        data-state-loading=""
        data-testid="unifi-loading"
      >
        <Loader2 className="h-4 w-4 animate-spin" />{" "}
        {t("unifiIntegration.loadingUniFiStatus")}
      </div>
    );
  }

  // Without a status there is nothing to say about the connection. One from
  // before that said "not connected" may have been outdated by a connect.
  if (loadError && (!status || (readFailed && !isConnected))) {
    return (
      <div className="space-y-6" data-testid="unifi-panel">
        <Header />
        <ErrorState title={loadError} onRetry={onRetry} testId="unifi-load-error" />
      </div>
    );
  }

  return (
    <div className="space-y-6" data-testid="unifi-panel">
      <div className="flex items-center gap-3">
        <Header />
        {needsReauth ? (
          <span
            className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs text-amber-700"
            data-testid="unifi-status-reauth"
          >
            <AlertTriangle className="h-3.5 w-3.5" />{" "}
            {t("unifiIntegration.reconnectRequired")}
          </span>
        ) : hasError ? (
          <span
            className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-red-200 bg-red-50 px-3 py-1 text-xs text-red-700"
            data-testid="unifi-status-error"
          >
            <AlertTriangle className="h-3.5 w-3.5" />{" "}
            {t("unifiIntegration.syncError")}
          </span>
        ) : isConnected ? (
          <span
            className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-xs text-emerald-700"
            data-testid="unifi-status-connected"
          >
            <CheckCircle2 className="h-3.5 w-3.5" />{" "}
            {t("unifiIntegration.connected")}
          </span>
        ) : (
          <span
            className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs text-slate-600"
            data-testid="unifi-status-disconnected"
          >
            <Unplug className="h-3.5 w-3.5" /> {t("connectionCard.notConnected")}
          </span>
        )}
      </div>

      {loadError && (
        <p
          className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
          data-testid="unifi-load-error"
        >
          {loadError}
        </p>
      )}

      {detailsError && (
        <p
          className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
          data-testid="unifi-details-error"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" /> {detailsError}
        </p>
      )}

      {!isConnected && (
        <ConnectionChooser
          connectMode={connectMode}
          setConnectMode={setConnectMode}
          apiKey={apiKey}
          setApiKey={setApiKey}
          accountLabel={accountLabel}
          setAccountLabel={setAccountLabel}
          connecting={connecting}
          onConnect={handleConnect}
          onConnectSelfHosted={handleConnectSelfHosted}
        />
      )}

      {isConnected && status && (
        <ConnectedSummaryCard
          status={status}
          needsReauth={needsReauth}
          hasError={hasError}
          isCloud={isCloud}
          disconnecting={disconnecting}
          syncing={syncing}
          onSync={handleSync}
          onDisconnect={handleDisconnect}
        />
      )}

      {isSelfHosted && (
        <ControllersCard
          selfHostedCollectors={selfHostedCollectors}
          controllerDraft={controllerDraft}
          setControllerDraft={setControllerDraft}
          sitesByOrg={sitesByOrg}
          agents={agents}
          agentsTruncated={agentsTruncated}
          translateDeviceStatus={translateDeviceStatus}
          registeringController={registeringController}
          onRegisterController={handleRegisterController}
        />
      )}

      {isSelfHosted && (
        <SiteMappingCard
          variant="self_hosted"
          controllerSites={controllerSites}
          selection={selection}
          setSelection={setSelection}
          sitesByOrg={sitesByOrg}
          savingControllerMappings={savingControllerMappings}
          mappingsState={mappingsState}
          onRetryMappings={() => void loadSelfHosted()}
          onRefresh={loadSelfHosted}
          onSave={handleSaveControllerMappings}
        />
      )}

      {isCloud && (
        <ApiKeysCard
          keys={status?.keys ?? []}
          hosts={hosts ?? []}
          mappings={savedMappings}
          hostsComplete={hostsComplete && hosts !== null}
          onChanged={() => void handleKeysChanged()}
        />
      )}

      {isCloud && (
        <SiteMappingCard
          variant="cloud"
          hosts={hosts}
          hostsLoading={hostsLoading}
          hostsError={hostsError}
          hostsRejectedKeys={hostsRejectedKeys}
          hostsComplete={hostsComplete}
          hostKeys={hostKeys}
          selection={selection}
          setSelection={setSelection}
          sitesByOrg={sitesByOrg}
          savingMappings={savingMappings}
          mappingsState={mappingsState}
          onRetryMappings={() => void loadDetails()}
          onRefresh={loadHosts}
          onSave={handleSaveMappings}
        />
      )}

      {isCloud && hosts && hosts.length > 0 && (
        <TelemetryCollectorsCard
          hosts={hosts}
          collectors={collectors}
          collectorDrafts={collectorDrafts}
          agents={agents}
          agentsTruncated={agentsTruncated}
          sitesByOrg={sitesByOrg}
          translateDeviceStatus={translateDeviceStatus}
          savingCollector={savingCollector}
          updateDraft={updateDraft}
          onSaveCollector={handleSaveCollector}
          removingCollector={removingCollector}
          onRemoveCollector={handleRemoveCollector}
        />
      )}

      {isCloud && (
        <TelemetryViewerCard
          telemetrySite={telemetrySite}
          sitesByOrg={sitesByOrg}
          telemetryLoading={telemetryLoading}
          telemetryError={telemetryError}
          telemetry={telemetry}
          onLoadTelemetry={handleLoadTelemetry}
        />
      )}

      {isCloud && <SyncHistoryCard syncRuns={syncRuns} />}
    </div>
  );
}

function Header() {
  const { t } = useTranslation("integrations");
  return (
    <IntegrationPanelHeader
      icon={<span className="text-xs font-bold">UI</span>}
      title={t("unifiIntegration.unifiNetwork")}
      description={t(
        "unifiIntegration.discoverAndReconcileUniFiNetworkAssetsAcrossYour",
      )}
    />
  );
}
