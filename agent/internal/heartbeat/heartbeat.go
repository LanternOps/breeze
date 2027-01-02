package heartbeat

import (
	"cmp"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	neturl "net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/shirou/gopsutil/v3/host"

	"github.com/breeze-rmm/agent/internal/audit"
	"github.com/breeze-rmm/agent/internal/authstate"
	"github.com/breeze-rmm/agent/internal/backupipc"
	"github.com/breeze-rmm/agent/internal/cmdstore"
	"github.com/breeze-rmm/agent/internal/collectors"
	"github.com/breeze-rmm/agent/internal/collectors/hwhealth"
	"github.com/breeze-rmm/agent/internal/collectors/networkcontext"
	"github.com/breeze-rmm/agent/internal/collectors/workloads"
	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/desktopfence"
	"github.com/breeze-rmm/agent/internal/ech"
	"github.com/breeze-rmm/agent/internal/elevaccount"
	"github.com/breeze-rmm/agent/internal/etwlua"
	"github.com/breeze-rmm/agent/internal/executor"
	"github.com/breeze-rmm/agent/internal/flashguard"
	"github.com/breeze-rmm/agent/internal/health"
	"github.com/breeze-rmm/agent/internal/helper"
	"github.com/breeze-rmm/agent/internal/hostpolicy"
	"github.com/breeze-rmm/agent/internal/httputil"
	"github.com/breeze-rmm/agent/internal/inbox"
	"github.com/breeze-rmm/agent/internal/ipc"
	"github.com/breeze-rmm/agent/internal/isolation"
	"github.com/breeze-rmm/agent/internal/logging"
	"github.com/breeze-rmm/agent/internal/mgmtdetect"
	"github.com/breeze-rmm/agent/internal/monitoring"
	"github.com/breeze-rmm/agent/internal/mtls"
	"github.com/breeze-rmm/agent/internal/netattach"
	"github.com/breeze-rmm/agent/internal/networkdiagnostic"
	"github.com/breeze-rmm/agent/internal/observability"
	"github.com/breeze-rmm/agent/internal/offload"
	"github.com/breeze-rmm/agent/internal/onedrivehelper"
	"github.com/breeze-rmm/agent/internal/pamdecline"
	"github.com/breeze-rmm/agent/internal/pamlifetime"
	"github.com/breeze-rmm/agent/internal/parked"
	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/peripheral"
	"github.com/breeze-rmm/agent/internal/privilege"
	"github.com/breeze-rmm/agent/internal/prompthost"
	"github.com/breeze-rmm/agent/internal/promptidentity"
	"github.com/breeze-rmm/agent/internal/remote/desktop"
	"github.com/breeze-rmm/agent/internal/remote/desktop/x11"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/restartsuspend"
	rollbackstate "github.com/breeze-rmm/agent/internal/rollback"
	"github.com/breeze-rmm/agent/internal/secmem"
	"github.com/breeze-rmm/agent/internal/security"
	"github.com/breeze-rmm/agent/internal/sessionbroker"
	"github.com/breeze-rmm/agent/internal/state"
	"github.com/breeze-rmm/agent/internal/terminal"
	"github.com/breeze-rmm/agent/internal/tpmattest"
	"github.com/breeze-rmm/agent/internal/tunnel"
	"github.com/breeze-rmm/agent/internal/updater"
	"github.com/breeze-rmm/agent/internal/wakeconfig"
	"github.com/breeze-rmm/agent/internal/websocket"
	"github.com/breeze-rmm/agent/internal/workerpool"
	"github.com/breeze-rmm/agent/pkg/api"
	"github.com/breeze-rmm/agent/pkg/httpguard"
)

var log = logging.L("heartbeat")
var desktopSessionIDPattern = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`) })

const backupProbeThreshold = 10 // keep in sync with agent/cmd/breeze-watchdog

// FINAL-REVIEW I10: slack allowed on the LOCAL comparison against the
// server-supplied pending-activation deadline, so an agent with a fast clock
// doesn't discard every pending certificate before it can be confirmed. The
// server-side window is 15 minutes (PENDING_ACTIVATION_TTL_MS) and the server
// answers 410 when it has genuinely closed, so this only avoids a pointless
// round-trip and can be generous.
const pendingActivationClockSkew = 10 * time.Minute

// FINAL-REVIEW I2: how close to expiry an active mTLS certificate may get
// before the agent initiates renewal ITSELF, rather than waiting for the
// server's `renewCert` heartbeat signal. See maybeSelfInitiateCertRenewal.
const selfInitiatedRenewalLeadTime = 24 * time.Hour

type HeartbeatPayload struct {
	Containment         *ContainmentReport     `json:"containment,omitempty"`
	NetworkContextV1    *networkcontext.Report `json:"networkContextV1,omitempty"`
	NetworkContextReset *NetworkContextReset   `json:"networkContextReset,omitempty"`

	// NetworkAttachmentsV1 is absent on any beat without a fresh, unsent
	// report (see netAttachReporter); the server reads absence as "no change"
	// (#12369).
	NetworkAttachmentsV1 *netattach.Report `json:"networkAttachmentsV1,omitempty"`

	Metrics             *collectors.SystemMetrics  `json:"metrics,omitempty"`
	MetricsAvailable    *bool                      `json:"metricsAvailable,omitempty"`
	Status              string                     `json:"status"`
	AgentVersion        string                     `json:"agentVersion"`
	RollbackObservation *rollbackstate.Observation `json:"rollbackObservation,omitempty"`
	// RestartBitLockerEvents are BitLocker restart-suspend outcomes (#12321),
	// oldest first, resent until the server acknowledges them.
	RestartBitLockerEvents []restartsuspend.Event `json:"restartBitLockerEvents,omitempty"`
	IPHistoryUpdate        *IPHistoryUpdate       `json:"ipHistoryUpdate,omitempty"`
	PendingReboot          bool                   `json:"pendingReboot"`
	// RebootStatus is the scheduled-restart snapshot from RebootManager
	// (#3207 W5). Sent unconditionally — NO omitempty — for the same reason
	// SecurityCapabilities below is: the server has to tell an old agent (the
	// key absent from the JSON body entirely) apart from a capable agent
	// reporting that nothing is scheduled (an explicit null). Absent means "no
	// news, keep what you have"; null means "the restart was cancelled or has
	// already fired, clear it". Collapsing those two would strand a cancelled
	// restart on the device page forever, or let every pre-#3207 agent in the
	// fleet wipe the console's view on its next beat.
	RebootStatus *RebootStatusReport `json:"rebootStatus"`
	// RebootDropped is a pending restart the agent's restore did not perform
	// (#12833); omitted when there is none.
	RebootDropped *RebootDroppedReport `json:"rebootDropped,omitempty"`
	LastUser      string               `json:"lastUser,omitempty"`
	UptimeSeconds int64                `json:"uptime,omitempty"`
	DeviceRole    string               `json:"deviceRole,omitempty"`
	// Orthogonal virtualization attribute (issue #1387). IsVirtual is a
	// pointer so an old-agent omission (nil) is distinguishable from a
	// genuine "physical" report (false) — the server only overwrites the
	// stored value when the agent actually sends one.
	IsVirtual              *bool                          `json:"isVirtual,omitempty"`
	VirtualizationPlatform string                         `json:"virtualizationPlatform,omitempty"`
	HealthStatus           *health.AgentHealthObservation `json:"healthStatus,omitempty"`
	DroppedLogs            int64                          `json:"droppedLogs,omitempty"`
	// LogShipping is absent when no shipper runs (unknown); see logship_payload.go.
	LogShipping   *LogShippingPayload `json:"logShipping,omitempty"`
	HelperVersion string              `json:"helperVersion,omitempty"`
	// HelperCapabilities is caller-verification readiness (#6354 W02): the
	// console logins whose Assist helper can render a card right now. Always
	// sent so a false report replaces an earlier true one; servers that do
	// not know the key strip it.
	HelperCapabilities callerHelperCapabilities `json:"helperCapabilities"`
	// HelperInstallIssue is a Breeze Assist install problem the agent is stuck
	// on (helper.InstallIssue* codes, #6925), e.g. enabled but not installed
	// with no helper version offered. Omitted when there is none, so older
	// servers (which strip unknown keys) and healthy devices send nothing.
	HelperInstallIssue string `json:"helperInstallIssue,omitempty"`
	// ECHActive is true while the most recent successful TLS dial to the
	// control plane was accepted over Encrypted Client Hello (#8869): wire
	// truth, not the dialer's mode, and it stays true after ECH is switched
	// off until a plain dial succeeds. FilterSignatureSeenAt is when a network
	// filter last answered the TLS handshake with plaintext HTTP (RFC 3339
	// UTC), omitted once a plain handshake has succeeded since. Both
	// omitempty: a healthy device sends neither, and older servers strip the
	// unknown keys.
	ECHActive             bool   `json:"echActive,omitempty"`
	FilterSignatureSeenAt string `json:"filterSignatureSeenAt,omitempty"`
	// ControlPlaneBlock is the current or undelivered control-plane block
	// episode (#8868): what answered in place of the server (a network
	// filter's plaintext reply, a captive portal, an untrusted certificate).
	// Set by doHeartbeatPost from the persisted tracker, so the primary POST
	// and the backup probe both carry a fresh snapshot. Omitted when there is
	// none; an older API strips the key.
	ControlPlaneBlock *ControlPlaneBlockReport `json:"controlPlaneBlock,omitempty"`
	WatchdogVersion   string                   `json:"watchdogVersion,omitempty"`
	// WatchdogInstall describes a watchdog that is NOT installed and is being
	// (or will not be) repaired (#8619). Omitted on a healthy host. Closed
	// enums only; an API that predates it strips the unknown key.
	WatchdogInstall           *WatchdogInstallReport `json:"watchdogInstall,omitempty"`
	BackupVersion             string                 `json:"backupVersion,omitempty"`
	RollbackComponentVersions map[string]string      `json:"rollbackComponentVersions,omitempty"`
	// BackupReadProtocolVersion is the brokered storage-read protocol the
	// INSTALLED backup helper reports (breeze-backup --protocol-info), never
	// inferred from this agent's own version. Always present, set through
	// setBackupProtocols:
	//   - a number (including 0) when the helper answered. A helper that
	//     predates the flag answers 0.
	//   - JSON null when the probe got no answer (helper not installed yet,
	//     crashed, timed out, unreadable output). The server then keeps what
	//     it last stored instead of reading a drop to 0.
	// An agent older than this contract omits the fields entirely, which the
	// server reads as 0. A server older than this contract reads null as
	// absent, i.e. 0, which is what this agent used to send.
	BackupReadProtocolVersion *int `json:"backupReadProtocolVersion"`
	// BackupIntegrityProtocolVersion and BackupWriteProtocolVersion are the
	// snapshot integrity and brokered storage-write protocols the same
	// installed helper reports, under the same rules.
	BackupIntegrityProtocolVersion *int `json:"backupIntegrityProtocolVersion"`
	BackupWriteProtocolVersion     *int `json:"backupWriteProtocolVersion"`
	// BackupHypervCheckpointProtocolVersion is the installed helper's Hyper-V
	// checkpoint capability (#13125 W06), under the same rules: a number when
	// the helper answered (absent in an older helper's answer = 0), null
	// when the probe got no answer. A server that predates it strips the key.
	BackupHypervCheckpointProtocolVersion *int `json:"backupHypervCheckpointProtocolVersion"`
	// BackupManifestProtocolVersion is the installed helper's segmented
	// manifest read capability. A failed probe explicitly clears it with null.
	BackupManifestProtocolVersion *int `json:"backupManifestProtocolVersion"`
	BackupSeedProtocolVersion     *int `json:"backupSeedProtocolVersion"`
	BackupSeedAutoSlice           bool `json:"backupSeedAutoSlice,omitempty"`
	// ServerURL is the control-plane base URL this heartbeat is POSTed to
	// (#2288). Set per-attempt in postHeartbeat, so a backup probe reports
	// the backup URL and the device row shows real fleet position.
	ServerURL      string              `json:"serverUrl,omitempty"`
	TCCPermissions *ipc.TCCStatus      `json:"tccPermissions,omitempty"`
	DesktopAccess  *DesktopAccessState `json:"desktopAccess,omitempty"`
	Hostname       string              `json:"hostname,omitempty"`
	OSVersion      string              `json:"osVersion,omitempty"`
	OSBuild        string              `json:"osBuild,omitempty"`
	IsHeadless     bool                `json:"isHeadless"`
	// HelperLifecycleMode is the resolved helper spawn mode ("always-on" |
	// "on-demand"); on-demand means the host was detected (or configured) as
	// an RD Session Host and the UI should offer session targeting. Empty
	// when no lifecycle manager runs (non-Windows, non-service).
	HelperLifecycleMode string `json:"helperLifecycleMode,omitempty"`
	// Current-state power/battery telemetry (#2142). Pointer + omitempty so an
	// old agent (or a platform that can't report power state) omits the field
	// and the server keeps whatever it last knew rather than clobbering it.
	Battery *collectors.BatteryInfo `json:"battery,omitempty"`
	// OneDrive helper state (Phase 2). Nil until a config has been applied on a
	// Windows box — omitempty then drops the field entirely.
	OneDriveDeviceState *onedrivehelper.DeviceState `json:"onedriveDeviceState,omitempty"`
	// Agent's own Go runtime memory gauges (#2389). Collected every heartbeat
	// (runtime.ReadMemStats is microseconds) so fleet-wide agent memory leaks
	// are visible from the server without shell access to the device.
	AgentRuntime *collectors.RuntimeStats `json:"agentRuntime,omitempty"`
	// SecurityCapabilities declares the outbound-network-policy capability
	// handshake (Wave 6 Task 4, security remediation). Sent unconditionally
	// (no omitempty) so the server can tell an old agent (the whole object
	// absent from the JSON body) from a capable one that declares version 0
	// — which this build never does, but the server must not assume "object
	// present" implies "version 1" either. See SecurityCapabilities below.
	SecurityCapabilities SecurityCapabilities `json:"securityCapabilities"`
	// AgentEdition + MigrationRequired are the hosted/self-host build-edition
	// telemetry signal (Phase 1 gap model, Task 8). Sent every heartbeat and
	// written unconditionally server-side (the outboundNetworkPolicyVersion
	// self-healing pattern, NOT the sticky isVirtual pattern) so a resolved
	// condition clears a dashboard migration banner on the next beat.
	// Since #4072 BOTH build editions report a value ("self-host"/"hosted") —
	// a reported edition doubles as the server's signal that this build can
	// accept hosted-edition update artifacts (see migrationSignal). omitempty
	// is retained so MigrationRequired=false stays off the wire; AgentEdition
	// is never empty from this build.
	AgentEdition      string `json:"agentEdition,omitempty"`
	MigrationRequired bool   `json:"migrationRequired,omitempty"`
	// RecoveryMarker (W04a) mirrors <dataDir>/recovery-marker.json: the
	// bare-metal rebuild engine leaves it on the restored disk, and the agent
	// sends it every heartbeat until the server acks the check-in. Nil
	// (omitted) once acked or when no marker was ever found.
	RecoveryMarker *RecoveryMarker `json:"recoveryMarker,omitempty"`
	// ReportedIdentity (#8317) is the device/org/site this process loaded from
	// agent.yaml. A server that sees it disagree with the row answers with a
	// signed IdentityAssertion; see identity_sync.go.
	ReportedIdentity *ReportedIdentity `json:"reportedIdentity,omitempty"`
	// IdentityAssertionRejection (#8382) says why this agent refused the
	// last identity assertion, so the server stops signing one every beat
	// for a target this agent will not adopt. Sent on one beat per refusal.
	IdentityAssertionRejection *IdentityAssertionRejection `json:"identityAssertionRejection,omitempty"`
}

// migrationSignal reports the agent's build edition and whether it is a
// hosted build currently talking to a non-allowlisted primary OR persisted
// backup server (migration needed). backup is checked only when non-empty —
// nothing is persisted to violate the allowlist when there is no backup.
// Pure; independent of hostpolicy.Strict() — reporting is telemetry, not
// enforcement, so it fires the same in gap and strict hosted builds.
//
// Self-host builds report "self-host" explicitly (#4072). This is the
// server's edition-transition capability signal: a build that reports an
// edition — either value — also carries the one-way self-host → hosted
// allowance in updater.editionAllowed (both shipped in the same binary),
// while a silent build ≥0.105.0 is a self-host build that hard-refuses
// hosted-edition artifacts, so the server withholds those offers rather
// than wedging it in a permanent retry loop. Regressing this to the empty
// string would re-strand every future self-host agent that migrates to a
// hosted control plane.
func migrationSignal(server, backup string) (edition string, migrationRequired bool) {
	if !hostpolicy.Enforced() {
		return "self-host", false
	}
	if hostpolicy.AllowedURL(server) != nil {
		return "hosted", true
	}
	if backup != "" && hostpolicy.AllowedURL(backup) != nil {
		return "hosted", true
	}
	return "hosted", false
}

// SecurityCapabilities is the agent's outbound-network-policy capability
// handshake (Wave 6 Task 4, security remediation). The API records
// devices.outbound_network_policy_version from OutboundNetworkPolicyVersion
// on every heartbeat and only ever trusts the recognized integer version 1;
// any other value (including 0, or the field's absence on a pre-Task-4
// agent) is treated as "not enforcing". Task 5's dispatch gate depends on
// this being accurate: internal/netpolicy (Tasks 1-3) is what actually
// enforces the policy this version number claims to be honoring.
type SecurityCapabilities struct {
	NetworkIsolationVersion           int    `json:"networkIsolationVersion"`
	NetworkIsolationMechanism         string `json:"networkIsolationMechanism,omitempty"`
	NetworkIsolationUnsupportedReason string `json:"networkIsolationUnsupportedReason,omitempty"`
	NetworkIsolationReady             bool   `json:"networkIsolationReady"`
	// NetworkIsolationDeadMan: this build runs the containment dead-man and
	// accepts a non-zero deadManSeconds (#10103). Its own flag, not a level
	// (decision 28); omitted by a build that cannot isolate.
	NetworkIsolationDeadMan      bool `json:"networkIsolationDeadMan,omitempty"`
	OutboundNetworkPolicyVersion int  `json:"outboundNetworkPolicyVersion"`
	// #3409 PR4b — this build decodes `secretEnv`, injects BREEZE_VAR_*, blocks
	// user-context runs that would drop the credential, and redacts the values
	// out of stdout/stderr/error. Declared unconditionally: the behavior is
	// compiled in, not a runtime toggle. The server writes this non-sticky on
	// every beat, so a DOWNGRADE to an older agent reports back down to 0 and
	// the PR4c dispatch gate stops trusting a stale claim.
	ScriptSecretEnvVersion int `json:"scriptSecretEnvVersion"`
	// Device-control protocols are independently versioned and intentionally
	// omitted when unsupported. The API treats omission, zero, malformed, and
	// unknown values as capability 0 on every heartbeat.
	PeripheralPolicyProtocolVersion int `json:"peripheralPolicyProtocolVersion,omitempty"`
	RollbackProtocolVersion         int `json:"rollbackProtocolVersion,omitempty"`
	PamLifetimeProtocolVersion      int `json:"pamLifetimeProtocolVersion,omitempty"`
	// Recovery remains supported while lifetime admission is unavailable.
	PamReconciliationResetProtocolVersion int `json:"pamReconciliationResetProtocolVersion,omitempty"`
	// RevocationLeaseProtocolVersion declares that this build keeps a desktop
	// session's revocation lease alive and stops streaming when it lapses. The
	// API refuses to start a desktop session against an agent reporting 0.
	RevocationLeaseProtocolVersion int `json:"revocationLeaseProtocolVersion,omitempty"`
	// DesktopFenceProtocolVersion declares that this build keeps
	// the durable per-session start/terminal generation fence (W04/W05): it
	// refuses any desktop start not strictly newer than everything it has
	// already seen, and refuses all starts after a terminal. Behind
	// REMOTE_DESKTOP_FENCE_REQUIRED the API refuses to start a desktop session
	// against an agent reporting 0, same shape as the revocation-lease gate.
	DesktopFenceProtocolVersion int `json:"desktopFenceProtocolVersion,omitempty"`
	// DesktopWsFenceProtocolVersion declares that the WebSocket desktop
	// fallback (desktop_stream_start) honours the same start fence, revocation
	// lease and stop tombstone as start_desktop. Builds that only report
	// DesktopFenceProtocolVersion ignore the generation on that path. The API
	// accepts it without acting on it yet, so it can later require it there
	// without another agent release.
	DesktopWsFenceProtocolVersion int `json:"desktopWsFenceProtocolVersion,omitempty"`
	// ConsentPromptProtocolVersion declares that this build parses the
	// `prompt` block on a desktop-stream-start command (parseDesktopPrompt,
	// handlers_desktop.go) and gates capture on it: a consent dialog or
	// on-screen notice per the resolved policy. An agent that predates this
	// silently drops an unfamiliar `prompt` key (JSON unmarshal into a known
	// struct ignores unrecognized fields) and streams unconditionally, so the
	// API refuses to start a session that requires consent or notification
	// against an agent reporting 0. Version 2 also reports, on every
	// consent-mode start, whether the prompt was shown and answered and
	// whether anyone is signed in to the captured session (consent_gate.go),
	// and never proceeds when a signed-in user could not be asked. An API that
	// only knows version 1 treats 2 as 0 and refuses consent/notify starts, so
	// the API must ship before (or with) this agent.
	ConsentPromptProtocolVersion int `json:"consentPromptProtocolVersion,omitempty"`
	// IdentitySyncProtocolVersion (#8317) declares that this build verifies a
	// signed identity assertion and adopts the row's org/site. The API sends
	// none to an agent reporting 0.
	IdentitySyncProtocolVersion int `json:"identitySyncProtocolVersion,omitempty"`
	// WorkloadInventoryProtocolVersion declares that this build speaks
	// protocol 1 of PUT /agents/{id}/workloads (container and VM inventory).
	// The API stores it non-sticky like the others so the device page can say
	// "agent too old" instead of "no data".
	WorkloadInventoryProtocolVersion int                      `json:"workloadInventoryProtocolVersion,omitempty"`
	PamReconciliation                *PamReconciliationStatus `json:"pamReconciliation,omitempty"`
	// RetainStateProtocolVersion (#8258) declares that this build honours
	// HeartbeatResponse.RetainState (retain_state.go). Contract for the API
	// (emission lands in a later wave): send retainState only to a beat
	// declaring exactly 1; any other value gets the legacy response shape.
	RetainStateProtocolVersion int `json:"retainStateProtocolVersion,omitempty"`
	// RebindProtocolVersion (#8318) declares that this build verifies the
	// signed `rebind` directive and runs the bounded rebind (rebind_flow.go).
	// The API records it non-sticky; only exactly 1 makes this device eligible
	// to be the source of a reattach. Never declared by a Quick Support client.
	RebindProtocolVersion int `json:"rebindProtocolVersion,omitempty"`
	// PromptIdentityProtocolVersion (#10190 W03) declares that this build
	// caches HeartbeatResponse.PromptIdentity and fetches its logo from
	// /agents/:id/prompt-identity/logo. Keep the base claim at 1 for older APIs.
	PromptIdentityProtocolVersion int `json:"promptIdentityProtocolVersion,omitempty"`
	PromptIdentitySupportVersion  int `json:"promptIdentitySupportVersion,omitempty"`
	PromptIdentityTrayIconVersion int `json:"promptIdentityTrayIconVersion,omitempty"`
	// PamUserNotifyProtocolVersion (#8928) declares that this build claims
	// pam_request_notify and shows the end-user PAM outcome notices. Windows
	// builds only (PAM interception is Windows-only); the API normalizes any
	// value other than 1 to 0 and never dispatches the command to 0.
	PamUserNotifyProtocolVersion int `json:"pamUserNotifyProtocolVersion,omitempty"`
	// AssistPrincipalProtocolVersion (#13240 W04) declares that this agent
	// mints per-person Assist credentials and that the INSTALLED Assist build
	// can hold one (principal_tokens.go). Runtime, not compiled: it is 1 only
	// with an Assist build at or above minPrincipalCapableAssistVersion.
	AssistPrincipalProtocolVersion int `json:"assistPrincipalProtocolVersion"`
	// AssistRevisionsProtocolVersion advertises owner-scoped revision delivery.
	AssistRevisionsProtocolVersion int `json:"assistRevisionsProtocolVersion,omitempty"`
}

type PamReconciliationStatus struct {
	UnresolvedCount                 int    `json:"unresolvedCount"`
	QuarantinedCount                int    `json:"quarantinedCount"`
	AwaitingAcknowledgementCount    int    `json:"awaitingAcknowledgementCount"`
	ReceivedObservationPendingCount int    `json:"receivedObservationPendingCount,omitempty"`
	BlockingReason                  string `json:"blockingReason,omitempty"`
}

type DesktopAccessState struct {
	Mode                    string    `json:"mode"`
	LoginUIReachable        bool      `json:"loginUiReachable"`
	VirtualDisplayReady     bool      `json:"virtualDisplayReady"`
	Reason                  string    `json:"reason,omitempty"`
	RemoteDesktopPermission *bool     `json:"remoteDesktopPermission,omitempty"`
	CheckedAt               time.Time `json:"checkedAt"`
}

type HeartbeatResponse struct {
	// Parked is true on the minimal beat the server returns while the device
	// waits in its partner's holding area (#8318 D-1a). The full beat never
	// carries it, so its absence on a successful beat means assigned.
	Parked                bool                    `json:"parked,omitempty"`
	Containment           *ContainmentDesired     `json:"containment"`
	NetworkContextReceipt *networkcontext.Receipt `json:"networkContextReceipt,omitempty"`
	Commands              []Command               `json:"commands"`
	ConfigUpdate          map[string]any          `json:"configUpdate,omitempty"`
	UpgradeTo             string                  `json:"upgradeTo,omitempty"`
	RenewCert             bool                    `json:"renewCert,omitempty"`
	RotateToken           bool                    `json:"rotateToken,omitempty"`
	// Issue #2621 — the server sees this agent authenticating with the STAGED
	// credentials of an unconfirmed rotation. Finish phase two.
	ConfirmTokenRotation   bool                   `json:"confirmTokenRotation,omitempty"`
	HelperEnabled          bool                   `json:"helperEnabled,omitempty"`
	UacInterceptionEnabled *bool                  `json:"uacInterceptionEnabled,omitempty"`
	HelperSettings         *HelperSettings        `json:"helperSettings,omitempty"`
	HelperUpgradeTo        string                 `json:"helperUpgradeTo,omitempty"`
	WatchdogUpgradeTo      string                 `json:"watchdogUpgradeTo,omitempty"`
	ManageRemoteManagement bool                   `json:"manageRemoteManagement,omitempty"`
	ManifestTrustKeys      []api.ManifestTrustKey `json:"manifestTrustKeys,omitempty"`
	// Wave 6 Task 7 — signed authorisations to add an unseen manifest signing
	// key. Nothing here is trusted on receipt; every record is verified
	// against the currently-pinned key it names.
	ManifestKeyDelegations            []api.ManifestKeyDelegation `json:"manifestKeyDelegations,omitempty"`
	AcknowledgedRollbackObservationID string                      `json:"acknowledgedRollbackObservationId,omitempty"`
	// AcknowledgedRestartBitLockerEventIDs are restart-suspend events the
	// server recorded (#12321); only these are deleted from the outbox.
	AcknowledgedRestartBitLockerEventIDs []string `json:"acknowledgedRestartBitLockerEventIds,omitempty"`
	// RecoveryMarkerAck (W04a) is true only when this beat's recoveryMarker
	// matched — its absence means no ack yet (or no marker was sent).
	RecoveryMarkerAck bool `json:"recoveryMarkerAck,omitempty"`
	// IdentityAssertion (#8317) is present only when the row's org/site differ
	// from this beat's ReportedIdentity. Verified before use; see identity_sync.go.
	IdentityAssertion *IdentityAssertion `json:"identityAssertion,omitempty"`
	// RetainState (#8258) lists features the server made no decision about this
	// beat (keep current state); see retain_state.go. Absent = today's semantics.
	RetainState RetainState `json:"retainState"`
	// Rebind (#8318) is the signed reattach directive, present on the main and
	// the parked beat while this install is the source of an open intent.
	// Verified before use; see rebind_directive.go and rebind_flow.go.
	Rebind *RebindDirective `json:"rebind,omitempty"`
	// PromptHost is the prompt-host kill switch (#10190); absent = nothing enabled.
	PromptHost *PromptHostSettings `json:"promptHost,omitempty"`
	// PromptIdentity is the MSP identity block (#10190 W03), kept raw so a
	// malformed block never fails the rest of the response; absent = keep
	// the last-known identity. See prompt_identity.go.
	PromptIdentity json.RawMessage `json:"promptIdentity,omitempty"`
	// AssistIdentity (#13240 W04) says whether this device may mint
	// per-person Assist credentials now; absent = do not mint. Sent only to
	// an agent claiming assistPrincipalProtocolVersion 1.
	AssistIdentity  *AssistIdentityDirective `json:"assistIdentity,omitempty"`
	AssistRevisions json.RawMessage          `json:"assistRevisions,omitempty"`

	// agentSession is the session this beat named to the server (#14621).
	agentSession string
}

type HelperSettings struct {
	Enabled            bool   `json:"enabled"`
	ShowOpenPortal     bool   `json:"showOpenPortal"`
	ShowDeviceInfo     bool   `json:"showDeviceInfo"`
	ShowRequestSupport bool   `json:"showRequestSupport"`
	PortalUrl          string `json:"portalUrl,omitempty"`
	// LifecycleMode is the server-side helper lifecycle override
	// ("auto" | "always-on" | "on-demand"); empty means auto. Applied to the
	// sessionbroker lifecycle, NOT to the Tauri Assist manager.
	LifecycleMode string `json:"lifecycleMode,omitempty"`
	// Branding is the partner/organization runtime branding decision (OD3);
	// nil = not sent (older server), the Agent keeps its last-known branding.
	Branding *helper.BrandingDecision `json:"branding,omitempty"`
	// Breeze Assist fields (#13240); absent from an older server.
	AssistantEnabled *bool               `json:"assistantEnabled,omitempty"`
	FirstTab         string              `json:"firstTab,omitempty"`
	FirstRunNotice   bool                `json:"firstRunNotice,omitempty"`
	CustomLinks      []helper.CustomLink `json:"customLinks,omitempty"`
}

type Command struct {
	ID      string         `json:"id"`
	Type    string         `json:"type"`
	Payload map[string]any `json:"payload"`
	// receivedAt is when a backup verification command reached this agent,
	// stamped by both dispatch sites before it joins its pool's queue
	// (stampVerificationReceipt). Zero for every other command and for a
	// handler reached any other way, which then deducts no wait (#11813).
	receivedAt     time.Time
	upgradeOffered bool // The same beat offered a self-update before dispatching this seed.

	// RedeliveryOf marks a reconcile re-send (websocket.Command.RedeliveryOf).
	RedeliveryOf string `json:"redeliveryOf,omitempty"`
	// session is the agent session the server was told on the connection or
	// request that brought this delivery, "" for none.
	session string
	// reconcile is what the server offered on the connection that brought this
	// delivery (websocket.Command.Reconcile). One from a heartbeat response,
	// polled, has none: see mustBeRecorded.
	reconcile *websocket.ReconcileOffer
	polled    bool
	// admitted: intake (admit) has established that this delivery runs the
	// command.
	admitted bool
	// turn is its place among the commands that arrive (intakeOrder), if it has
	// one.
	turn *turn
}

// helperLifecycleController is the subset of *sessionbroker.HelperLifecycleManager
// the heartbeat drives: shutdown, the resolved mode, and — for on-demand (RDS)
// hosts — the lease + readiness API that replaces "a helper is always running"
// with "a helper exists while an operation holds a lease on its session".
type helperLifecycleController interface {
	Stop()
	Done() <-chan struct{}
	Mode() string
	SetModeOverride(override string)
	// SetPAMHelperHold keeps a SYSTEM helper in every signed-in session while
	// UAC interception is enabled (#8996); a no-op in always-on mode.
	SetPAMHelperHold(enabled bool)
	AcquireLease(sessionID uint32, role ipc.HelperRole, opID string, ttl time.Duration) error
	RenewLease(sessionID uint32, role ipc.HelperRole, opID string, ttl time.Duration) error
	ReleaseLease(sessionID uint32, role ipc.HelperRole, opID string)
	WaitForHelperReady(ctx context.Context, key sessionbroker.HelperKey) sessionbroker.HelperWaitResult
	// HelperRoleAvailable reports whether key's session can host that helper
	// role right now (a user-role helper needs a signed-in user).
	HelperRoleAvailable(key sessionbroker.HelperKey) (bool, error)
}

// lifecycleMode returns the resolved helper lifecycle mode, or "" when no
// lifecycle manager runs (non-Windows, non-service). "on-demand" gates every
// RDS-specific behavior in the command handlers.
func (h *Heartbeat) lifecycleMode() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.helperLifecycle == nil {
		return ""
	}
	return h.helperLifecycle.Mode()
}

type Heartbeat struct {
	backupStartupOnce sync.Once
	backupStartupGate chan struct{}
	backupStartupSent bool
	// rebind is the reattach rebind flow's state (#8318, rebind_flow.go).
	rebind      rebindState
	containment *containmentRuntime
	// Endpoint messaging (#8293): cards the Assist helper drew and the user has
	// not yet closed, for replay after a helper restart; and the upstream event
	// sink (nil = post to the API; tests override it).
	endpointMessages     *messageStore
	endpointMessagesOnce sync.Once
	messageEventSink     func(messageEvent)
	// unifiCollectorWake is signalled when configUpdate says this device has
	// UniFi collectors (#7970); see unifi_collector_hint.go.
	unifiCollectorWake atomic.Pointer[func()]
	// featureUpdateLog dedups the per-heartbeat feature-update policy log
	// line (#10382); see feature_update.go.
	featureUpdateLog          featureUpdateLogState
	topologyDiagnosticMu      sync.Mutex
	topologyDiagnosticJournal *networkdiagnostic.Journal
	topologyDiagnosticActive  map[string]activeTopologyDiagnostic
	networkContextMu          sync.Mutex
	adjacencyStatePath        string // test override; default is the data dir
	networkContext            *networkContextManager
	netAttach                 *netAttachReporter // nil: no networkAttachmentsV1 (tests)
	config                    *config.Config
	secureToken               *secmem.SecureString
	client                    *http.Client
	clientMu                  sync.RWMutex
	stopChan                  chan struct{}
	// pamUnableStop closes as Stop begins, ahead of the bounded drain that
	// precedes stopChan, so an in-flight PAM unable report is cancelled
	// within the shutdown stage budget.
	pamUnableStop         chan struct{}
	metricsCol            *collectors.MetricsCollector
	hardwareCol           *collectors.HardwareCollector
	softwareCol           *collectors.SoftwareCollector
	softwareObservationFn func() (collectors.SoftwareInventoryObservationV2, error)
	softwareItemKindFn    func() bool // test seam for serverAcceptsSoftwareItemKind
	inventoryCol          *collectors.InventoryCollector
	vpnCol                *collectors.VPNCollector
	changeTrackerCol      *collectors.ChangeTrackerCollector
	// hardwareCollectFn / memoryCollectFn override the hardware-send path's
	// collectors in tests; nil uses hardwareCol.CollectHardware and
	// collectors.CollectMemoryModules. memoryCollectTimeout 0 = default.
	hardwareCollectFn    func() (*collectors.HardwareInfo, error)
	memoryCollectFn      func() (*collectors.MemoryInfo, error)
	memoryCollectTimeout time.Duration
	// TPM EK collection (#8318 T1, tpm_attestation.go). tpmOpen overrides the
	// platform TPM in tests; tpmAttestedAt is the last success (Unix seconds).
	tpmOpen           tpmattest.Opener
	tpmAttestedAt     atomic.Int64
	tpmAttestInFlight atomic.Bool
	// tpmEnabled is the server's switch (configUpdate.tpm_attestation_enabled,
	// default off); tpmBusy is held while a TPM call is out, even abandoned.
	tpmEnabled atomic.Bool
	tpmBusy    atomic.Bool
	// eventLogSendInFlight protects the collect/send/ack cycle from overlapping ticks.
	eventLogSendInFlight atomic.Bool
	// changeTrackerMu serializes the change tracker's collect → send → commit
	// cycle. sendInventory is dispatched both on the 15-minute tick and by the
	// "Refresh Inventory" command (handlers.go), so two cycles can genuinely
	// overlap; without this they would diff the same baseline, upload the same
	// records twice, and race to commit (#3529).
	changeTrackerMu           sync.Mutex
	sessionCol                *collectors.SessionCollector
	policyStateCol            *collectors.PolicyStateCollector
	patchCol                  *collectors.PatchCollector
	patchMgr                  *patching.PatchManager
	connectionsCol            *collectors.ConnectionsCollector
	eventLogCol               *collectors.EventLogCollector
	eventLogRejectedProviders []string // protected by mu; suppress repeated invalid-config warnings
	bootCol                   *collectors.BootPerformanceCollector
	reliabilityCol            *collectors.ReliabilityCollector
	loopDefer                 loopDeferral // per-route Retry-After deferral (W09, loop_deferral.go)
	agentVersion              string
	desktopMgr                *desktop.SessionManager
	wsDesktopMgr              *desktop.WsSessionManager
	terminalMgr               *terminal.Manager
	tunnelMgr                 *tunnel.Manager
	executor                  *executor.Executor
	backupBinaryPath          string
	rollbackController        rollbackController
	rebootMgr                 *patching.RebootManager
	// recoveryMarkerVal (W04a) is guarded by mu like the other single-value
	// fields above (see lifecycleMode()); read every beat by
	// recoveryMarker() and cleared once the server acks it.
	recoveryMarkerVal *RecoveryMarker
	securityScanner   *security.SecurityScanner
	wsClient          *websocket.Client
	// resultOutbox keeps the results of server-tracked commands on disk from
	// before they are sent until the server acknowledges them (#14621).
	// Replayed on every WS connect (see SetWebSocketClient). Never nil in
	// production — always constructed in NewWithVersion.
	resultOutbox *resultOutbox
	// replays runs the replays of stored results, one at a time. replayCtx is
	// the context of the newest and replayCancel ends it; replayMu guards both.
	replays      offload.Queue
	replayMu     sync.Mutex
	replayCtx    context.Context
	replayCancel context.CancelFunc
	// commandJournal records, on disk, which server-tracked commands are
	// executing, so a restart can report one that died with no result as
	// failed instead of leaving its row in `sent` until the reaper (#8296).
	commandJournal      *commandJournal
	mu                  sync.Mutex
	lastInventoryUpdate time.Time
	lastEventLogUpdate  time.Time
	lastSecurityUpdate  time.Time
	lastRecoveryKeysFP  string
	// lastRecoveryKeysCollect is when the security tick last read the
	// recovery protectors; see recoveryKeyCollectInterval.
	lastRecoveryKeysCollect time.Time
	pendingRecoveryKeys     []security.RecoveryKey
	lastSessionUpdate       time.Time
	lastPostureUpdate       time.Time
	lastReliabilityUpdate   time.Time
	lastHardwareUpdate      time.Time // stamped at startup; gate then re-runs every 24 h
	lastPatchUpdate         time.Time // stamped at startup; gate then re-runs every PatchScanIntervalHours
	// Hardware health (RAID/disk) collection state. hwContext/hwCancel bound
	// in-flight collect/upload work so shutdown can cancel it; hwStarted /
	// hwRunning / hwStopping / hwDisabled* gate dispatch (see hardware_health.go).
	hwhealthCol        *hwhealth.Collector
	hwConfig           hwhealth.Config
	lastHwRaidRun      time.Time
	lastHwDiskRun      time.Time
	hwContext          context.Context
	hwCancel           context.CancelFunc
	hwStarted          bool
	hwRunning          bool
	hwStopping         bool
	hwDisabledQueued   bool
	hwDisabledSnapshot *hwhealth.Snapshot
	timeSync           *timeSyncRuntime
	workloads          *workloadsRuntime
	// wake runs the Wake-on-LAN readiness collector (writes inactive); wakeApply is a
	// test seam that replaces wake.ApplySettings.
	wake      *wakeconfig.Manager
	wakeApply func(wakeconfig.Settings)
	// #2728 — a patch submission that fails (e.g. a fleet-wide 429 from the
	// per-org rate limiter) used to leave posture stale for a full scan
	// interval, because lastPatchUpdate was stamped at dispatch time whether or
	// not the upload landed. These two track a bounded, jittered retry schedule
	// so a transient rejection costs minutes instead of a day.
	nextPatchRetryAt  time.Time
	patchSendFailures int

	// User session helper (IPC)
	helperToken   string // retained copy of the helper-scoped token for connect-time pushes
	helperTokenMu sync.RWMutex
	sessionBroker *sessionbroker.Broker
	// linuxDesktopHelpers runs the Linux per-session desktop helpers
	// (#12117); nil unless on Linux with desktop_wayland_helper on. Set once
	// in Start, read by Stop.
	linuxDesktopHelpers atomic.Pointer[sessionbroker.LinuxDesktopHelperManager]
	// linuxHosted maps a desktop session id to its live mark on the Linux
	// desktop helper of a logind session (#12117 W3), released exactly once
	// when its owner is forgotten. linuxHostedMu also orders that release
	// with the owner's removal (forgetDesktopOwner).
	linuxHostedMu  sync.Mutex
	linuxHosted    map[string]linuxHostedMark
	linuxHostedSeq uint64
	// Test seams for Linux desktop routing; production leaves them nil.
	linuxDesktopHelperOverride linuxDesktopHelperController
	linuxActiveSeatSession     func(context.Context) (*sessionbroker.DetectedSession, error)
	// desktopDirectStart replaces h.desktopMgr.StartSession on the direct
	// in-root start path; tests only.
	desktopDirectStart func(sessionID, offer string, iceServers []desktop.ICEServerConfig, displayIndex int, policy desktop.SessionPolicy) (string, error)
	promptHost         *prompthost.Host // on-device prompts (#10190); W04 registers notice.info (live only where the server enables it)
	// MSP identity cache and the prompt list it purges on a scope change
	// (#10190 W03); see prompt_identity.go.
	promptIdentity      *promptidentity.Store
	promptListStore     *inbox.Store
	promptLogoState     promptAssetFetchState
	promptTrayIconState promptAssetFetchState
	// tccNotices tracks the macOS permission notice per user (#10190 W04),
	// endedNotices the latest session-ended notice; see notices.go.
	tccNotices noticeSlots
	// tccNoticeMu is held while a helper's report shows, replaces or
	// withdraws its permission notice, and while the heartbeat withdraws one.
	tccNoticeMu sync.Mutex
	// tccDialogsSince is when each user's Screen Recording or Accessibility
	// was first reported missing (tccPermissionsToName).
	tccDialogsSince ownerTimes
	endedNotices    noticeSlots
	helperLifecycle helperLifecycleController
	lifecycleCancel context.CancelFunc
	shutdownTimeout time.Duration
	isService       bool
	isHeadless      bool
	// supportMode marks this heartbeat as belonging to an ephemeral Quick
	// Support client. It is the guard on the support_end command: without it
	// a forged or misrouted support_end would self-destruct a real,
	// permanently-installed agent. supportWorkDir is the temp workspace that
	// self-destruct removes — never the machine-wide config dir. Both are
	// copied from cfg at construction and never mutated afterwards, exactly
	// like isService/isHeadless.
	supportMode    bool
	supportWorkDir string
	// supportReleaseFiles closes the files a support session holds open in
	// its folder (its log); set by runSupportSession, called by
	// supportCleanup before the folder is removed.
	supportReleaseFiles func()
	// supportSelfCleanupOnce guards the post-exit cleanup (delete the
	// executable, remove the folder), which teardown and supportCleanup both
	// start.
	supportSelfCleanupOnce sync.Once
	// supportViewer is who the Quick Support "is viewing your screen"
	// indicator names, from the latest desktop start's prompt block. Only set
	// in support mode; see handlers_support_viewing.go.
	supportViewerMu sync.Mutex
	supportViewer   string
	// headlessCachedAt memoizes the Linux resolver-backed headless probe used by
	// currentHeadless() for the outgoing heartbeat payload. Stores a
	// headlessCache; an atomic.Value so the heartbeat and command-handler
	// goroutines never race on a plain bool (isHeadless itself is never mutated
	// after construction).
	headlessCachedAt atomic.Value
	scmSessionCh     chan sessionbroker.SCMSessionEvent // fed by SCM handler
	helperFinder     func(targetSession string) *sessionbroker.Session
	spawnHelper      func(targetSession string) error

	// Shutdown seams keep lifecycle ordering directly testable without opening
	// sockets or spawning Windows processes. Production leaves these nil.
	stopBrokerAcceptingAndWait func(context.Context) error
	stopHelperLifecycleAndWait func(context.Context) error
	closeSessionBroker         func()
	// PAM seams default to the real broker methods in RunPamFlow/denyConsent
	// when nil; overridden in pam_flow_test.go.
	pamFindSession   func(capability, targetWinSession string) *sessionbroker.Session
	pamRequestDialog func(session *sessionbroker.Session, id string, req ipc.PamRequestDialog, timeout time.Duration) (ipc.PamDialogResult, error)
	// pamConsoleSessionID resolves the console session for the on-demand
	// helper spawn when the requester session is unknown. nil uses
	// sessionbroker.GetConsoleSessionID — the same target FindCapableSession
	// falls back to.
	pamConsoleSessionID func() string
	// pamReportUnable sends the "cannot act on this elevation" report (#9517);
	// nil means reportPamUnable's real POST (sendPamElevationUnable), sent off
	// the etwlua loop goroutine.
	pamReportUnable func(requestID string, unable pamUnable)
	// pamDeclines is the durable record of the end user's answer to a PAM
	// dialog (#8971): both apply paths refuse a declined request, and the
	// declined entries are the outbox for the server withdraw. Memory-only
	// until SetStatePath swaps in the file-backed store; read it through
	// pamDeclineStore().
	pamDeclinesMu sync.Mutex
	pamDeclines   *pamdecline.Store
	// pamDeclineCheckerInstalled is true once the lifetime manager took the
	// decline re-check. pam_apply_v2 refuses every apply until it is.
	pamDeclineCheckerInstalled atomic.Bool
	// pamWithdrawKick wakes the withdraw drain right after a decline.
	pamWithdrawKick chan struct{}
	// userHelperTaskKick wakes the Windows user-helper logon task repair
	// (#12580) once the helper reconcile has put a missing executable back.
	userHelperTaskKick chan struct{}
	// pamDeclineWait bounds how long an apply waits for an open dialog's
	// answer. Zero means pamDialogTimeout + pamDismissTimeout; tests shrink it.
	pamDeclineWait time.Duration
	// pamWithdrawNow is the withdraw drain's clock (backoff); nil means
	// time.Now.
	pamWithdrawNow    func() time.Time
	pamDismissConsent func(session *sessionbroker.Session, id string, timeout time.Duration) (ipc.PamDismissConsentResult, error)
	// pamDismissConsentInstance dismisses one specific consent.exe (#8995);
	// nil means sessionBroker.DismissPamConsentInstance.
	pamDismissConsentInstance func(session *sessionbroker.Session, id string, instance ipc.PamConsentInstance, timeout time.Duration) (ipc.PamDismissConsentResult, error)
	// pamCloseDialog takes down the helper's own PAM dialog for dialogID
	// before a deny dismisses consent.exe (#10370); nil means
	// sessionBroker.ClosePamDialog.
	pamCloseDialog func(session *sessionbroker.Session, id, dialogID string, timeout time.Duration) (ipc.PamCloseDialogResult, error)
	// pamPendingConsents remembers the consent.exe each request parked for
	// technician approval was raised from, so a verified pam_apply_v2 launch
	// can dismiss that prompt and no other (pam_approved_consent.go).
	pamPendingConsents pendingPamConsents
	// pamRequests tracks the requests the user handed to IT so the outcome
	// notices (#8928) can be shown; created lazily by pamTracker().
	pamRequestsOnce sync.Once
	pamRequests     *pamRequestTracker
	// pamNotifySink, when set, receives every PAM outcome notice instead of
	// the session broker (test seam); a non-nil error means "not shown". nil
	// means sendSessionNotifyTitled.
	pamNotifySink func(title, body, winSession string) error
	// Elevation prompts (#10190 W07, pam_prompt.go): the open flows by
	// request id; test seams for the PromptOnSecureDesktop read, the
	// requester's prompt owner and the consent.exe exit probe (nil = the
	// real ones); the consent watch interval; and the renderer that
	// carried each decline, for the withdraw body (memory only).
	pamElevations           elevationFlows
	pamSecureDesktop        func() (bool, error)
	pamElevationOwner       func(winSession string) (prompthost.Owner, bool)
	pamConsentExited        func(etwlua.ConsentInstance) (bool, error)
	elevationConsentPoll    time.Duration
	pamWithdrawRenderersMap sync.Map
	// elevationCancelDismissWG tracks UAC dismissals retried after Cancel
	// request (tests wait on it).
	elevationCancelDismissWG sync.WaitGroup
	// elevationAfterSettle (tests) runs after every elevationFlow.settle
	// (including one whose answer lost to an earlier one), on the settling
	// goroutine.
	elevationAfterSettle func()
	// pamSupportNameCached is the MSP support name last returned by a
	// successful elevation submit (pam_support_name.go), loaded from its
	// sidecar in SetStatePath. Guarded by pamSupportNameMu.
	pamSupportNameMu     sync.Mutex
	pamSupportNameCached string
	// pamOfflineLimiter rate-limits the offline notice per program and user
	// (pam_offline_notify.go); created lazily by pamOfflineRateLimiter().
	pamOfflineLimiterOnce sync.Once
	pamOfflineLimiter     *pamOfflineNoticeLimiter
	// pamApprovedConsentQuiesceWait bounds how long an uncertain approved-
	// prompt dismissal keeps pamActuateMu while waiting for the helper to
	// prove it finished. Zero means pamDismissTimeout; tests shrink it.
	pamApprovedConsentQuiesceWait time.Duration
	// pamActuateMu serializes consent.exe actuation/dismissal so the local
	// etwlua flow (RunPamFlow) and the remote actuate_elevation command never
	// drive SendInput/SetThreadDesktop against the same live consent.exe prompt
	// concurrently (e.g. an await_remote technician approval firing
	// actuate_elevation while a re-fired ETW event re-enters RunPamFlow).
	pamActuateMu sync.Mutex
	// pamDismissalUncertain is protected by pamActuateMu. It keeps later PAM
	// input fail-closed after a broker failure until a helper response PROVES
	// no denied consent prompt is still on screen. A response that merely
	// arrives, or a helper that dies, never clears it (issue #2610).
	pamDismissalUncertain bool
	// pamRecoveryDelay / pamRecoveryMaxAttempts bound the gate-recovery probe
	// loop; pamGateProofTimeout bounds the wait for the helper's late dismissal
	// proof; pamGateStuckReassertInterval paces the "PAM still disabled" alarm.
	// Zero means the defaults in pam_flow.go; tests shrink them.
	pamRecoveryDelay             time.Duration
	pamRecoveryMaxAttempts       int
	pamGateProofTimeout          time.Duration
	pamGateStuckReassertInterval time.Duration
	wsDesktopStart               func(sessionID string, displayIndex int, config desktop.StreamConfig, lease *desktop.RevocationLease, sendFrame desktop.SendFrameFunc) (int, int, *desktop.WsStreamSession, error)
	// wsStreamStopNotify reports a lease-driven stream stop to the control
	// plane; nil means sendDesktopDisconnectNotification (tests override it).
	wsStreamStopNotify func(sessionID, reason string)
	// banners tracks the session banners this agent asked a helper to show,
	// and the banner_hide re-sends still owed to ended ones (#10316,
	// banner_reliability.go). bannerUISessionFn and bannerHideRetryDelays are
	// test seams: nil means consentUISessionForTarget and the default schedule.
	banners               bannerTracker
	bannerUISessionFn     func(targetWinSession string) *sessionbroker.Session
	bannerHideRetryDelays []time.Duration
	desktopOwners         sync.Map // desktop session ID -> helper session ID
	// desktopLogout keeps the helpers of a user who logged out of a Mac open
	// until their viewers have moved on (desktop_handoff_order.go).
	desktopLogout desktopLogoutHandoff
	// endedDesktopOwners: desktopOwnerKey(desktop session ID, helper session
	// ID) -> desktopOwnerTombstone, so a helper's teardown report that lands
	// just after it stopped owning the session is still attributed (see
	// desktopOwnerMatches).
	endedDesktopOwners sync.Map
	// leaseRenewRequester asks the control plane to renew a desktop session's
	// revocation lease. Indirected through a field (rather than calling the
	// method directly) so the helper-hosted bridge is observable in tests.
	// Defaults to requestRevocationLeaseRenew; nil is a no-op.
	leaseRenewRequester func(sessionID string)

	// desktopICESender trickles a desktop session's late local ICE candidate
	// (nil = end of gathering) to the API (#9182). The WebSocket client's
	// SendDesktopICECandidate; tests substitute a recorder.
	desktopICESender func(sessionID, startGeneration string, seq int, cand *websocket.DesktopICECandidate) error

	// desktopStartFence linearizes desktop start decisions against terminal
	// decisions: a per-session high-water generation plus an
	// absolute terminal tombstone. See desktop_fence.go. Carries its own lock
	// and its zero value is ready to use, so it is never nil.
	desktopStartFence desktopFence
	// desktopFenceSyncTimeout bounds one fence resync round trip; zero means
	// defaultDesktopFenceSyncTimeout. Tests shrink it.
	desktopFenceSyncTimeout time.Duration
	// leaseSyncRequester sends a nonce-correlated lease renewal for a fence
	// resync. Defaults to requestRevocationLeaseSync; a nil requester means
	// no control plane, which means no admission.
	leaseSyncRequester func(sessionID, nonce string) error
	// desktopFenceQueue serialises fence updates off the WS read pump: the
	// hook must not block, and a fence write touches the disk.
	desktopFenceQueue      chan websocket.RevocationLeaseMessage
	desktopFenceWorkerOnce sync.Once
	// helperFenceSynced records which helper sessions have acknowledged a
	// fence seed, so the seed costs one round trip per helper rather than one
	// per start. Cleared when the helper session ends.
	helperFenceSynced map[string]bool

	// desktopTargets maps remote desktop session id -> explicitly targeted
	// Windows session ("" for untargeted/legacy connects) so the stop path can
	// route the banner-hide and end-of-session notify to the same user who saw
	// the consent prompt. Guarded by h.mu.
	desktopTargets map[string]string

	// desktopLeases maps remote desktop session id -> the on-demand helper
	// leases held for it, one hold per start, oldest first (see
	// handlers_desktop_lease.go). Only populated in "on-demand" lifecycle
	// mode. Guarded by h.mu.
	desktopLeases   map[string][]*desktopLeaseHold
	desktopLeaseSeq uint64

	// desktopHelperPresent reports whether the helper for a key is still
	// connected; the lease-renewal goroutine uses it to notice a stream that
	// died without a stop_desktop. Test seam — nil means "ask the broker".
	desktopHelperPresent func(sessionbroker.HelperKey) bool

	// Resilience & observability
	pool        *workerpool.Pool
	healthMon   *health.Monitor
	auditLog    *audit.Logger
	accepting   atomic.Bool
	wg          sync.WaitGroup
	inventoryWg sync.WaitGroup
	retryCfg    httputil.RetryConfig
	stopOnce    sync.Once
	authMon     *authstate.Monitor

	// agentStartsAfter replaces auditLog.AgentStartsAfter for the pending
	// restart's agent history (#12827); tests only. Nil uses the audit log.
	agentStartsAfter func(token string) ([]string, bool, error)

	// HP warranty (#5511 observe-first): the in-memory CMSL mode and the
	// observe schedule (warranty_mode.go, hp_warranty_observe.go). The clock
	// is a seam for tests; nil means time.Now.
	hpWarranty    hpWarrantyState
	hpWarrantyNow func() time.Time

	// verificationPool is the lane for backup_verify and backup_test_restore
	// (#6106). Each waits up to backupVerificationForwardTimeout on the backup
	// helper; on the shared pool that wait held a slot, so a few
	// verifications could starve scripts and monitors. It has pool's worker
	// and queue sizes, so verifications get the concurrency they had, now in
	// their own queue, and total pooled capacity is twice
	// MaxConcurrentCommands. Agent-side a verification is only an IPC wait;
	// the work runs in the helper. Nil in fixtures that never set it: the
	// dispatch, stop and drain paths then use pool alone.
	verificationPool *workerpool.Pool

	// Command deduplication: prevents the same commandId from being
	// executed twice when delivered via both WebSocket and heartbeat.
	// seenCommands holds the ids the server keeps no record of; for the rest see
	// admit (intake.go), whose memory of this process's commands is handled.
	seenCommands   map[string]time.Time
	seenCommandsMu sync.Mutex
	handled        handledCommands
	// ignoredCommands counts the deliveries that were neither run nor answered.
	ignoredCommands atomic.Uint64
	// order has commands go to work in the order they arrived. polled takes those
	// of heartbeat responses, off the heartbeat's own goroutine. polledMu makes one
	// step of a place in both, or two beats could wait for each other.
	order    intakeOrder
	polled   offload.Queue
	polledMu sync.Mutex
	// reconciles answers what the server asks about commands (reconcile.go).
	reconciles reconcileAnswers
	// answers tracks what polled commands get answered beside their own results.
	// Only tests wait for it.
	answers sync.WaitGroup
	// twins tracks the REST submissions of results that also go over the
	// websocket (submitTwin). Only tests wait for it: a stop does not.
	twins sync.WaitGroup

	// helperScriptsInFlight holds the command id of every script currently
	// dispatched to a user helper (#9164) — the user-helper counterpart of the
	// local executor's running map, which only ever sees service-path runs.
	// A second execution of the id is refused against it BEFORE the
	// restore-point checkpoint and the helper lease. Intake (admit) lets one
	// delivery of a server-tracked id through, so this is the guard for an id
	// that is not tracked, after the seenCommands window. Zero value is ready.
	helperScriptsInFlight sync.Map

	// commandInFlightWarnAfter overrides the wedged-worker watchdog interval
	// in executeCommandViaPool for non-ephemeral commands; non-positive means
	// defaultCommandInFlightWarnAfter. Set before the heartbeat runs (tests
	// only) — never mutated afterwards.
	commandInFlightWarnAfter time.Duration

	// ephemeralCommandInFlightWarnAfter is the same override for the short
	// watchdog tier applied to ephemeral commands (isEphemeralCommand:
	// terminal/tunnel/desktop data, which should complete in milliseconds);
	// non-positive means defaultEphemeralCommandInFlightWarnAfter. Tests only.
	ephemeralCommandInFlightWarnAfter time.Duration

	// inFlightCommands tracks every command currently executing on the worker
	// pool (keyed by a per-dispatch sequence number so duplicate command IDs
	// can't clobber each other), with its start time and watchdog tier. Read
	// by inFlightCommandStats to put wedged-worker gauges on the heartbeat
	// (issue #2400).
	inFlightMu       sync.Mutex
	inFlightCommands map[uint64]inFlightCommand
	inFlightSeq      atomic.Uint64

	// Guard against concurrent cert renewals from successive heartbeats
	certRenewing atomic.Bool
	// The process's mTLS client certificate holder (#14579), shared with the
	// WebSocket and the auxiliary API clients. Read it via clientCertSource.
	certSource     *mtls.ClientCertSource
	certSourceInit sync.Once
	tokenRotating  atomic.Bool
	// Retry schedule for a rotation owed because an older agent kept the
	// helper token in agent.yaml (maybeStartOwedHelperTokenRotation).
	owedRotationMu          sync.Mutex
	owedRotationNextAttempt time.Time
	owedRotationBackoff     time.Duration
	// Issue #2621 — a staged credential rotation is sitting on disk unconfirmed.
	// Drives the per-tick retry so recovery does not depend on a process restart.
	pendingRotationOnDisk atomic.Bool
	// Wave 5 Task 5 — a staged (unconfirmed) mTLS certificate is sitting on
	// disk. Mirrors pendingRotationOnDisk: drives the per-tick retry so a
	// crash between staging and confirmation, or a confirmation whose
	// response never landed, does not depend on another server-signaled
	// renewCert to resume.
	pendingMTLSCertOnDisk atomic.Bool
	upgradeInProgress     atomic.Bool
	seedUpgradeExpired    atomic.Bool
	seedDevUntil          atomic.Pointer[time.Time]
	seedOffer             seedUpdateOffer
	seedForwarding        atomic.Int32
	seedNow               func() time.Time
	seedStopExpired       func(time.Time) bool
	seedActive            func() bool
	seedStop              func(time.Time) (time.Time, bool)
	// flashHoldUpgradeLogged keeps a skipped upgrade to one log line per section:
	// the server re-sends upgradeTo on every heartbeat.
	flashHoldUpgradeLogged atomic.Bool

	// Set when PinManifestKeys returns ErrManifestTrustRotationRejected.
	// Suspends auto-update until the rotation conflict is resolved (server
	// stops sending the conflicting key, restoring an idempotent re-pin) or
	// the agent restarts. Without this gate, a single SECURITY log line is
	// the only signal of a possible API compromise — auto-update would
	// otherwise continue against the still-pinned (legitimate) key, masking
	// the rejection from the operator.
	manifestTrustRotationRejected atomic.Bool

	// #8317 — latch for the one restart a server-signed identity change
	// requests, and the bounded log of an assertion this agent rejected.
	identitySync identitySync

	// Latches the last expansion-rejection reason logged, so a control plane
	// that keeps offering a key this agent has never seen produces one
	// SECURITY line per distinct key set rather than one per heartbeat
	// forever. Expansion rejection is now routine for any deployment that
	// followed the old "rotate by adding a new key_id" recipe, so unlike the
	// (rare) rotation rejection it genuinely needs the bound. Mirrors the
	// updater's missingSigningKeyIDWarned latch.
	manifestTrustExpansionLogged atomic.Pointer[string]

	// Same bounding for delegation rejections. A control plane (or an
	// attacker) that keeps re-offering one bad record would otherwise emit a
	// SECURITY line on every heartbeat for the life of the agent, flooding
	// the shipped log stream. Latched on the reason; cleared on a successful
	// adoption so a later attempt is reported again.
	manifestDelegationRejectionLogged atomic.Pointer[string]

	// Same bounding for the catch-all (non-rotation, non-expansion) pin
	// failure. Log shipping defaults to warn (config.go's log_shipping_level),
	// so a control plane emitting persistently malformed trust material —
	// a bad base64 pubkey, an unreadable pinned set — wrote one SHIPPED line
	// per device per heartbeat, forever. Latched on the reason; cleared on a
	// successful pin, exactly like the two siblings above.
	manifestTrustPinFailureLogged atomic.Pointer[string]

	// Helper chat enabled flag from org settings
	helperEnabled atomic.Bool
	helperMgr     *helper.Manager
	// principalTokens mints per-person Assist credentials (principal_tokens.go);
	// nil without a session broker.
	principalTokens *principalTokenManager

	// retainStreaks counts consecutive beats each feature was retained
	// (HeartbeatResponse.RetainState, #8258); see retain_state.go.
	retainStreaks retainStreakTracker

	// uacInterceptionEnabled is set when the server's resolved 'pam' config
	// policy turns UAC capture ON for this device. Opt-in: the zero value
	// (disabled) means no capture until the server explicitly enables it, so a
	// device with no PAM policy — or one talking to a server that never sends
	// the field — never prompts the user before the first heartbeat says so.
	uacInterceptionEnabled atomic.Bool

	// Service & process monitoring
	monitor *monitoring.Monitor

	// OneDrive helper state captured on config apply, reported next heartbeat.
	onedriveMu    sync.Mutex
	onedriveState *onedrivehelper.DeviceState

	// Cached device role classification (computed once at startup)
	cachedDeviceRole string

	// Cached virtualization classification (issue #1387) — the orthogonal
	// "is this a VM and on what hypervisor" attribute. Computed in the same
	// hardware-collection pass as cachedDeviceRole and guarded by h.mu.
	//
	// cachedVirtComputed gates the heartbeat send: virtualization is derivable
	// ONLY from full hardware collection (CollectHardware), which runs in a
	// background goroutine that can take ~75s on Windows and may fail. Until it
	// succeeds, cachedIsVirtual is its zero value (false) — an affirmative
	// "physical" claim we have NOT actually established. Sending that false
	// would overwrite the correct is_virtual/platform that synchronous
	// enrollment already persisted for a real VM (the server treats a present
	// false as authoritative and clears the platform). So we send the
	// virtualization fields only once cachedVirtComputed is true; before that
	// the heartbeat omits them (nil) and the server leaves the stored value
	// untouched — same "don't touch" semantics as an old agent that lacks the
	// field entirely.
	cachedIsVirtual    bool
	cachedVirtPlatform string
	cachedVirtComputed bool

	// Cached system info (hostname, OS version) — refreshed every 10 min
	cachedSysInfo      *collectors.SystemInfo
	lastSysInfoRefresh time.Time

	// Last control_plane health component recorded (#8869), so the monitor is
	// only updated when it changes (Monitor.Update warn-logs every non-healthy
	// call). Guarded by mu.
	lastControlPlaneStatus  health.Status
	lastControlPlaneMessage string
	// controlPlaneBlockedWarned latches the noteControlPlaneBlockedLiveness
	// WARN to once per blocked streak (#8868). Reset on a successful
	// heartbeat via clearControlPlaneBlockedLatch.
	controlPlaneBlockedWarned atomic.Bool
	// controlPlaneBlockedUnrecordedWarned latches the WARN for a streak in
	// which neither the state file nor IPC recorded the marker.
	controlPlaneBlockedUnrecordedWarned atomic.Bool
	// blocks holds control-plane block episodes (#8868). nil in most test
	// literals; every blockTracker method is nil-receiver safe.
	blocks *blockTracker

	// Tracks whether the read-only FS error has been logged (prevents log spam)
	updateReadOnlyLogged bool

	// Cooldown state for an upgrade target the server refused as untrusted
	// (updater.ErrUntrustedRelease / HTTP 409). Guarded by untrustedReleaseMu
	// because doUpgrade runs on a goroutine per heartbeat. Issue #3544.
	untrustedReleaseMu  sync.Mutex
	untrustedReleaseVer string
	untrustedReleaseAt  time.Time

	// Cooldown state for an upgrade target whose staged binary failed macOS
	// code-signature verification (updater.ErrCodeSignatureInvalid). Same
	// shape and rationale as the untrustedRelease trio above — terminal for
	// that version, recoverable once a good artifact is published. Issue #3458.
	badSignatureMu  sync.Mutex
	badSignatureVer string
	badSignatureAt  time.Time

	// Exponential per-target backoff after a deterministic artifact failure
	// (checksum or manifest) on the agent, backup, user-helper and watchdog
	// download paths. See artifact_backoff.go. Issue #7516.
	artifactBackoff updater.TargetBackoff

	// Persisted per-version latch for a self-update that restarted on the
	// previous binary (the swap did not take). Survives the restart that
	// every Windows attempt costs. See update_outcome.go. Issue #9751.
	// updateHelperLogDir is where the Windows helper's failure logs are read
	// from; "" means os.TempDir(). Both are test seams.
	updateLatch        *updater.FailureLatch
	updateLatchOnce    sync.Once
	updateHelperLogDir string
	// Episode state for upgrades deferred by an in-progress backup job, so a
	// deferral that persists is logged above Info (update_outcome.go, #9751).
	upgradeBackupDeferral backupDeferralState
	// Last latch notice logged at warn by this process (update_outcome.go).
	updateLatchNoticeMu  sync.Mutex
	updateLatchNoticeKey string

	// Path to the agent state file, set by main after startup.
	statePath                   string
	pamLifetimeManager          pamlifetime.Manager
	pamPolicyMu                 sync.Mutex
	pamPolicyDesiredMu          sync.Mutex   // never held across lifecycle or account operations
	pamPolicyEnabled            bool         // latest desired policy, guarded by pamPolicyDesiredMu
	pamPolicyRevision           uint64       // guarded by pamPolicyDesiredMu
	pamPolicyAppliedRevision    uint64       // guarded by pamPolicyDesiredMu
	pamAccountProvisioned       atomic.Bool  // never rotate an account retained by reconciliation or repeated heartbeats
	pamProvisionAccountFn       func() error // test seam; production uses elevaccount on Windows
	pamReconciled               atomic.Bool
	pamReceivedObservationReady atomic.Bool
	pamVerificationAvailable    atomic.Bool
	// PAM startup reconciliation has a separate, non-expiring REST outbox.
	// pamReconciliationMu protects only the small in-memory staged set and
	// availability/error markers; it is never held across disk or network I/O.
	pamReconciliationOutbox           *pamReconciliationOutbox
	pamReconciliationMu               sync.Mutex
	pamReconciliationStaged           map[string]pamlifetime.Result
	pamReconciliationStagedReasons    map[string]string
	pamReconciliationBlocked          map[string]struct{}
	pamReconciliationIdentityFailures int
	pamReconciliationManagerAvailable bool
	pamReconciliationWake             chan struct{}
	pamReconciliationRetryOnce        sync.Once
	pamReconciliationPassRunning      atomic.Bool
	// pamBindingV1Fallback latches when a server refused binding protocol v2
	// with 400 (#8206); the process then asks for v1 until it restarts.
	pamBindingV1Fallback atomic.Bool
	// pamRetirementRefusalsLogged bounds the refused-retirement log to once
	// per observation and reason.
	pamRetirementRefusalsLogged                 sync.Map
	pamLocalReconcileRunning                    atomic.Bool
	pamReconciliationResolverUnavailable        bool
	pamReconciliationAcknowledgementUnavailable bool
	pamReconciliationLogInitialized             bool
	pamReconciliationLastLogSignature           string
	// Test seams. Production uses resolvePamBindings and
	// submitPamReconciliationResult when these are nil.
	pamResolveBindingsFn   func(context.Context, []pamBindingCandidate) ([]pamBindingDisposition, error)
	pamSubmitResultFn      func(context.Context, string, pamlifetime.Result) (pamResultAcknowledgement, error)
	pamReconciliationLogFn func(PamReconciliationStatus, string, pamReconciliationLogSample)

	// sendHeartbeatFn is an optional override used by tests to replace the
	// real sendHeartbeat call inside sendHeartbeatWithWatchdog. nil in
	// production — the real sendHeartbeat method is invoked.
	sendHeartbeatFn func()

	// sendInventoryFn is an optional override used by tests to replace the
	// real sendInventory call inside handleRefreshInventory. nil in
	// production — the real sendInventory method is invoked.
	sendInventoryFn func()

	// sendSoftwareInventoryFn is an optional override used by tests to replace
	// the post-uninstall software re-report inside handleSoftwareUninstall. nil
	// in production — the real sendSoftwareInventory method runs in its own
	// goroutine.
	sendSoftwareInventoryFn func()

	// userHelperDownloader is an optional test seam: when non-nil,
	// prefetchUserHelper calls this instead of constructing a real
	// updater.Updater and invoking DownloadBinary. nil in production.
	// Signature mirrors updater.Updater.DownloadBinary so the production
	// default can be a one-line shim.
	userHelperDownloader func(targetVersion string) (string, error)

	// userHelperGOOS is an optional test seam: when non-empty, replaces
	// runtime.GOOS in prefetchUserHelper. nil/"" in production — the real
	// runtime.GOOS value is used so the prefetch only runs on Windows.
	userHelperGOOS string

	// userHelperInstaller is an optional test seam: when non-nil,
	// reconcileUserHelper calls this instead of performing the real on-disk
	// install (copy into place + broker hash-allowlist refresh). nil in
	// production. Signature is (tempPath, installPath, version).
	userHelperInstaller func(tempPath, installPath, version string) error

	// userHelperInstallMu serializes installUserHelperBinary so a manual
	// dev_update and the periodic reconcile can't run the
	// taskkill→copy→rename→allowlist-refresh sequence concurrently and race on
	// the shared backup target / install path.
	userHelperInstallMu sync.Mutex

	// userHelperReconcileFailures counts consecutive reconcileUserHelper
	// failures so a permanently-unfetchable helper escalates from WARN to a
	// distinct, greppable ERROR instead of looping at WARN forever. Reset to 0
	// on the first success.
	userHelperReconcileFailures atomic.Int32

	// watchdogUpgradeInProgress guards handleWatchdogUpgrade so overlapping
	// heartbeat-delivered watchdogUpgradeTo signals don't run the
	// download→replace→service-restart sequence concurrently.
	watchdogUpgradeInProgress atomic.Bool

	// watchdogInstaller is an optional test seam: when non-nil,
	// handleWatchdogUpgrade calls this instead of the real platform-specific
	// installAndRestartWatchdog (which downloads the watchdog component, swaps
	// the on-disk binary, and restarts the watchdog service). nil in production.
	watchdogInstaller func(targetVersion string) error

	// watchdogVersionReader is an optional test seam: when non-nil,
	// installedWatchdogVersion calls this instead of the real on-disk read
	// (readInstalledWatchdogVersion, which execs `breeze-watchdog status`). It
	// returns (version, stable) — stable=false marks a transient failure that
	// must NOT be cached. nil in production.
	watchdogVersionReader func() (string, bool)

	// watchdog upgrade bookkeeping, guarded by watchdogUpgradeMu. The server
	// keeps sending watchdogUpgradeTo until a watchdog FAILOVER heartbeat
	// reports the new version — but a healthy (monitoring) watchdog doesn't
	// heartbeat, so the signal can repeat indefinitely after a successful swap.
	// watchdogInstalledVersion is a permanent (process-lifetime) skip for a
	// target we already installed; watchdogLastAttempt* throttles retries of a
	// FAILING target so we don't re-download + restart the service every tick.
	watchdogUpgradeMu        sync.Mutex
	watchdogInstalledVersion string
	// watchdogEnsure is the bounded install-a-missing-watchdog path (#8619),
	// wired by EnableWatchdogEnsure on the agent's start path. nil = not
	// wired: handleWatchdogUpgrade behaves exactly as before.
	watchdogEnsure         *watchdogEnsureState
	watchdogLastAttemptVer string
	watchdogLastAttemptAt  time.Time
	// watchdogVersionDisk caches the version parsed from the on-disk watchdog
	// binary so we exec it at most once per process run; watchdogVersionRead
	// records that a STABLE read happened (not installed, or a successful read).
	// A transient read failure is not cached, so it retries next tick. A
	// successful swap sets watchdogInstalledVersion, which takes priority here.
	// watchdogVersionReadWarned throttles the ship-to-server WARN for a
	// present-but-unreadable watchdog to once per failure streak (re-armed on the
	// next stable read) so a wedged/old watchdog doesn't emit ~1 warn/heartbeat.
	watchdogVersionDisk       string
	watchdogVersionRead       bool
	watchdogVersionReadWarned bool

	// backupVersionReader is an optional test seam: when non-nil,
	// installedBackupVersion calls this instead of the real on-disk read
	// (readInstalledBackupVersion, which execs `breeze-backup --version`). It
	// returns (version, outcome) — see backupProbeOutcome for what each
	// outcome means and how it is cached. nil in production.
	backupVersionReader func() (string, backupProbeOutcome)

	// backupVersionMu guards the backupVersion* cache fields below, mirroring
	// the watchdog version cache above but kept separate since it has nothing
	// to do with watchdog upgrade bookkeeping.
	backupVersionMu sync.Mutex
	// backupVersionDisk caches the version parsed from the on-disk breeze-backup
	// binary so we exec it at most once per process run (until invalidated).
	// backupVersionOutcome is the outcome that produced backupVersionDisk;
	// backupVersionRead records that a DURABLY-cached read happened (ok or
	// not-installed) — a probe failure is cached separately, on a cooldown
	// (backupVersionProbeFailedAt + backupVersionProbeCooldown), and an
	// unresolved-path failure is never cached at all. backupVersionReadWarned
	// throttles the ship-to-server WARN for a present-but-unreadable backup
	// helper to once per failure streak (re-armed on the next ok/not-installed
	// read) so a wedged/old binary doesn't emit ~1 warn/heartbeat.
	backupVersionDisk          string
	backupVersionOutcome       backupProbeOutcome
	backupVersionProbeFailedAt time.Time
	backupVersionRead          bool
	backupVersionReadWarned    bool

	// backupProtocolReader is a test seam for the --protocol-info probe
	// (readInstalledBackupProtocols); nil in production. The cache fields
	// below are guarded by backupVersionMu and cleared by
	// invalidateBackupVersionCache, exactly like the version cache.
	backupProtocolReader func() backupProtocolProbe
	backupProtocolValue  backupipc.ProtocolInfo
	backupProtocolRead   bool
	// backupProtocolRetryAt and backupProtocolFailures drive the short
	// backoff after a probe that ran but got no answer; see backupProtocols.
	backupProtocolRetryAt  time.Time
	backupProtocolFailures int
	// backupProtocolGen is bumped by invalidateBackupVersionCache; a probe
	// that started before a helper swap does not cache its answer.
	backupProtocolGen uint64
	// backupProtocolLogState is the last reported/unknown state logged, so
	// the log fires once per state change rather than once per heartbeat.
	// Cleared by invalidateBackupVersionCache so a new helper's first answer
	// is always logged.
	backupProtocolLogState string
	// backupProtocolStateLogger and backupProtocolTimeout are test seams (nil
	// / zero in production: log via the package logger, and
	// backupVersionReadTimeout).
	backupProtocolStateLogger func(state string, probe backupProtocolProbe)
	backupProtocolTimeout     time.Duration

	// backupHelperDownloader is an optional test seam: when non-nil,
	// prefetchBackupHelper / reconcileBackupHelper call this instead of
	// constructing a real updater.Updater (Component: "backup") and invoking
	// DownloadBinary. nil in production. Signature mirrors
	// updater.Updater.DownloadBinary.
	backupHelperDownloader func(targetVersion string) (string, error)

	// backupHelperInstaller is an optional test seam: when non-nil,
	// reconcileBackupHelper calls this instead of the real installBackupBinary
	// (copy into place + broker hash-allowlist refresh + version-cache
	// invalidation). nil in production. Signature is
	// (tempPath, installPath, version).
	backupHelperInstaller func(tempPath, installPath, version string) error

	// backupHelperStopIfIdle is an optional test seam: when non-nil,
	// reconcileBackupHelper calls this instead of
	// h.sessionBroker.StopBackupHelperIfIdle(). nil in production — and
	// whenever h.sessionBroker itself is nil, which is treated as "nothing to
	// stop, proceed" rather than calling a method on a nil broker.
	backupHelperStopIfIdle func() bool

	// backupStopForRestart is an optional test seam: when non-nil, the reboot
	// manager's backup gate calls it instead of
	// h.sessionBroker.StopBackupRunsForRestart() (#13812). nil in production.
	backupStopForRestart func() int

	// updateStatusSender is an optional test seam: when non-nil,
	// sendUpdateStatus calls it instead of the websocket client. nil in
	// production.
	updateStatusSender func(targetVersion string)

	// backupForwarderOverride replaces the session broker for
	// forwardToBackupHelper, and verificationClock time.Now for a
	// verification's receipt stamp and its lane wait. Test seams; nil in
	// production.
	backupForwarderOverride backupHelperForwarder
	verificationClock       func() time.Time

	// backupHelperInstallMu serializes installBackupBinary so the periodic
	// reconcile and any future manual dev-push surface for this component
	// can't race on the shared install path, mirroring userHelperInstallMu.
	backupHelperInstallMu sync.Mutex

	// backupHelperReconcileFailures counts consecutive reconcileBackupHelper
	// failures so a permanently-unfetchable/uninstallable backup binary
	// escalates from WARN to a distinct, greppable ERROR instead of looping at
	// WARN forever. Reset to 0 on the first success (or when found healthy).
	// Mirrors userHelperReconcileFailures.
	backupHelperReconcileFailures atomic.Int32

	// backupPrefetchFailureMu guards the two fields below, which track
	// consecutive backupUpgradeCompanion prefetch failures FOR ONE TARGET
	// VERSION, mirroring the target-version dedupe style of
	// watchdogLastAttemptVer/watchdogLastAttemptAt above. Unlike the watchdog
	// dedupe (which throttles retries), this is an escape hatch: a backup
	// artifact that is permanently missing for a given release (self-hosted
	// server with no backup binaries registered, or a release tag missing the
	// asset) must not wedge agent upgrades forever just because a breeze-backup
	// binary happens to already be installed. See backupUpgradeCompanion.
	backupPrefetchFailureMu sync.Mutex
	// backupPrefetchFailureVersion is the targetVersion the current failure
	// streak below is counted against. A prefetch failure for a DIFFERENT
	// target resets the streak — an operator cutting a new release shouldn't
	// inherit a stale failure count from the release before it.
	backupPrefetchFailureVersion string
	// backupPrefetchFailureCount is the consecutive prefetch-failure count for
	// backupPrefetchFailureVersion. Reset to 0 on a successful prefetch or a
	// target-version change. At backupPrefetchFailureCap, backupUpgradeCompanion
	// proceeds agent-only instead of aborting, logging an ERROR that the backup
	// binary will drift until reconcile succeeds.
	backupPrefetchFailureCount int

	hbConsecutiveFailures int // guarded by h.mu

	// parkedState is whether the device waits in its partner's holding area
	// (#8318 D-1a, parked_mode.go). Nil-safe: nil is never parked.
	parkedState *parked.State
	// parkedSelfRenewAt is the UnixNano of the last self-initiated renewal
	// started while parked (parkedSelfRenewAllowed).
	parkedSelfRenewAt atomic.Int64
	// parkedResumePending and parkedResumeRanAt are, per resume send, whether
	// a task for it is waiting out the stagger and when one last ran
	// (resumeAfterParked, parkedResumeMinInterval). Guarded by h.mu.
	parkedResumePending map[string]bool
	parkedResumeRanAt   map[string]time.Time
}

type rollbackController interface {
	Execute(context.Context, rollbackstate.Directive) error
	Reconcile(context.Context) error
	Active() bool
	PendingObservation() (*rollbackstate.Observation, error)
	Acknowledge(string) error
}

func New(cfg *config.Config) *Heartbeat {
	return NewWithVersion(cfg, "0.1.0", nil, nil)
}

func newHeartbeatHTTPClient(tlsCfg *tls.Config) *http.Client {
	// ech.NewTransport clones DefaultTransport so proxy support
	// (ProxyFromEnvironment) and the idle-conn/timeout defaults survive; a
	// bare &http.Transport{} would silently strand proxied agents. Dials go
	// through the last-known-good DNS cache (#2288) and TLS through the shared
	// ECH dialer (#8869), plain-first. TLS (including the mTLS client cert)
	// sits above the cache, so hostname verification is unchanged — the cache
	// alters where we dial, never what we trust. A nil tlsCfg is handled.
	// Every call on this client carries the device credential, so redirects
	// follow the shared credentialed-request policy.
	return httpguard.NewClient(ech.NewTransport(tlsCfg), 30*time.Second)
}

// NewWithVersion builds the heartbeat. certs is the process's mTLS client
// certificate holder (#14579); nil gives the heartbeat a private, empty one.
// The heartbeat stores every promoted certificate in it, so every client that
// reads it follows the promotion.
func NewWithVersion(cfg *config.Config, version string, token *secmem.SecureString, certs *mtls.ClientCertSource) *Heartbeat {
	secToken := token
	if secToken == nil && cfg.AuthToken != "" {
		secToken = secmem.NewSecureString(cfg.AuthToken)
	}

	// The shared ECH dialer reads no config; this process configures it
	// before any transport over it is built (#8869).
	ech.Configure(cfg.ECH, cfg.ECHServerEnabled)

	if certs == nil {
		certs = mtls.NewClientCertSource(nil)
	}

	// Build HTTP client with optional mTLS transport
	httpClient := newHeartbeatHTTPClient(certs.TLSConfig())

	outbox := openResultOutbox(cfg.AgentID)
	outboxRoot := outbox.dir
	h := &Heartbeat{
		config:        cfg,
		secureToken:   secToken,
		client:        httpClient,
		certSource:    certs,
		parkedState:   parked.New(),
		stopChan:      make(chan struct{}),
		pamUnableStop: make(chan struct{}),
		// Memory-only until SetStatePath gives it a file.
		pamDeclines:        pamdecline.NewStore("", nil),
		pamWithdrawKick:    make(chan struct{}, 1),
		userHelperTaskKick: make(chan struct{}, 1),
		metricsCol:         collectors.NewMetricsCollector(),
		hardwareCol:        collectors.NewHardwareCollector(),
		softwareCol:        collectors.NewSoftwareCollectorWithVersion(version),
		inventoryCol:       collectors.NewInventoryCollector(),
		vpnCol:             collectors.NewVPNCollector(),
		changeTrackerCol: collectors.NewChangeTrackerCollector(
			filepath.Join(config.GetDataDir(), "change_tracker_snapshot.json"),
		),
		sessionCol:                     collectors.NewSessionCollector(),
		policyStateCol:                 collectors.NewPolicyStateCollector(),
		patchCol:                       collectors.NewPatchCollector(),
		patchMgr:                       patching.NewDefaultManager(cfg),
		connectionsCol:                 collectors.NewConnectionsCollector(),
		eventLogCol:                    collectors.NewPersistentEventLogCollector(filepath.Join(config.GetDataDir(), "eventlog_bookmarks.json")),
		blocks:                         newBlockTracker(filepath.Join(config.GetDataDir(), controlPlaneBlockFile), time.Now),
		netAttach:                      newNetAttachReporter(filepath.Join(config.GetDataDir(), "network-attachment-state.json")),
		bootCol:                        collectors.NewBootPerformanceCollector(),
		reliabilityCol:                 collectors.NewReliabilityCollector(),
		agentVersion:                   version,
		executor:                       executor.New(cfg),
		desktopMgr:                     desktop.NewSessionManager(),
		wsDesktopMgr:                   desktop.NewWsSessionManager(),
		terminalMgr:                    terminal.NewManager(),
		tunnelMgr:                      tunnel.NewManager(false),
		securityScanner:                &security.SecurityScanner{Config: cfg},
		pool:                           workerpool.New(cfg.MaxConcurrentCommands, cfg.CommandQueueSize),
		verificationPool:               workerpool.New(cfg.MaxConcurrentCommands, cfg.CommandQueueSize),
		healthMon:                      health.NewMonitor(),
		retryCfg:                       httputil.DefaultRetryConfig(),
		seenCommands:                   make(map[string]time.Time),
		resultOutbox:                   outbox,
		commandJournal:                 openCommandJournal(outbox),
		pamReconciliationOutbox:        newPamReconciliationOutbox(outboxRoot),
		pamReconciliationStaged:        make(map[string]pamlifetime.Result),
		pamReconciliationStagedReasons: make(map[string]string),
		pamReconciliationBlocked:       make(map[string]struct{}),
		pamReconciliationWake:          make(chan struct{}, 1),
		desktopTargets:                 make(map[string]string),
		hwhealthCol:                    hwhealth.New(hwhealth.Options{DataDir: config.GetDataDir(), ExtraToolDirs: cfg.Hardware.ToolDirs}),
		hwConfig:                       hwhealth.Config{Enabled: true, PollInterval: 10 * time.Minute, DiskHealthInterval: time.Hour},
	}
	// Patch outcome snapshots are authenticated with a key derived from the
	// token; set before Recover reads them for interrupted installs (#14130).
	setPatchOutcomeKeySource(secToken)
	// Before any websocket exists, so the first connect's outbox replay carries
	// a failed result for every command the previous process died running
	// (#8296).
	h.recoverCommands()
	// After Recover has read the vendor update run marker for its synthetic
	// result, and before any command can start a new run (#11065).
	recoverOemRunsAtStart(h.commandJournal, h.resultOutbox)
	h.hwContext, h.hwCancel = context.WithCancel(context.Background())
	h.initTimeSync()
	h.initWorkloads()
	h.initWake()
	h.accepting.Store(true)
	h.isService = cfg.IsService
	h.isHeadless = cfg.IsHeadless
	h.supportMode = cfg.SupportMode
	h.supportWorkDir = cfg.SupportWorkDir

	// Classify device role once at startup and cache system info.
	// CollectHardware spawns WMIC processes on Windows which can take up to
	// ~75 s and would delay the service reporting "Running" to the SCM,
	// causing the MSI installer to stall. Compute an initial role from
	// CollectSystemInfo (fast) then refine it in a goroutine once hardware
	// data is available. The goroutine holds h.mu only for the final write;
	// sysInfo is a freshly allocated pointer not mutated after this point.
	if sysInfo, err := h.hardwareCol.CollectSystemInfo(); err == nil {
		h.cachedSysInfo = sysInfo
		h.lastSysInfoRefresh = time.Now()
		h.mu.Lock()
		h.cachedDeviceRole = collectors.ClassifyDeviceRole(sysInfo, nil)
		h.mu.Unlock()
		go func(sysInfo *collectors.SystemInfo) {
			defer observability.Recoverer("heartbeat.hardwareCollect")
			hwInfo, err := h.hardwareCol.CollectHardware()
			if err != nil {
				log.Warn("hardware collection failed in background; device role will use system-info-only classification and virtualization detection (#1387) is unavailable — heartbeat will omit is_virtual so the enroll-time value is preserved", "error", err.Error())
				return
			}
			virt := collectors.ClassifyVirtualization(hwInfo)
			h.mu.Lock()
			h.cachedDeviceRole = collectors.ClassifyDeviceRole(sysInfo, hwInfo)
			h.cachedIsVirtual = virt.IsVirtual
			h.cachedVirtPlatform = virt.Platform
			h.cachedVirtComputed = true
			h.mu.Unlock()
		}(sysInfo)
	} else {
		log.Warn("system info collection failed at startup; device role defaulting to workstation", "error", err.Error())
		h.mu.Lock()
		h.cachedDeviceRole = "workstation"
		h.mu.Unlock()
	}

	// Initialize Breeze Assist manager
	helperCtx, helperCancel := context.WithCancel(context.Background())
	go func() { <-h.stopChan; helperCancel() }()

	if runtime.GOOS == "windows" && cfg.IsService {
		h.helperMgr = helper.New(helperCtx, h.ServerURL, secToken, cfg.AgentID,
			helper.WithSessionEnumerator(helper.NewPlatformEnumerator()),
			helper.WithAgentVersion(version),
			// Providers, not values: both fields are replaced at runtime (the
			// manifest-trust-pin path and applyManifestKeyDelegations rewrite
			// the pinned set; configUpdate can flip the key-ID requirement), so
			// a by-value snapshot would freeze the helper's trust while the
			// main/watchdog updaters follow the change. Same asymmetry
			// WithBackupServerURL already avoided on the next line.
			helper.WithManifestKeys(h.pinnedManifestPubKeys),
			helper.WithRequireManifestSigningKeyID(h.requireManifestSigningKeyID),
			helper.WithBackupServerURL(h.BackupServerURL),
			// Only the installed agent may install, update, spawn or remove
			// the host's machine-wide Assist; see config.IsInstalledAgent.
			helper.WithMachineInstallOwner(cfg.IsInstalledAgent && !cfg.SupportMode),
			// Re-hash the broker's allowlist when a new helper binary lands, or
			// the broker rejects it until the agent restarts (#7043). Reads
			// h.sessionBroker at call time: the broker is built further down.
			helper.WithOnInstalled(h.onHelperInstalled),
			helper.WithSpawnFunc(func(sessionKey, binaryPath string, args ...string) (int, error) {
				// Try launching via connected user-role helper first (runs as
				// the logged-in user, so the Tauri app inherits user identity).
				if h.sessionBroker != nil {
					if err := h.sessionBroker.LaunchProcessViaUserHelperForSession(sessionKey, binaryPath, args...); err == nil {
						return 0, nil // PID unknown when launched via IPC; refreshPID will reconcile
					} else {
						log.Debug("user helper launch failed, falling back to direct spawn",
							"error", err.Error())
					}
				}

				return spawnAssistDirect(sessionKey, binaryPath, args)
			}),
		)
	} else {
		// NOTE: h.sessionBroker is not constructed until later in this constructor
		// (the userHelperBrokerReason block below), so a broker-backed headless spawn arm here
		// would always be dead code; the user-role IPC spawn path is wired via the
		// session broker after it exists.
		h.helperMgr = helper.New(helperCtx, h.ServerURL, secToken, cfg.AgentID,
			helper.WithSessionEnumerator(helper.NewPlatformEnumerator()),
			helper.WithAgentVersion(version),
			// Providers, not values: both fields are replaced at runtime (the
			// manifest-trust-pin path and applyManifestKeyDelegations rewrite
			// the pinned set; configUpdate can flip the key-ID requirement), so
			// a by-value snapshot would freeze the helper's trust while the
			// main/watchdog updaters follow the change. Same asymmetry
			// WithBackupServerURL already avoided on the next line.
			helper.WithManifestKeys(h.pinnedManifestPubKeys),
			helper.WithRequireManifestSigningKeyID(h.requireManifestSigningKeyID),
			helper.WithBackupServerURL(h.BackupServerURL),
			// Only the installed agent may install, update, spawn or remove
			// the host's machine-wide Assist; see config.IsInstalledAgent.
			helper.WithMachineInstallOwner(cfg.IsInstalledAgent && !cfg.SupportMode),
			// Re-hash the broker's allowlist when a new helper binary lands, or
			// the broker rejects it until the agent restarts (#7043). Reads
			// h.sessionBroker at call time: the broker is built further down.
			helper.WithOnInstalled(h.onHelperInstalled),
		)
	}

	// Initialize service & process monitoring
	h.monitor = monitoring.New(h.sendMonitoringResults)

	// Trigger wallpaper crash recovery (restores wallpaper if agent crashed
	// mid-session). The Windows service, in session 0, cannot set a wallpaper:
	// the manager skips recovery there and leaves the record for the SYSTEM
	// helper in the user's session, which recovers it at start (#13043).
	_ = desktop.GetWallpaperManager()

	// Initialize audit logger if enabled
	if cfg.AuditEnabled {
		auditLogger, err := audit.NewLogger(cfg)
		if err != nil {
			log.Error("failed to start audit logger", "error", err.Error())
			h.healthMon.Update("audit", health.Unhealthy, err.Error())
		} else {
			h.auditLog = auditLogger
		}
	}

	// Initialize session broker for user helpers (IPC).
	// Enable IPC session broker when running as a service, headless, as a root
	// Linux daemon, or when explicitly configured (userHelperBrokerReason). macOS daemons handle desktop capture directly
	// but still need the broker for user-context operations (run_as_user
	// scripts and Breeze Helper launch).
	// The MSP identity cache (#10190 W03) exists with or without the broker:
	// it is what the device was last told, kept offline.
	h.initPromptIdentity(config.GetDataDir())

	if reason := userHelperBrokerReason(runtime.GOOS, cfg, os.Geteuid()); reason != "" {
		socketPath := cfg.IPCSocketPath
		if socketPath == "" {
			socketPath = ipc.DefaultSocketPath()
		}
		h.sessionBroker = sessionbroker.New(socketPath, h.handleUserHelperMessage)
		// Before Listen: a Linux desktop helper keeps a CanCapture claim only
		// with desktop_wayland_helper on and the Wayland backend in this build
		// (#12117); always false until that backend ships.
		h.sessionBroker.SetLinuxWaylandCaptureAuthorized(
			linuxWaylandCaptureAuthorizer(runtime.GOOS, cfg, desktop.WaylandBackendCompiled))
		h.sessionBroker.SetAssistAccountsPath(filepath.Join(config.GetDataDir(), sessionbroker.AssistAccountsFileName))
		h.principalTokens = h.newHeartbeatPrincipalTokens()
		h.sessionBroker.SetSessionClosedHandler(func(session *sessionbroker.Session) {
			h.handleHelperSessionClosed(session)
			h.principalTokens.sessionClosed(session)
		})
		h.sessionBroker.SetSessionAuthenticatedHandler(h.handleHelperSessionAuthenticated)
		h.startPromptHost(config.GetDataDir())
		// Retain the helper-scoped token so connect-time pushes have it even after
		// the config copy is cleared post-persist during rotation.
		h.setHelperToken(h.config.HelperAuthToken)
		log.Info("user helper IPC enabled", "socket", socketPath, "reason", reason)

		// Pre-create the SCM session event channel so it's available before
		// Start() runs. The service handler (service_windows.go) can begin
		// forwarding events as soon as startAgent() returns.
		if cfg.IsService && runtime.GOOS == "windows" {
			h.scmSessionCh = make(chan sessionbroker.SCMSessionEvent, 16)
		}
	}

	// Register winget provider (SYSTEM/machine-scope; see winget_register_windows.go)
	h.registerSystemWinget()

	// Initialize reboot manager. Warnings and the interactive postponement
	// prompt go to the desktop helper through the session broker first, and to
	// the daemon-drawn Linux dialog when no helper session took them — see
	// chainedRebootPrompt in reboot_prompt.go for why the order is that way and
	// why patching.Desktop* is a no-op off Linux.
	h.rebootMgr = patching.NewRebootManagerWithPrompt(
		chainedRebootNotify(
			func(title, body, urgency string) {
				if h.sessionBroker != nil {
					h.sessionBroker.BroadcastNotification(title, body, urgency)
				}
			},
			patching.DesktopNotify,
			func() bool {
				return h.sessionBroker != nil && len(h.sessionBroker.SessionsWithScope("notify")) > 0
			},
		),
		chainedRebootPrompt(
			rebootPromptFunc(func(req ipc.NotifyRequest, timeout time.Duration) (ipc.NotifyResult, error) {
				if h.sessionBroker == nil {
					return ipc.NotifyResult{}, nil
				}
				return h.sessionBroker.RequestNotificationDecision(req, timeout)
			}),
			patching.DesktopPrompt,
		),
		cfg.PatchRebootMaxPerDay,
	)
	// The boot a pending restart was scheduled in (#12827): a restart from an
	// earlier boot is never restored. The same identity network isolation
	// relies on; it falls back to a per-process id, which restores nothing.
	h.rebootMgr.SetBootID(isolation.SystemClock().BootID)
	// ...and the enrollment: a reinstall or re-enroll keeps the data folder
	// but gets a new agent id, and must not inherit the old one's restart.
	h.rebootMgr.SetEnrollment(func() string { return h.config.AgentID })
	flashguard.Default().SetCountdownProbe(h.rebootMgr.OSCountdownArmed)
	// A countdown noted, or a firmware restart hold set, before the machine last
	// restarted is over (#14541). Every reader applies that rule; this tidies.
	flashguard.Default().ClearAfterRestart()
	// A restart the agent starts waits for, then stops, a running backup
	// (#13812).
	h.wireRebootBackupGate()
	// The restart card (#10190 W05): each rung is offered to the prompt host
	// first; a rung no session can draw goes out as above, unchanged.
	if card := h.newRestartCard(); card != nil {
		h.rebootMgr.SetRestartSurface(card)
	}

	// Set backup binary path for IPC forwarding to breeze-backup helper
	h.backupBinaryPath = cfg.BackupBinaryPath

	// For direct mode (non-service), notify API when WebRTC peer drops.
	// In service/headless mode this is handled via IPC from the user helper.
	// Linux always registers it: a Linux box may boot headless (no graphical
	// session yet) but still serve desktop captures directly (there is no IPC
	// helper on Linux in Phase 1), so its WebRTC disconnects must be reported
	// here. The callback is nil-checked at every fire site and inert in helper
	// mode, so registering it unconditionally on Linux is safe.
	if (!cfg.IsService && !cfg.IsHeadless) || runtime.GOOS == "linux" {
		h.desktopMgr.OnSessionStopped = func(sessionID, reason string) {
			h.sendDesktopDisconnectNotification(sessionID, reason)
		}
		h.desktopMgr.OnClipboardSummary = func(sessionID string, summary ipc.ClipboardSummary) {
			go h.sendDesktopClipboardSummary(sessionID, summary)
		}
	}

	// The desktop watchdog has no transport of its own — this process owns the
	// command socket, so it drives every lease renewal. Registered
	// unconditionally (not only in direct mode): the service process runs the
	// renewals for helper-hosted sessions too.
	h.desktopMgr.RequestRevocationLeaseRenew = h.requestRevocationLeaseRenew
	// Trickle ICE (#9182): late local candidates of sessions hosted in this
	// process go to the API. Unconditional for the same reason as the lease
	// renewals: the callback only fires for sessions this process hosts.
	h.desktopMgr.OnLocalICECandidate = h.forwardLocalICECandidate
	// The WebSocket fallback stream renews the same lease over the same
	// socket, and a lease-driven stop is reported like a WebRTC peer drop and
	// ends the on-screen indicator and notice (handlers_desktop_stream.go).
	h.wireWsDesktopStreamHooks()
	// Same outbound renew, reached from the IPC side: a helper-hosted session's
	// watchdog lives in the helper process, so its renewals arrive here as
	// ipc.TypeDesktopLeaseRenew and are forwarded onto the command socket.
	h.leaseRenewRequester = h.requestRevocationLeaseRenew
	h.leaseSyncRequester = h.requestRevocationLeaseSync

	// Make the desktop start fence durable. A restart must not forget
	// a tombstone; anything the file does not cover fails closed through the
	// resync above.
	h.desktopStartFence.attachStore(desktopfence.NewStore(
		filepath.Join(config.GetDataDir(), "desktop-fence-state.json")))

	// Clean up any orphaned Screen Sharing left running from a previous crash.
	h.tunnelMgr.CleanupOrphanedVNC()
	h.initializeRollbackController()
	h.initializeContainment(config.GetDataDir())
	h.parkedState.SetObserver(h.onParkedTransition)

	return h
}

// SetWebSocketClient sets the WebSocket client for terminal output streaming
func (h *Heartbeat) SetWebSocketClient(ws *websocket.Client) {
	// Start's goroutines may already be running (flushOutboxIfConnected).
	h.mu.Lock()
	h.wsClient = ws
	h.mu.Unlock()
	// Opt-in diagnostic logger that reports per-tunnel bytesRecv/bytesSent
	// and the WS binary-frame channel depth every 5s. Off by default; set
	// BREEZE_TUNNEL_DIAG=1 in the agent's environment to enable when
	// debugging tunnel stalls or backpressure.
	if os.Getenv("BREEZE_TUNNEL_DIAG") == "1" && h.tunnelMgr != nil && ws != nil {
		h.tunnelMgr.StartDiagLogger(5*time.Second, ws.BinaryFrameChanStats)
	}
	// Send every unacknowledged result again as soon as the handshake completes
	// on every (re)connect — set here, before Start() is ever called on ws, so
	// there's no race with the read pump goroutine that invokes it.
	if ws != nil {
		ws.SessionID = h.commandJournal.Session
		ws.BeginBackupStartup = h.beginBackupStartup
		ws.OnReconcileOffered = h.sayHello
		ws.OnReconcileRequest = h.onReconcileRequest
		ws.OnConnected = h.replayUnacknowledgedResults
		// WebSocket desktop sessions get their input over this connection; those
		// over WebRTC do not, and do not count (#15154).
		if h.wsDesktopMgr != nil {
			ws.OnDisconnected = h.onCommandConnectionLost
			ws.QuickReconnectWanted = h.wsDesktopMgr.HasLiveSession
		}
		// Re-persist any command result that writePump popped but failed to
		// deliver (conn torn down mid-write, or a WriteMessage error) so it
		// isn't silently lost after SendResult already reported success. The
		// next reconnect's OnConnected replay redelivers it. (FIX 3) A result
		// that is stored already stays as it is.
		ws.OnResultWriteFailed = h.preserveUndeliveredResult
		// A stored result goes only once the server has answered for it
		// (#14621); until then the resend record reads it from the outbox.
		if h.resultOutbox != nil {
			ws.OnResultAcked = h.onResultAcked
			ws.OnResultRejected = h.onResultRejected
			ws.StoredResult = h.resultOutbox.Stored
			ws.LoadStoredResult = h.resultOutbox.Get
		}
		// Clear a command's in-flight journal entry only once its result is
		// queued or already in the outbox (#8296).
		ws.OnResultHandedOff = h.onWSResultHandedOff
		// W09: results of journaled commands go to the outbox while the
		// socket is down; ephemeral ones keep buffering in memory.
		ws.PersistResultWhileDisconnected = func(c websocket.Command) bool {
			return journalable(Command{ID: c.ID, Type: c.Type})
		}
		// Revocation-lease answers from the control plane. This process owns the
		// command socket, so it performs every renewal — including for sessions
		// whose capture actually runs in a user helper, which is told to stop
		// over IPC (handleStopDesktop) rather than talking to the API itself.
		ws.OnRevocationLease = h.applyRevocationLeaseAnswer
		// Trickle ICE (#9182): late local candidates out, relayed viewer
		// candidates in.
		h.desktopICESender = ws.SendDesktopICECandidate
		ws.OnDesktopICECandidate = h.onRemoteDesktopICECandidate
	}
}

// applyRevocationLeaseAnswer routes the server's answer to a lease renewal.
//
// A revocation stops the session through the SAME path an operator stop takes
// (handleStopDesktop), so the IPC-helper case is covered without a second
// teardown implementation: state-based routing sends TypeDesktopStop to the
// helper that owns the session, and falls back to the direct manager otherwise.
func (h *Heartbeat) applyRevocationLeaseAnswer(msg websocket.RevocationLeaseMessage) {
	if msg.SessionID == "" {
		return
	}
	// Every answer feeds the durable start fence — this is also the
	// resync channel a start for an unknown session waits on. Queued, never
	// applied inline: this callback runs on the WS read pump and a fence write
	// hits the disk.
	h.enqueueDesktopFenceAnswer(msg)

	// Resolve the deadlines ONCE (#11840). A current API sends them as time
	// remaining, measured here from when this agent asked for the renewal
	// (LeaseClockAnchor), so neither the device's wall clock nor any delay on
	// the way can make the lease outlast what the server granted. An older API
	// sends only absolute timestamps, read against the wall clock as before but
	// capped at the same ceilings, so a slow clock cannot stretch them.
	// Everything below, including the copy forwarded to a helper, uses these
	// resolved values.
	anchor := msg.LeaseClockAnchor()
	expiresAt := desktop.LeaseExpiry(anchor, msg.ExpiresInMs, msg.ExpiresAtUnixMs)
	hardDeadline := desktop.LeaseHardDeadline(anchor, msg.HardDeadlineInMs, msg.HardDeadlineUnixMs)
	msg = withResolvedLeaseDeadlines(msg, expiresAt, hardDeadline)

	// "I cannot answer right now" is not a renewal and not a revocation. It
	// ends a session whose FIRST renewal it is (owner decision 2) and is
	// otherwise the silence the grace window budgets for.
	if msg.Unavailable {
		h.desktopMgr.NoteLeaseUnavailable(msg.SessionID)
		if h.wsDesktopMgr != nil {
			h.wsDesktopMgr.NoteLeaseUnavailable(msg.SessionID)
		}
		go h.forwardRevocationLeaseToHelper(msg)
		return
	}
	// The answer must reach whichever process actually hosts the session. On a
	// service / daemon install that is a user helper, whose SessionManager is a
	// different object entirely — applying it only to h.desktopMgr is what left
	// every helper-hosted session unrenewed until its watchdog killed it.
	//
	// Unsolicited (SendNotify, not SendCommand) and off this goroutine: an IPC
	// write is bounded by a 30s deadline, and websocket/client.go documents
	// that this callback must not block. Reordering two in-flight answers is
	// harmless — a renewal only ever EXTENDS the expiry and a revocation is
	// sticky and outranks it, so a late renewal cannot resurrect a revoked
	// session.
	go h.forwardRevocationLeaseToHelper(msg)

	if !msg.Revoked {
		// The resolved deadlines are on the monotonic clock, so an NTP step
		// after receipt cannot extend a live lease either.
		h.desktopMgr.ApplyRevocationLease(msg.SessionID, expiresAt, hardDeadline)
		// A WebSocket fallback stream keeps the same lease (desktop/ws_lease.go).
		if h.wsDesktopMgr != nil {
			h.wsDesktopMgr.ApplyRevocationLease(msg.SessionID, expiresAt, hardDeadline)
		}
		return
	}

	log.Warn("remote desktop session revoked by the control plane",
		"sessionId", msg.SessionID, "reason", msg.Reason)
	// Mark it revoked first — synchronously, so the local watchdog is already
	// authoritative before anything below can fail or stall.
	h.desktopMgr.RevokeSession(msg.SessionID, msg.Reason)
	if h.wsDesktopMgr != nil {
		h.wsDesktopMgr.RevokeSession(msg.SessionID, msg.Reason)
	}
	// The stop itself runs OFF the read pump: handleStopDesktop does a 10s
	// synchronous IPC SendCommand and StopSession -> wg.Wait(), and
	// websocket/client.go documents that this callback must not block. With the
	// revocation already recorded (and forwarded to the helper above), nothing
	// here is load-bearing for correctness — it just ends the session sooner
	// than the next watchdog tick would.
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Error("panic stopping revoked desktop session", "error", fmt.Sprint(r))
			}
		}()
		result := handleStopDesktop(h, Command{
			ID:      "desk-stop-" + msg.SessionID,
			Type:    "stop_desktop",
			Payload: map[string]any{"sessionId": msg.SessionID},
		})
		if result.Status != "completed" {
			log.Warn("failed to stop revoked desktop session",
				"sessionId", msg.SessionID, "error", result.Error)
		}
	}()
}

// withResolvedLeaseDeadlines rewrites an answer's absolute deadlines to the
// resolved ones, in THIS device's wall clock, and drops the remaining-time
// form that has now been consumed. The helper reads the absolute fields
// against the same machine clock (desktop.MonotonicDeadline), so they land on
// the same instants; an older helper that knows nothing of #11840 reads them
// correctly too. A zero deadline stays absent.
//
// UnixMilli takes the deadline's WALL reading, so this is only right because
// every anchor carries the wall clock as of receipt: ReceivedAt is a plain
// time.Now(), and RequestedAt is derived from it by the request's monotonic
// age (websocket.leaseRequestedAt), never from the agent's start time.
func withResolvedLeaseDeadlines(msg websocket.RevocationLeaseMessage, expiresAt, hardDeadline time.Time) websocket.RevocationLeaseMessage {
	msg.ExpiresAtUnixMs, msg.HardDeadlineUnixMs = 0, 0
	if !expiresAt.IsZero() {
		msg.ExpiresAtUnixMs = expiresAt.UnixMilli()
	}
	if !hardDeadline.IsZero() {
		msg.HardDeadlineUnixMs = hardDeadline.UnixMilli()
	}
	msg.ExpiresInMs, msg.HardDeadlineInMs = 0, 0
	return msg
}

// forwardRevocationLeaseToHelper relays a lease answer over IPC to the helper
// that owns the session, if any. Its deadlines must already be resolved to
// this device's clock (withResolvedLeaseDeadlines). A failure is logged, not
// escalated: the helper's own watchdog is authoritative and stops the session
// at expiresAt+grace once answers stop arriving.
func (h *Heartbeat) forwardRevocationLeaseToHelper(msg websocket.RevocationLeaseMessage) {
	defer func() {
		if r := recover(); r != nil {
			log.Error("panic forwarding revocation lease update", "error", fmt.Sprint(r))
		}
	}()
	owner := h.desktopOwnerSession(msg.SessionID)
	if owner == nil {
		return
	}
	update := ipc.DesktopLeaseUpdate{
		SessionID:          msg.SessionID,
		ExpiresAtUnixMs:    msg.ExpiresAtUnixMs,
		HardDeadlineUnixMs: msg.HardDeadlineUnixMs,
		Revoked:            msg.Revoked,
		Reason:             msg.Reason,
		Unavailable:        msg.Unavailable,
	}
	if err := owner.SendNotify("desk-lease-"+msg.SessionID, ipc.TypeDesktopLeaseUpdate, update); err != nil {
		log.Warn("failed to forward revocation lease update to the owning helper",
			"sessionId", msg.SessionID, "error", err.Error())
	}
}

// requestRevocationLeaseRenew is the desktop manager's outbound half: it asks
// the control plane to revalidate and extend a session's lease. Fire-and-forget
// — the answer lands asynchronously in applyRevocationLeaseAnswer, and a
// control plane that never answers is exactly what the grace window covers.
func (h *Heartbeat) requestRevocationLeaseRenew(sessionID string) {
	if h.wsClient == nil {
		return
	}
	if err := h.wsClient.SendRevocationLeaseRenew(sessionID); err != nil {
		log.Debug("revocation lease renew request not sent",
			"sessionId", sessionID, "error", err.Error())
	}
}

// preserveUndeliveredResult persists a command result whose WS write failed,
// for the replay on the next reconnect. Invoked by the websocket client, off its
// pumps (see Client.OnResultWriteFailed), for every failed result write. The
// result of a server-tracked command is normally stored already and stays as it
// is; this stores the rest, and one whose first write to disk failed.
//
// If the result cannot be persisted, its in-flight journal entry is pinned so
// the hand-off that follows does not clear it: the next start then reports
// the command failed instead of the result vanishing with no trace (#8296).
func (h *Heartbeat) preserveUndeliveredResult(result websocket.CommandResult) {
	if result.Interim {
		log.Info("not keeping an undelivered backup admission reply; the outcome follows under the same id",
			"commandId", result.CommandID)
		return
	}
	if h.resultOutbox != nil && h.resultOutbox.Enqueue(result) {
		if _, tracked := h.handled.get(result.CommandID); tracked {
			h.commandJournal.Stored(result.CommandID)
		}
		return
	}
	log.Error("command result could not be persisted to the outbox; if it was journaled it will be reported failed on the next start",
		"commandId", result.CommandID)
	h.commandJournal.Pin(result.CommandID)
}

// onWSResultHandedOff clears the in-flight journal entry for a command whose
// result the websocket client has queued or outboxed — but only for the
// delivery that ran the command (HandleCommand's ExpectHandOff). A second
// delivery of the same id (a "duplicate" marker, or a pre-dedupe rejection
// such as pool full) must not clear the entry of an execution still running.
func (h *Heartbeat) onWSResultHandedOff(result websocket.CommandResult) {
	if h.commandJournal.HandedOff(result.CommandID) {
		h.commandEnded(result.CommandID)
	}
}

// resultReceipt says how a result was stored before its hand-off, so the
// answer to that hand-off settles this content and no other.
type resultReceipt struct {
	// gen is the stored entry's generation, 0 when this hand-off stored none.
	gen uint64
	// failed: it should have been stored and could not be.
	failed bool
}

// refusalOrStored returns what to answer a delivery that did not run cmd. When
// an earlier delivery's result is stored, that is the answer: the server takes
// the first terminal result it gets, so a refusal must not overtake it.
// Otherwise it is the refusal, stored like any result, unless cmd is still
// running here: then its journal entry is the better record for a restart
// (it can hold a vendor tool's outcome), and a stored refusal would hide it.
// earlier reports which of the two it is.
func (h *Heartbeat) refusalOrStored(cmd Command, refusal websocket.CommandResult) (answer websocket.CommandResult, receipt resultReceipt, earlier bool) {
	if h.resultOutbox == nil || !journalable(cmd) {
		return refusal, resultReceipt{}, false
	}
	if stored, ok := h.resultOutbox.Get(cmd.ID); ok {
		return stored, resultReceipt{}, true
	}
	if h.commandJournal.Running(cmd.ID) {
		return refusal, resultReceipt{}, false
	}
	receipt = h.storeResult(cmd, refusal, false)
	return refusal, receipt, false
}

// storeResult puts the result of a server-tracked command on disk before it is
// handed to the socket or to REST (#14621). executed is false for a refusal
// (worker pool full, shutting down) that did not run the command; it never
// replaces what the delivery that did run it stored.
//
// If the result cannot be stored it is still delivered directly, and the
// journal entry is pinned: unless the server acknowledges the result, the next
// start reports the command interrupted.
func (h *Heartbeat) storeResult(cmd Command, result websocket.CommandResult, executed bool) resultReceipt {
	if h.resultOutbox == nil || !journalable(cmd) || result.Interim {
		return resultReceipt{}
	}
	gen, err := h.resultOutbox.put(cmd.Type, result, executed)
	switch {
	case err == nil:
		// Also for a refusal the store does not list: with a result on its way,
		// the agent must not come to say that it never accepted the command.
		h.commandJournal.Stored(cmd.ID)
		return resultReceipt{gen: gen}
	case errors.Is(err, errOutboxNotDurable):
		return resultReceipt{}
	}
	log.Error("command result could not be stored before delivery; sending it directly",
		logging.KeyCommandID, cmd.ID, "error", err.Error())
	if executed {
		h.commandJournal.Pin(cmd.ID)
	} else {
		h.commandJournal.Unstored(cmd.ID)
	}
	return resultReceipt{failed: true}
}

// wsResultOf is toWSCommandResult for the result of cmd, marked as interim when
// it only says that a backup was queued or started.
func wsResultOf(cmd Command, result tools.CommandResult) websocket.CommandResult {
	r := toWSCommandResult(cmd.ID, result)
	r.Interim = isBackupAdmissionReply(cmd.Type, r)
	return r
}

// isBackupAdmissionReply reports whether result only says that a backup was
// queued or started ({"queued":true} / {"started":true}). The outcome arrives
// later under the same command id (backupipc.TypeBackupResult), so this reply
// is not stored: nothing about it may stand in for, or settle, the outcome. The
// command type decides, not the body alone: a script may print the same JSON.
func isBackupAdmissionReply(cmdType string, result websocket.CommandResult) bool {
	if !backupipc.IsQueuedWorkload(cmdType) || result.Status != "completed" {
		return false
	}
	body, ok := result.Result.(map[string]any)
	return ok && len(body) == 1 && (body["queued"] == true || body["started"] == true)
}

// onResultAcked drops the stored copy of a result the server has answered for,
// if the answered frames carried the content of generation gen. Runs on the
// websocket read pump, so nothing here waits for the disk.
func (h *Heartbeat) onResultAcked(commandID string, gen uint64) {
	if h.resultOutbox.Ack(commandID, gen) {
		h.commandJournal.Settled(commandID)
	}
	h.commandJournal.Acked(commandID)
}

// onResultRejected ends a stored result the server will not accept in any
// later attempt either.
func (h *Heartbeat) onResultRejected(commandID string, gen uint64) {
	h.resultOutbox.Reject(commandID, gen)
	h.commandJournal.Rejected(commandID)
}

// onResultAcceptedOverREST is onResultAcked for a 2xx answer to a REST submit.
func (h *Heartbeat) onResultAcceptedOverREST(commandID string, receipt resultReceipt) {
	if receipt.gen > 0 && h.resultOutbox.Ack(commandID, receipt.gen) {
		h.commandJournal.Settled(commandID)
	}
	if receipt.gen > 0 || receipt.failed {
		h.commandJournal.Acked(commandID)
	}
}

// keepBackupOutcome makes sure an unsent backup outcome is on disk.
func (h *Heartbeat) keepBackupOutcome(result websocket.CommandResult) {
	if !h.resultOutbox.Enqueue(result) {
		log.Error("backup outcome could be neither sent nor stored; it is lost and the server will time the job out",
			"commandId", result.CommandID, "status", result.Status)
	}
}

// replayUnacknowledgedResults sends every stored result again, paced, on its
// own goroutine: it is called from the read pump on every WS (re)connect
// (Client.OnConnected), which must not block. A replay still running for the
// previous connection is stopped first; one that waits for the disk ends when
// that answers. However often the socket comes back meanwhile, one replay waits
// behind it.
func (h *Heartbeat) replayUnacknowledgedResults() {
	ws := h.wsClient
	if h.resultOutbox == nil || ws == nil {
		return
	}
	h.replayMu.Lock()
	defer h.replayMu.Unlock()
	if h.replayCancel != nil {
		h.replayCancel()
	}
	h.replayCtx, h.replayCancel = context.WithCancel(context.Background())
	// With two in the queue the second has not begun: it takes the context just
	// made when it does (replayMu).
	if h.replays.Len() < 2 {
		h.replays.Add(func() { h.replayTo(ws) })
	}
}

func (h *Heartbeat) replayTo(ws *websocket.Client) {
	h.replayMu.Lock()
	ctx, cancel := h.replayCtx, h.replayCancel
	h.replayMu.Unlock()
	defer cancel()
	// What the previous connection failed to write may still be on its way to
	// the disk, and would otherwise wait for the next reconnect.
	select {
	case <-ws.UndeliveredStored():
	case <-ctx.Done():
		return
	case <-h.stopChan:
		return
	}
	h.resultOutbox.Replay(func(r websocket.CommandResult) error {
		if !ws.IsConnected() {
			return errReplayStopped
		}
		return ws.ReplayResult(r)
	}, newReplayPacer(ctx.Done(), h.stopChan))
}

// flushOutboxIfConnected sends pending results over a live socket instead of
// waiting for the next reconnect, which can be days away (#14818). Without one
// they stay on disk for that reconnect: the client would only hold them in
// memory.
func (h *Heartbeat) flushOutboxIfConnected() {
	h.mu.Lock()
	ws := h.wsClient
	h.mu.Unlock()
	if ws != nil && ws.IsConnected() {
		h.replayUnacknowledgedResults()
	}
}

// SetAuthMonitor sets the shared auth-failure monitor.
func (h *Heartbeat) SetAuthMonitor(m *authstate.Monitor) {
	h.authMon = m
}

// SetRecoveryMarker sets (or, passed nil, clears) the bare-metal recovery
// marker sent on every heartbeat until the server acks it. See
// recovery_marker.go for LoadRecoveryMarker/AcknowledgeRecoveryMarker.
func (h *Heartbeat) SetRecoveryMarker(m *RecoveryMarker) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.recoveryMarkerVal = m
}

// recoveryMarker returns the currently-set recovery marker, or nil.
func (h *Heartbeat) recoveryMarker() *RecoveryMarker {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.recoveryMarkerVal
}

// SetStatePath sets the path to the agent state file for heartbeat updates.
func (h *Heartbeat) SetStatePath(path string) {
	h.statePath = path
	h.pamReconciled.Store(false)
	h.pamReceivedObservationReady.Store(false)
	h.pamVerificationAvailable.Store(false)
	if path != "" && h.pamLifetimeManager == nil {
		h.pamLifetimeManager = pamlifetime.NewManager(pamlifetime.NewStore(filepath.Join(filepath.Dir(path), "pam-lifetime-ledger.json")))
	}
	if path != "" {
		h.loadPamDeclineStore(filepath.Join(filepath.Dir(path), pamDeclineFileName))
		h.installPamDeclineChecker()
	}
	h.loadPamSupportName()
}

func (h *Heartbeat) ReconcilePAMLifetime(ctx context.Context) []pamlifetime.Result {
	h.pamPolicyMu.Lock()
	defer h.finishPAMPolicyOperation()
	results := h.reconcilePAMLifetimeLocked(ctx)
	h.pamPolicyDesiredMu.Lock()
	hasPolicy := h.pamPolicyRevision != 0
	h.pamPolicyDesiredMu.Unlock()
	if hasPolicy {
		h.applyLatestPAMPolicyLocked()
	}
	return results
}

// Startup reconciliation and recovery share the policy lock. In particular,
// no policy update may provision or enable the account during either scan.
func (h *Heartbeat) reconcilePAMLifetimeLocked(ctx context.Context) []pamlifetime.Result {
	h.pamReconciled.Store(false)
	h.pamReceivedObservationReady.Store(false)
	h.pamVerificationAvailable.Store(false)
	h.pamLocalReconcileRunning.Store(true)
	defer h.pamLocalReconcileRunning.Store(false)
	if h.pamLifetimeManager == nil {
		h.setPamReconciliationManagerAvailable(false)
		return nil
	}
	results := h.pamLifetimeManager.Reconcile(ctx)
	retainedActive := false
	for _, result := range results {
		if result.State == pamlifetime.ResultVerifiedActive {
			// Reconciliation adopted a live elevation, proving the account
			// already exists. EnsureProvisioned would reset its credentials and
			// demote it, so policy enable must preserve this account.
			h.pamAccountProvisioned.Store(true)
			retainedActive = true
			break
		}
	}
	if proof, ok := h.pamLifetimeManager.(interface{ AccountProvisioningRequired() bool }); ok && !retainedActive && proof.AccountProvisioningRequired() {
		// A previously provisioned account can be deleted while the agent
		// keeps running. Clear the latch only after independent reconciliation
		// proves that absence and verifies cleanup, so policy admission creates
		// it again without rotating any retained active account.
		h.pamAccountProvisioned.Store(false)
	}
	h.setPamReconciliationManagerAvailable(h.refreshPamLifetimeAvailability())
	results = h.stagePamReconciliationResults(results)
	h.pamLocalReconcileRunning.Store(false)
	h.reconcilePamEvidence(ctx)
	h.signalPamReconciliationWork()
	return results
}

func (h *Heartbeat) refreshPamLifetimeAvailability() bool {
	available := false
	if h != nil && h.pamLifetimeManager != nil {
		if state, ok := h.pamLifetimeManager.(interface{ Available() bool }); ok {
			available = state.Available()
		}
	}
	if h != nil {
		h.pamVerificationAvailable.Store(available)
	}
	return available
}

func (h *Heartbeat) pamLifetimeProtocolVersion() int {
	if !h.pamReconciled.Load() || !h.pamReceivedObservationReady.Load() || !h.pamVerificationAvailable.Load() {
		return 0
	}
	if capability, ok := h.pamLifetimeManager.(interface{ ProtocolVersion() int }); ok {
		return capability.ProtocolVersion()
	}
	return 0
}

func (h *Heartbeat) httpClient() *http.Client {
	h.clientMu.RLock()
	defer h.clientMu.RUnlock()
	return h.client
}

func (h *Heartbeat) setHTTPClient(client *http.Client) {
	h.clientMu.Lock()
	h.client = client
	h.clientMu.Unlock()
}

// clientCertSource returns the mTLS client certificate holder. A Heartbeat
// built as a struct literal (tests) gets a private, empty one on first use.
func (h *Heartbeat) clientCertSource() *mtls.ClientCertSource {
	h.certSourceInit.Do(func() {
		if h.certSource == nil {
			h.certSource = mtls.NewClientCertSource(nil)
		}
	})
	return h.certSource
}

// adoptActiveClientCert makes cert, a certificate the server has made this
// device's active one, the certificate every agent client presents (#14579):
// it goes into the shared holder, which the heartbeat client, the WebSocket
// and the auxiliary API clients (UniFi collector, workspace index) all read
// at handshake time. Connections opened with the previous certificate are not
// reused: the heartbeat client is replaced and its idle connections closed,
// the WebSocket reconnects, and the auxiliary clients swap their transports
// on their next request (mtls.RotatingTransport).
//
// Never call it with a pending certificate: those are presented only by the
// one-off confirmation client.
func (h *Heartbeat) adoptActiveClientCert(cert *tls.Certificate) {
	src := h.clientCertSource()
	src.Store(cert)

	old := h.httpClient()
	h.setHTTPClient(newHeartbeatHTTPClient(src.TLSConfig()))
	if old != nil {
		old.CloseIdleConnections()
	}
	if h.wsClient != nil {
		h.wsClient.UpdateTLSConfig(src.TLSConfig())
		h.wsClient.ForceReconnect()
	}
}

// AuditLog returns the audit logger for use by other components.
func (h *Heartbeat) AuditLog() *audit.Logger {
	return h.auditLog
}

// HealthMonitor returns the health monitor for use by other components.
func (h *Heartbeat) HealthMonitor() *health.Monitor {
	return h.healthMon
}

// SessionBroker returns the session broker for user helper connections.
func (h *Heartbeat) SessionBroker() *sessionbroker.Broker {
	return h.sessionBroker
}

// handleUserHelperMessage processes messages from user helpers that aren't
// responses to pending commands (e.g., tray actions).
func (h *Heartbeat) handleUserHelperMessage(session *sessionbroker.Session, env *ipc.Envelope) {
	switch env.Type {
	case ipc.TypeTrayAction:
		log.Info("tray action from user helper", "uid", session.UID, "sessionId", session.SessionID)
	case ipc.TypeNotifyResult:
		log.Debug("notify result from user helper", "uid", session.UID)
	case ipc.TypeMessagePresented, ipc.TypeMessageAck, ipc.TypeMessageDismissed:
		h.handleMessageEventFromHelper(session, env)
	case ipc.TypeSASRequest:
		go func() {
			defer func() {
				if r := recover(); r != nil {
					log.Error("panic in handleSASFromHelper", "error", fmt.Sprint(r))
				}
			}()
			h.handleSASFromHelper(session, env)
		}()
	case ipc.TypeDesktopClipboardRead:
		// Waits on the user helper for up to the clipboard proxy's timeout,
		// so it runs off the dispatch goroutine, like SAS.
		go func() {
			defer func() {
				if r := recover(); r != nil {
					log.Error("panic in handleDesktopClipboardRead", "error", fmt.Sprint(r))
					// Answer anyway, so the helper reports the failure now
					// instead of waiting out its timeout.
					sendDesktopClipboardReadResult(session, env, ipc.DesktopClipboardReadResult{Error: "internal error"})
				}
			}()
			h.handleDesktopClipboardRead(session, env)
		}()
	case ipc.TypeDesktopLeaseRenew:
		// A helper-hosted session's lease watchdog lives in the helper, which
		// holds no command socket. This is the inbound half of the IPC lease
		// bridge: turn the helper's ask into a renew on the agent's command
		// WebSocket. The answer comes back asynchronously and is forwarded in
		// applyRevocationLeaseAnswer.
		var renew ipc.DesktopLeaseRenewRequest
		if err := json.Unmarshal(env.Payload, &renew); err != nil {
			log.Warn("invalid desktop lease renew payload", "error", err.Error())
			return
		}
		if !desktopSessionIDPattern().MatchString(renew.SessionID) {
			log.Warn("dropping desktop lease renew with invalid session ID",
				"sessionId", renew.SessionID, "helperSession", session.SessionID)
			return
		}
		// A helper may only renew the sessions it actually owns — otherwise one
		// helper could keep another's session alive.
		if owner := h.desktopOwnerSession(renew.SessionID); owner == nil || owner.SessionID != session.SessionID {
			log.Warn("dropping desktop lease renew for non-owned session",
				"sessionId", renew.SessionID, "helperSession", session.SessionID)
			return
		}
		if h.leaseRenewRequester != nil {
			h.leaseRenewRequester(renew.SessionID)
		}
	case ipc.TypeDesktopLocalICECandidate:
		h.handleHelperLocalICECandidate(session, env)
	case ipc.TypeDesktopPeerDisconnected:
		var notice ipc.DesktopPeerDisconnectedNotice
		if err := json.Unmarshal(env.Payload, &notice); err != nil {
			log.Warn("invalid desktop peer disconnect payload", "error", err.Error())
			return
		}
		if !desktopSessionIDPattern().MatchString(notice.SessionID) {
			log.Warn("dropping desktop peer disconnect with invalid session ID",
				"sessionId", notice.SessionID, "helperSession", session.SessionID)
			return
		}
		if owner := h.desktopOwnerSession(notice.SessionID); owner == nil || owner.SessionID != session.SessionID {
			log.Warn("dropping desktop peer disconnect for non-owned session",
				"sessionId", notice.SessionID, "helperSession", session.SessionID)
			return
		}
		h.forgetDesktopOwner(notice.SessionID)
		// Only what this helper held is released; a newer start for the same
		// remote session keeps its own. Done here and not in the goroutine, so
		// that a start which begins after the report cannot lose anything.
		target := h.endDesktopLeasesOf(notice.SessionID, session)
		go func() {
			h.endConsentSession(notice.SessionID, target)
			h.reportDesktopDisconnect(notice.SessionID, notice.Reason)
		}()
	case ipc.TypeDesktopClipboardSummary:
		var notice ipc.DesktopClipboardSummaryNotice
		if err := json.Unmarshal(env.Payload, &notice); err != nil {
			log.Warn("invalid desktop clipboard summary payload", "error", err.Error())
			return
		}
		if !desktopSessionIDPattern().MatchString(notice.SessionID) {
			log.Warn("dropping desktop clipboard summary with invalid session ID",
				"sessionId", notice.SessionID, "helperSession", session.SessionID)
			return
		}
		// Owner or very recent owner: the session has usually just stopped,
		// and its stop forgets the owner before this report arrives.
		if !h.desktopOwnerMatches(notice.SessionID, session.SessionID) {
			log.Warn("dropping desktop clipboard summary for non-owned session",
				"sessionId", notice.SessionID, "helperSession", session.SessionID)
			return
		}
		h.consumeEndedDesktopOwner(notice.SessionID, session.SessionID)
		go forwardDesktopClipboardSummary(h, notice.SessionID, notice.Clipboard)
	case backupipc.TypeBackupResult:
		// NOTE: do NOT early-return when wsClient is nil. The outbox needs no
		// live WS client, and a terminal backup result that arrives during
		// startup or a WS teardown gap must still be persisted so the next
		// reconnect flushes it — otherwise the server-side job is stuck
		// "running" until a reaper falsely fails it. (FIX 2)
		var backupResult backupipc.BackupCommandResult
		if err := json.Unmarshal(env.Payload, &backupResult); err != nil {
			log.Warn("invalid backup result payload", "error", err.Error())
			return
		}

		result := websocket.CommandResult{
			Type:      "command_result",
			CommandID: backupResult.CommandID,
			Status:    "failed",
		}
		if backupResult.Success {
			result.Status = "completed"
		}
		// Error and body are set INDEPENDENTLY, not as an either/or (#3027).
		// This is the async path every modern backup_run takes, and the old
		// `else if` meant a failed run delivered its stderr and nothing else —
		// discarding the job body that marshalBackupRunResult populates
		// precisely so a failure keeps its VSS diagnostics, warning text and
		// partial counters. Status is already decided above from
		// backupResult.Success, and the server reads the job's terminal status
		// from that field alone, so attaching a body cannot green a failed run.
		if backupResult.Stderr != "" {
			result.Error = backupResult.Stderr
		}
		if backupResult.Stdout != "" {
			var parsed any
			if err := json.Unmarshal([]byte(backupResult.Stdout), &parsed); err == nil {
				result.Result = parsed
			} else {
				result.Result = backupResult.Stdout
			}
		}

		// This is the outcome of a run whose command was answered long ago, so
		// no other record of it exists: store it before it is sent (#14621).
		// A blip between here and the server's acknowledgement would otherwise
		// leave the job "running" forever.
		if h.resultOutbox != nil {
			if err := h.resultOutbox.Put("", result); err != nil && !errors.Is(err, errOutboxNotDurable) {
				log.Error("backup result could not be stored before delivery; sending it directly",
					"commandId", backupResult.CommandID, "error", err.Error())
			}
		}

		// No live WS client yet (startup) or the connection is torn down: skip
		// the send entirely and leave redelivery to the next reconnect. (FIX 2)
		if h.wsClient == nil {
			if h.resultOutbox != nil {
				log.Info("no WS client for terminal backup result; it waits for the next connect",
					"commandId", backupResult.CommandID)
				h.keepBackupOutcome(result)
			} else {
				log.Warn("dropping terminal backup result: no WS client and no outbox configured",
					"commandId", backupResult.CommandID)
			}
			return
		}

		if err := h.wsClient.SendResult(result); err != nil {
			log.Warn("failed to send backup result; it waits for the next connect",
				"commandId", backupResult.CommandID, "error", err.Error())
			if h.resultOutbox != nil {
				h.keepBackupOutcome(result)
			}
		}
	case backupipc.TypeBackupProgress:
		if h.wsClient == nil {
			// The only progress-drop path that produced no record at all: a
			// backup still running while the WS is down loses every keepalive,
			// and server-side that is indistinguishable from an agent that
			// stopped reporting. The send failure below is already logged.
			log.Warn("dropping backup progress, no websocket client")
			return
		}
		var progress backupipc.BackupProgress
		if err := json.Unmarshal(env.Payload, &progress); err != nil {
			log.Warn("invalid backup progress payload", "error", err.Error())
			return
		}
		if err := h.wsClient.SendBackupProgress(progress.CommandID, progress); err != nil {
			log.Warn("failed to send backup progress", "commandId", progress.CommandID, "error", err.Error())
		}
	default:
		log.Debug("unhandled user helper message", "type", env.Type, "uid", session.UID)
	}
}

// sendTerminalOutput streams terminal output via WebSocket
func (h *Heartbeat) sendTerminalOutput(sessionId string, data []byte) {
	if h.wsClient != nil {
		if err := h.wsClient.SendTerminalOutput(sessionId, data); err != nil {
			log.Warn("terminal output streaming failed", "sessionId", sessionId, "error", err.Error())
		}
	}
}

// sendUpdateStatus notifies the server that an agent self-update is about
// to start, so the device transitions to "updating" status.
func (h *Heartbeat) sendUpdateStatus(targetVersion string) {
	if h.updateStatusSender != nil {
		h.updateStatusSender(targetVersion)
		return
	}
	if h.wsClient == nil {
		log.Error("cannot send update_status: no WS client", "targetVersion", targetVersion)
		return
	}
	if err := h.wsClient.SendUpdateStatus(targetVersion); err != nil {
		log.Error("failed to send update_status, device will not show 'updating' in dashboard",
			"targetVersion", targetVersion, "error", err.Error())
	}
}

// setDesktopTarget records the explicitly targeted Windows session ("" for
// untargeted/legacy connects) for a remote desktop session id, so the stop
// path can later route the banner-hide/end-of-session notify to the same
// user who saw the consent prompt (see takeDesktopTarget).
func (h *Heartbeat) setDesktopTarget(sessionID, targetWinSession string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.desktopTargets == nil {
		h.desktopTargets = make(map[string]string)
	}
	h.desktopTargets[sessionID] = targetWinSession
}

// takeDesktopTarget returns and clears the recorded target for a session.
func (h *Heartbeat) takeDesktopTarget(sessionID string) string {
	h.mu.Lock()
	defer h.mu.Unlock()
	t := h.desktopTargets[sessionID]
	delete(h.desktopTargets, sessionID)
	return t
}

// desktopStopReasonMaxBytes bounds the reason text sent to the API in the
// disconnect notification (#5300). Session.StopWithReason already caps at
// this same size, but the value crosses a process boundary here (helper ->
// service -> API over IPC/WS) — including a future notice.Reason from an
// older or third-party helper build — so it's capped again defensively
// rather than trusting the sender.
const desktopStopReasonMaxBytes = 300

// desktopDisconnectResultPayload builds the `result` object of the
// desk-disconnect command_result sent to the API. Split out from
// sendDesktopDisconnectNotification (which requires a live *websocket.Client)
// so the shape of the outbound message — in particular, that a non-empty
// reason lands in `stopReason` and is bounded — is unit-testable on its own.
func desktopDisconnectResultPayload(sessionID, reason string) map[string]any {
	if len(reason) > desktopStopReasonMaxBytes {
		reason = reason[:desktopStopReasonMaxBytes]
	}
	payload := map[string]any{
		"sessionId": sessionID,
		"event":     "peer_disconnected",
	}
	if reason != "" {
		payload["stopReason"] = reason
	}
	return payload
}

// sendDesktopDisconnectNotification tells the API that a WebRTC peer
// connection dropped so it can mark the session as disconnected and allow
// the viewer to reconnect.
//
// reason (#5300) is the session's LastStopReason() — e.g. the Win32 error
// the no-video watchdog's capturer swallowed — or "" for every other
// disconnect path (peer-connection grace timeout, lifetime policy, operator
// stop, darwin handoff). The API stores a non-empty reason in
// remote_sessions.errorMessage only when that column is still empty, so it
// never overwrites a startup-probe failure text (#5284/#5295) that got there
// first.
func (h *Heartbeat) sendDesktopDisconnectNotification(sessionID, reason string) {
	// Fire the end-of-session UX (banner hide + ended notice) for any session
	// that carried a consent/notify prompt. Runs on every disconnect path
	// (direct OnSessionStopped, IPC peer-disconnect, darwin handoff) and is a
	// no-op for un-prompted sessions. Done before the wsClient guard so the
	// local UX still tears down even if the WS link is gone.
	h.handleConsentSessionEnd(sessionID)

	// Symmetrical with the target release above: a peer disconnect ends the
	// session for good, so the on-demand helper leases must go too. Without
	// this the renewal goroutine would keep renewing a lease for a dead stream
	// whenever the helper process itself outlives the peer connection (its
	// broker session is still up, so the "helper vanished" self-stop never
	// fires) and the helper would be pinned forever. leaseLinger still keeps
	// the helper warm for a prompt viewer reconnect. No-op in always-on mode.
	h.releaseDesktopLeases(sessionID)
	h.reportDesktopDisconnect(sessionID, reason)
}

// reportDesktopDisconnect sends the notification itself.
func (h *Heartbeat) reportDesktopDisconnect(sessionID, reason string) {
	if h.wsClient == nil {
		return
	}
	if !desktopSessionIDPattern().MatchString(sessionID) {
		log.Warn("refusing to send desktop disconnect notification with invalid session ID", "sessionId", sessionID)
		return
	}
	result := websocket.CommandResult{
		Type:      "command_result",
		CommandID: "desk-disconnect-" + sessionID,
		Status:    "completed",
		Result:    desktopDisconnectResultPayload(sessionID, reason),
	}
	if err := h.wsClient.SendResult(result); err != nil {
		log.Warn("failed to send desktop disconnect notification", "session", sessionID, "error", err.Error())
	}
}

// SCMSessionCh returns the channel for forwarding SCM session-change events
// to the helper lifecycle manager. Returns nil if the lifecycle manager is not
// active (non-service mode or non-Windows). Safe to call before Start().
func (h *Heartbeat) SCMSessionCh() chan<- sessionbroker.SCMSessionEvent {
	if h.scmSessionCh == nil {
		return nil
	}
	return h.scmSessionCh
}

func bootstrapThenListen(bootstrap func() error, listen func()) error {
	if bootstrap != nil {
		if err := bootstrap(); err != nil {
			return err
		}
	}
	if listen != nil {
		listen()
	}
	return nil
}

// lifecycleBootstrapRetryInterval matches the lifecycle reconcile cadence: both
// recover from the same transient WTS enumeration failure.
const lifecycleBootstrapRetryInterval = 30 * time.Second

// bootstrapThenListenWithRetry keeps the fail-closed contract of
// bootstrapThenListen — never listen without desired state — while making the
// failure recoverable. Bootstrap reaches WTSEnumerateSessionsW, which fails
// transiently when the agent service starts before Remote Desktop Services' RPC
// endpoint is ready. Without a retry, one boot-order flake costs the agent its
// pipe listener for the entire process lifetime: no remote desktop, no PAM, no
// helper IPC, while the machine keeps heartbeating healthy. The reconcile loop
// already treats this same error as transient and retries it.
//
// Blocks until bootstrap succeeds (then listens exactly once) or ctx is done.
func bootstrapThenListenWithRetry(ctx context.Context, bootstrap func() error, listen func(), retry time.Duration) {
	for {
		err := bootstrapThenListen(bootstrap, listen)
		if err == nil {
			return
		}
		log.Warn("helper lifecycle bootstrap failed; retrying before starting broker listener",
			"retryIn", retry.String(), "error", err.Error())
		select {
		case <-ctx.Done():
			log.Error("helper lifecycle bootstrap never succeeded; broker listener not started",
				"error", ctx.Err().Error())
			return
		case <-time.After(retry):
		}
	}
}

// startSessionServices starts the services that sit beside the helper session
// broker. Called by Start before the session collector starts.
func (h *Heartbeat) startSessionServices() {
	if h.sessionBroker != nil {
		h.startDarwinDesktopWatcher()
		h.startSessionBannerSweep()
		// Linux + desktop_wayland_helper only; a no-op otherwise.
		h.startLinuxDesktopHelperManager()
	}
	// Linux only: breeze group membership from logind's graphical sessions.
	// It runs with or without a broker: a non-root or support-mode Linux
	// agent has none, and the group must still be right for the helpers of
	// later runs. Before sessionCol.Start,
	// which feeds it session events.
	h.startLinuxIPCGroupReconciler()
}

func (h *Heartbeat) Start() {
	h.startHardwareHealth()
	// #12321 — wired before anything can run a restart command.
	wireRestartSuspend()
	h.startContainment()
	h.startTimeSync()
	h.startWorkloads()
	h.startWake()
	// #12580: keep the Windows user-helper logon task registered.
	h.startUserHelperTaskRepair()
	h.startPamReconciliationRetryLoop()
	// #8971: deliver the user's PAM declines to the server (outbox drain).
	go h.runPamWithdrawDrain()

	// #8318 — know whether a staged reattach set is on disk before the
	// credential and certificate work below starts, so none of it runs on an
	// unprimed view of the reattach (a new token rotation waits on one).
	h.primeRebindState()

	// Issue #2621 — before the first heartbeat, finish any credential rotation
	// that was interrupted between the durable disk write and the server
	// confirmation. This runs first on purpose: if the agent was offline long
	// enough for its old credentials to fall out of the previous-token grace
	// window, the staged credentials are the ONLY ones the server still accepts,
	// and reconciling here is what gets the agent back on a current credential
	// instead of 401-looping.
	go h.reconcilePendingRotation()

	// Wave 5 Task 5 — same rationale as above, for a two-phase mTLS renewal
	// interrupted between staging the pending certificate and confirming it.
	// The old active certificate is unaffected either way, so this is always
	// safe to run: a no-op when nothing is pending.
	go h.reconcilePendingMTLSCert()

	// FINAL-REVIEW I2 — recover an expired (or nearly expired) certificate
	// without waiting for a server signal the agent may never be able to
	// receive. Runs after the reconcile above so staged material is finished
	// first. See maybeSelfInitiateCertRenewal.
	go h.maybeSelfInitiateCertRenewal()

	// #8318 — resume a reattach a previous process left mid-flight (§6.6);
	// its state was primed above.
	h.rebind.running.Go(h.resumeRebind)

	// #11065 — after a firmware update's reboot, report BitLocker and the BIOS
	// version once. A no-op when nothing is pending.
	go h.verifyOemUpdates()
	go h.watchOrphanedOemRuns()

	// #12321 — switch BitLocker back on after a restart this agent suspended
	// it for (the guard itself is wired at the top of Start).
	go h.watchRestartSuspend()

	// Proactively spawn helpers into user sessions so remote desktop works
	// instantly after reboot (Windows service only). The SCM session event
	// channel (created in constructor) is fed by the service handler
	// (service_windows.go) for instant notification; the lifecycle manager
	// also runs a slow reconcile tick as a safety net for helper crashes
	// and early-boot edge cases.
	// #13358 — Linux: record signed-in users' helpers still running the
	// binary a self-update replaced, before the broker listens (they would be
	// refused and exit), then move them onto the new one. A no-op elsewhere.
	if h.sessionBroker != nil {
		sessionbroker.StartStaleUserHelperRelaunch(h.stopChan)
	}
	var lifecycle *sessionbroker.HelperLifecycleManager
	if h.scmSessionCh != nil && h.sessionBroker != nil {
		ctx, cancel := context.WithCancel(context.Background())
		lifecycle = sessionbroker.NewHelperLifecycleManager(h.sessionBroker, h.scmSessionCh, h.config.HelperLifecycleMode)
		// Windows session lock / unlock reach the prompt host, which holds a
		// prompt for a locked session (list entry only) and draws it at
		// unlock with the time it has left (#10190 W05, spec §3.3).
		lifecycle.SetSessionLockObserver(h.promptSessionLockChanged)
		h.installHelperLifecycle(lifecycle, cancel)
		go bootstrapThenListenWithRetry(ctx, lifecycle.Bootstrap, func() {
			go h.sessionBroker.Listen(h.stopChan)
		}, lifecycleBootstrapRetryInterval)
		go lifecycle.Start(ctx)
	} else if h.sessionBroker != nil {
		go h.sessionBroker.Listen(h.stopChan)
	}
	h.startSessionServices()
	if h.promptHost != nil {
		promptCtx, promptCancel := context.WithCancel(context.Background())
		go func() { <-h.stopChan; promptCancel() }()
		go h.promptHost.Run(promptCtx)
	}
	if h.sessionCol != nil {
		h.sessionCol.Start(h.stopChan)
	}

	// Jitter: random delay before first heartbeat to avoid thundering herd
	// after mass restart of agents. Skip jitter if restarting after self-update
	// so the new version is reported immediately.
	interval := time.Duration(h.config.HeartbeatIntervalSeconds) * time.Second
	// Before the first heartbeat: that heartbeat re-offers the target, and a
	// version whose swap did not take must already be latched by then (#9751).
	marker, restartedForUpdate := h.startupUpdateReconcile(defaultUpdateMarkerPath())
	if restartedForUpdate {
		log.Info("post-update restart: sending immediate heartbeat (jitter skipped)",
			"markerVersion", marker.Version, "runningVersion", h.agentVersion)
		// On macOS, the agent self-update recreates the IPC socket. The
		// desktop helpers lose their connection and may be waiting on
		// backoff. Kickstart them so remote desktop recovers immediately.
		if runtime.GOOS == "darwin" {
			go func() {
				time.Sleep(500 * time.Millisecond) // let IPC socket bind before kickstarting
				kickstartDarwinDesktopHelpers()
			}()
		}
	} else {
		jitter := time.Duration(rand.Int64N(int64(interval)))
		log.Info("initial heartbeat jitter", "delay", jitter)
		select {
		case <-time.After(jitter):
		case <-h.stopChan:
			return
		}
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	const bootCheckInterval = 5 * time.Minute
	var lastBootCheck time.Time
	// Self-heal a missing breeze-user-helper.exe (Windows), decoupled from
	// upgrades. Zero-valued timer → fires on the first tick (≈startup), then
	// every interval after (issue #816 follow-up).
	const userHelperCheckInterval = 30 * time.Minute
	var lastUserHelperCheck time.Time
	// Self-heal a missing or version-mismatched breeze-backup binary, on ALL
	// platforms (unlike the Windows-only user-helper check above). Same
	// zero-valued-timer-fires-on-first-tick shape.
	const backupHelperCheckInterval = 30 * time.Minute
	var lastBackupHelperCheck time.Time

	// Send initial heartbeat after jitter
	h.sendHeartbeatWithWatchdog()

	// Send initial inventory in background. Hardware and patch inventory are not
	// part of the sendInventory fan-out (they run on a daily cadence), so kick
	// them off here too — a freshly started/enrolled agent should report hardware
	// and pending patches promptly rather than waiting for the first daily tick.
	// W09: each bulk task waits its own U(0, 120 s) (startup_stagger.go).
	h.staggerStartup([]startupTask{
		{name: "inventory", run: h.sendInventory},
		{name: "hardware inventory", run: h.sendHardwareInventory},
		{name: "patch inventory", run: h.sendPatchInventory},
		{name: "backup temporary files", run: h.clearBackupLeftovers},
	}, startupStaggerWindow, rand.Float64, time.After)
	go h.runProcessSampler() // already waits one interval before its first sample

	// Reliability cadence persists across restarts (#1906). Seed the in-memory
	// timer from the last persisted post instead of "now", and only post on
	// startup if at least 24h have actually elapsed since then. Without this, a
	// restart-prone device (POS/checkout box, crash, auto-update) re-posted an
	// overlapping event-log window on every boot → duplicate reliability rows.
	// A zero persisted time (first-ever run / unreadable state) is older than
	// any threshold, so the very first post still goes out. The persisted
	// timestamp is advanced only on a confirmed send (see sendReliabilityMetrics),
	// so a failed startup post still retries after the next restart.
	startupNow := time.Now()
	persistedReliability := h.loadLastReliabilityUpdate()
	postReliability := reliabilityPostDue(persistedReliability, startupNow)
	h.mu.Lock()
	h.lastPostureUpdate = startupNow
	if postReliability {
		h.lastReliabilityUpdate = startupNow
	} else {
		h.lastReliabilityUpdate = persistedReliability
	}
	h.lastHardwareUpdate = startupNow
	h.lastPatchUpdate = startupNow
	// The startup fan-out above already sent inventory; without stamping this
	// gate its zero value makes the very first tick fire a second, duplicate
	// full inventory ~30s later — which is also the guaranteed overlap window
	// for the change tracker's collect → send → commit cycle (#3529).
	h.lastInventoryUpdate = startupNow
	h.mu.Unlock()
	if postReliability {
		go h.sendReliabilityMetrics(startupNow)
	}

	for {
		select {
		case <-ticker.C:
			// #8318 — drive a staged reattach before the auth-dead skip: an
			// agent whose confirm committed with its answer lost is one whose
			// source credentials are now refused. Once the reattached identity
			// is on disk this process holds retired credentials; it only waits
			// for its restart.
			h.tickRebind()
			if h.rebindOwnsIdentity() {
				continue
			}
			// Issue #2621 — retry an unfinished credential rotation on every tick
			// while one is outstanding. This runs BEFORE the auth-dead skip on
			// purpose: if the server already promoted but the confirmation
			// response was lost, the agent is heartbeating with a credential that
			// is about to stop working, and the staged token on disk is the way
			// out. Waiting for a process restart to reconcile would leave the
			// device dark until someone restarted the service.
			if h.pendingRotationOnDisk.Load() {
				go h.reconcilePendingRotation()
			}
			// Wave 5 Task 5 — same per-tick retry pattern for an unconfirmed
			// pending mTLS certificate.
			if h.pendingMTLSCertOnDisk.Load() {
				go h.reconcilePendingMTLSCert()
			}
			// FINAL-REVIEW I2 — also BEFORE the auth-dead skip, and for the
			// same reason as the rotation reconcile above: an agent whose
			// heartbeats are being refused because its certificate expired is
			// exactly the agent that needs to renew, and the renewal endpoints
			// are reachable without a valid certificate by design. Waiting for
			// a `renewCert` signal that can only arrive in a heartbeat
			// response the server is refusing to send is a deadlock.
			go h.maybeSelfInitiateCertRenewal()
			if h.skipTickIfAuthDead() {
				// continue here re-arms the ticker without running
				// sendHeartbeatWithWatchdog or any inventory/posture/security
				// scheduling — all of that work requires a valid auth token.
				continue
			}
			h.sendHeartbeatWithWatchdog()
			// #8318 D-1a: while the device waits for assignment every route
			// below is refused; schedule nothing and stamp no cadence gate,
			// so all of them are due the moment it is assigned
			// (parked_mode.go).
			if h.isParked() {
				continue
			}
			now := time.Now()
			patchRouteReady := h.loopReady("PUT", h.agentRouteURL("patches/pending")) // W09: before the claim; outside h.mu
			// Send inventory every 15 minutes
			h.mu.Lock()
			shouldSendInventory := now.Sub(h.lastInventoryUpdate) > 15*time.Minute
			if shouldSendInventory {
				h.lastInventoryUpdate = now
			}
			shouldSendEventLogs := now.Sub(h.lastEventLogUpdate) > time.Duration(h.eventLogCol.IntervalMinutes())*time.Minute
			if shouldSendEventLogs {
				h.lastEventLogUpdate = now
			}
			shouldSendSecurity := now.Sub(h.lastSecurityUpdate) > 5*time.Minute
			if shouldSendSecurity {
				h.lastSecurityUpdate = now
			}
			shouldSendSessions := now.Sub(h.lastSessionUpdate) > 5*time.Minute
			if shouldSendSessions {
				h.lastSessionUpdate = now
			}
			shouldSendPosture := now.Sub(h.lastPostureUpdate) > 15*time.Minute
			if shouldSendPosture {
				h.lastPostureUpdate = now
			}
			shouldSendReliability := reliabilityPostDue(h.lastReliabilityUpdate, now)
			if shouldSendReliability {
				h.lastReliabilityUpdate = now
			}
			// Hardware identity rarely changes; collect once per day. The initial
			// send happens via the explicit startup dispatch (see Start), which
			// stamps lastHardwareUpdate; this gate handles every subsequent day.
			shouldSendHardware := dueForRun(now, h.lastHardwareUpdate, 24*time.Hour)
			if shouldSendHardware {
				h.lastHardwareUpdate = now
			}
			// Patch scan cadence is configurable (PatchScanIntervalHours, default 24 h).
			// Initial send is the explicit startup dispatch; this gate handles the rest.
			patchIntervalHours := clampPatchScanIntervalHours(h.config.PatchScanIntervalHours)
			patchInterval := time.Duration(patchIntervalHours) * time.Hour
			shouldSendPatch := patchRouteReady && h.claimPatchScanLocked(now, patchInterval)
			hwTiers := h.hardwareTiersLocked(now, false)
			h.timeSyncTickLocked(now)
			h.mu.Unlock()

			// Check for recent boot every few minutes (not every heartbeat tick).
			if now.Sub(lastBootCheck) >= bootCheckInterval {
				lastBootCheck = now
				if bootTime, err := host.BootTime(); err == nil && bootTime > 0 {
					uptimeSec := now.Unix() - int64(bootTime)
					bt := time.Unix(int64(bootTime), 0)
					// W09: check the route before MarkCollected, or a deferred
					// send would lose this boot's report for good.
					if h.bootCol.ShouldCollect(uptimeSec, bt) && h.loopReady("POST", h.agentRouteURL("boot-performance")) {
						h.bootCol.MarkCollected(bt)
						go func() {
							defer observability.Recoverer("heartbeat.bootPerformance")
							log.Info("detected recent boot, collecting boot performance")
							metrics, err := collectors.Guard("bootPerformance", h.bootCol.Collect)
							if err != nil {
								log.Error("failed to collect boot performance", "error", err.Error())
								return
							}
							// Check if agent is shutting down before sending
							select {
							case <-h.stopChan:
								return
							default:
							}
							h.sendBootPerformance(metrics)
						}()
					}
				}
			}

			// Reconcile a missing user-helper binary on Windows (issue #816
			// follow-up). Gated on an interval; the download only happens on the
			// genuine-absence path. Runs in a goroutine because it does network
			// I/O on the miss path. The auth-dead skip above already prevents
			// this block from running without a valid token.
			if now.Sub(lastUserHelperCheck) >= userHelperCheckInterval {
				lastUserHelperCheck = now
				go func() {
					defer observability.Recoverer("heartbeat.reconcileUserHelper")
					h.reconcileUserHelperFromExecutable()
				}()
			}

			// Reconcile a missing or stale breeze-backup binary, decoupled
			// from any in-progress agent upgrade. Runs on every platform —
			// breeze-backup ships everywhere, unlike the user-helper above.
			if now.Sub(lastBackupHelperCheck) >= backupHelperCheckInterval {
				lastBackupHelperCheck = now
				go func() {
					defer observability.Recoverer("heartbeat.reconcileBackupHelper")
					h.reconcileBackupHelperFromExecutable()
				}()
			}

			if shouldSendInventory {
				go h.sendInventory()
			}
			// Send event logs every 5 minutes
			if shouldSendEventLogs {
				go h.sendEventLogs()
			}
			// Send security status every 5 minutes
			if shouldSendSecurity {
				go h.sendSecurityStatus(false)
				go h.sendRecoveryKeys()
			}
			if shouldSendSessions {
				go h.sendSessionInventory()
			}
			if shouldSendPosture {
				go h.sendManagementPosture()
			}
			if shouldSendReliability {
				// `now` was captured under the lock above; the persisted gate is
				// advanced to it only on a confirmed send (#1906).
				go h.sendReliabilityMetrics(now)
			}
			if shouldSendHardware {
				go h.sendHardwareInventory()
			}
			if shouldSendPatch {
				go h.sendPatchInventory()
			}
			if hwTiers != nil {
				h.dispatchHardwareHealth(hwTiers)
			}
		case <-h.stopChan:
			return
		}
	}
}

// StopAcceptingCommands prevents new commands from being dispatched.
func (h *Heartbeat) StopAcceptingCommands() {
	h.accepting.Store(false)
	h.pool.StopAccepting()
	if h.verificationPool != nil {
		h.verificationPool.StopAccepting()
	}
}

// DrainAndWait waits for all in-flight commands and inventory goroutines to complete,
// respecting the context deadline.
func (h *Heartbeat) DrainAndWait(ctx context.Context) {
	h.stopHardwareHealth()
	h.stopTimeSync()
	h.stopWorkloads()
	h.stopWake()
	h.stopHpWarrantyObserve()
	log.Info("draining in-flight commands and inventory goroutines")
	// Both pools share ctx's deadline: their tasks run concurrently, so
	// draining them in turn still bounds the whole wait by that deadline.
	h.pool.Drain(ctx)
	if h.verificationPool != nil {
		h.verificationPool.Drain(ctx)
	}
	h.wg.Wait()

	// Wait for inventory goroutines with deadline
	done := make(chan struct{})
	go func() {
		h.inventoryWg.Wait()
		close(done)
	}()
	select {
	case <-done:
		log.Info("all commands and inventory goroutines drained")
	case <-ctx.Done():
		log.Warn("inventory goroutine drain timed out")
	}
}

func (h *Heartbeat) Stop() {
	h.stopOnce.Do(func() {
		if h.pamUnableStop != nil {
			close(h.pamUnableStop)
		}
		h.stopHardwareHealth()
		h.stopTimeSync()
		h.stopWorkloads()
		h.stopWake()
		h.stopHpWarrantyObserve()
		shutdownTimeout := h.shutdownTimeout
		if shutdownTimeout <= 0 {
			shutdownTimeout = 5 * time.Second
		}
		ctx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()

		if h.principalTokens != nil {
			h.principalTokens.shutdown(ctx)
		}

		// Linux desktop helpers (#12117) are stopped first and synchronously
		// (bounded to 5 s): every unit is collected and every hosted desktop
		// session reported ended while the broker and the API link are still
		// up, and nothing is respawned while the broker closes.
		if m := h.linuxDesktopHelpers.Load(); m != nil {
			m.Shutdown()
		}

		if h.stopBrokerAcceptingAndWait != nil {
			if err := h.stopBrokerAcceptingAndWait(ctx); err != nil {
				log.Warn("session broker pre-auth drain timed out", "error", err.Error())
			}
		} else if h.sessionBroker != nil {
			if err := h.sessionBroker.StopAcceptingAndWait(ctx); err != nil {
				log.Warn("session broker pre-auth drain timed out", "error", err.Error())
			}
		}

		if h.stopHelperLifecycleAndWait != nil {
			if err := h.stopHelperLifecycleAndWait(ctx); err != nil {
				log.Warn("helper lifecycle shutdown timed out", "error", err.Error())
			}
		} else {
			h.mu.Lock()
			lifecycle := h.helperLifecycle
			lifecycleCancel := h.lifecycleCancel
			h.mu.Unlock()
			if lifecycleCancel != nil {
				lifecycleCancel()
			}
			if lifecycle != nil {
				// Stop bounds its own cleanup work. Keep this synchronous so broker
				// close cannot overlap a still-running lifecycle cleanup goroutine.
				lifecycle.Stop()
				select {
				case <-lifecycle.Done():
				case <-ctx.Done():
					log.Warn("helper lifecycle reconcile loop did not stop before deadline")
				}
			}
		}

		if h.sessionBroker != nil {
			h.sessionBroker.StopBackupHelper()
		}
		if h.closeSessionBroker != nil {
			h.closeSessionBroker()
		} else if h.sessionBroker != nil {
			h.sessionBroker.Close()
		}

		if h.stopChan != nil {
			close(h.stopChan)
		}
		if h.rebootMgr != nil {
			h.rebootMgr.Stop()
		}
		if h.monitor != nil {
			h.monitor.Stop()
		}
		if h.auditLog != nil {
			h.auditLog.Log(audit.EventAgentStop, "", nil)
			h.auditLog.Close()
		}
		if h.helperMgr != nil {
			h.helperMgr.Shutdown()
		}
		if h.tunnelMgr != nil {
			h.tunnelMgr.Stop()
		}
		h.commandJournal.CloseStore()
	})
}

// sendMonitoringResults ships service/process check results to the API.
func (h *Heartbeat) sendMonitoringResults(results []monitoring.CheckResult) {
	if len(results) == 0 {
		return
	}

	payload := map[string]any{
		"results": results,
	}

	body, err := json.Marshal(payload)
	if err != nil {
		log.Error("failed to marshal monitoring results", "error", err.Error())
		return
	}

	url := h.monitoringResultsURL()
	if !h.loopReady("PUT", url) {
		// Point-in-time results: a deferred cycle drops them, as a shed would.
		// While parked every cycle is refused: Debug, so parking logs once.
		logAt := log.Info
		if h.isParked() {
			logAt = log.Debug
		}
		logAt("monitoring results dropped: "+h.loopRefusalReason(), "count", len(results))
		return
	}
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	resp, err := httputil.Do(ctx, h.httpClient(), "PUT", url, body, headers, h.retryCfg)
	if err != nil {
		h.noteLoopAnswer("PUT", url, err)
		log.Warn("failed to send monitoring results", "error", err.Error(), "count", len(results))
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		log.Warn("monitoring results returned non-OK status", "status", resp.StatusCode, "count", len(results))
	}
}

// sendInventory collects and sends the 15-minute inventory set: software, disk,
// network, configuration changes, connections, policy registry/config state, and
// Apple warranty info. All goroutines are tracked via inventoryWg for graceful shutdown.
//
// Note: hardware inventory, patch inventory, security status, and session inventory
// are intentionally absent here — each runs on its own independent cadence:
//   - hardware / patch:   daily (or configured), dispatched from the tick gate
//   - security / sessions: every 5 minutes, dispatched from their own tick gates
func (h *Heartbeat) sendInventory() {
	if h.isParked() {
		// Refused while parked; nothing is collected. Re-run on assignment.
		log.Debug("inventory skipped: device awaiting assignment")
		return
	}
	fns := []func(){
		h.sendSoftwareInventory,
		h.sendDiskInventory,
		h.sendNetworkInventory,
		h.sendConfigurationChanges,
		h.sendConnectionsInventory,
		h.sendPolicyRegistryState,
		h.sendPolicyConfigState,
		h.sendAppleWarrantyInfo,
	}
	for _, fn := range fns {
		h.inventoryWg.Add(1)
		go func(f func()) {
			defer h.inventoryWg.Done()
			defer observability.Recoverer("heartbeat.inventory")
			f()
		}(fn)
	}
}

// authHeader returns the Bearer token for HTTP Authorization headers.
// Prefers secureToken; falls back to config plaintext only if secureToken is nil.
func (h *Heartbeat) authHeader() string {
	if h.secureToken != nil && !h.secureToken.IsZeroed() {
		return "Bearer " + h.secureToken.Reveal()
	}
	if h.config.AuthToken != "" {
		return "Bearer " + h.config.AuthToken
	}
	log.Warn("authHeader called with no available token")
	return "Bearer "
}

// sendInventoryData marshals the payload and sends it to the given endpoint via PUT.
func (h *Heartbeat) sendInventoryData(endpoint string, payload any, label string) error {
	url := fmt.Sprintf("%s/api/v1/agents/%s/%s", h.serverURL(), h.config.AgentID, endpoint)
	if !h.loopReady("PUT", url) {
		return h.deferredErr()
	}
	body, err := json.Marshal(payload)
	if err != nil {
		log.Error("failed to marshal inventory", "label", label, "error", err.Error())
		return err
	}

	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}

	parent := context.Background()
	if endpoint == "hardware-health" && h.hwContext != nil {
		parent = h.hwContext
	}
	if endpoint == "time-status" {
		if upload, ok := payload.(timeSyncUpload); ok && upload.ctx != nil {
			parent = upload.ctx
		}
	}
	if endpoint == "workloads" {
		if upload, ok := payload.(workloadsUpload); ok && upload.ctx != nil {
			parent = upload.ctx
		}
	}
	if endpoint == "wake-status" {
		if upload, ok := payload.(wakeUpload); ok && upload.ctx != nil {
			parent = upload.ctx
		}
	}
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()

	resp, err := httputil.Do(ctx, h.httpClient(), "PUT", url, body, headers, h.retryCfg)
	if err != nil {
		h.noteLoopAnswer("PUT", url, err)
		log.Error("failed to send inventory", "label", label, "error", err.Error())
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode >= http.StatusOK && resp.StatusCode < http.StatusMultipleChoices {
		if endpoint == "time-status" {
			if err := validateTimeSyncResponse(resp.Body); err != nil {
				return err
			}
		}
		log.Debug("inventory sent", "label", label)
		return nil
	} else if h.noteParkedRefusal(resp) {
		log.Debug("inventory send refused: device awaiting assignment", "label", label)
	} else {
		log.Warn("inventory send failed", "label", label, "status", resp.StatusCode)
	}
	if endpoint == "eventlogs" {
		return &eventLogsSubmissionError{status: resp.StatusCode}
	}
	if endpoint == "hardware-health" {
		return &hardwareSubmissionError{status: resp.StatusCode}
	}
	if endpoint == "time-status" {
		return &timeSyncSubmissionError{status: resp.StatusCode}
	}
	if endpoint == "workloads" {
		return &workloadsSubmissionError{status: resp.StatusCode}
	}
	return fmt.Errorf("inventory send failed for %s: status %d", label, resp.StatusCode)
}

// processSampleTopN is the per-dimension top-N (CPU and RAM); the union is
// capped at 2×this and must stay ≤ the API ingest schema's processes.max(16).
const processSampleTopN = 8

// clampProcessSampleInterval bounds the configured sampler interval to a safe
// [60, 3600] second range. Pure (no side effects) so it can be unit-tested and
// so time.NewTicker never receives a non-positive duration.
func clampProcessSampleInterval(secs int) int {
	if secs < 60 {
		return 60
	}
	if secs > 3600 {
		return 3600
	}
	return secs
}

// clampPatchScanIntervalHours bounds the configured patch scan interval to
// [1, 168] hours (1 hour to 7 days). Pure (no side effects) so it can be
// unit-tested independently. A value ≤0 (unset/zero) returns the default.
func clampPatchScanIntervalHours(hours int) int {
	if hours <= 0 {
		return config.DefaultPatchScanIntervalHours
	}
	if hours > 168 {
		return 168
	}
	return hours
}

// dueForRun reports whether a periodic task is due — true once at least interval
// has elapsed since its last run. A zero-value last (never run) is always due.
// Pure, so the cadence math can be unit-tested independently of the tick loop.
func dueForRun(now, last time.Time, interval time.Duration) bool {
	return now.Sub(last) > interval
}

// Patch-submission retry schedule (#2728). A failed patch upload is usually a
// transient, fleet-wide condition — most often a 429 from the per-org agent
// rate limiter when many devices submit at once. Retrying on the normal scan
// cadence would leave the device's patch posture stale for a full interval
// (24 h by default), which is the "silently dropped" symptom in the issue.
//
// The schedule is deliberately slow and bounded rather than aggressive: the
// limiter's window is 60 s, but a saturated org bucket drains over minutes, and
// a whole fleet retrying hard would re-create the very burst that caused the
// rejection. Four attempts at 5/10/20/40 min (±jitter) recover from a transient
// squeeze within ~75 min while adding at most 8 extra requests per device per
// day.
const (
	maxPatchSendRetries  = 4
	patchRetryBaseDelay  = 5 * time.Minute
	patchRetryMaxDelay   = 2 * time.Hour
	patchRetryJitterFrac = 0.3
)

// patchRetryDelay returns the backoff before retry number `failures` (1-based).
// Returns 0 when the bounded attempt budget is exhausted, meaning the caller
// should fall back to the normal scan interval instead of retrying again.
// Jitter is additive-only and applied by the caller-supplied source so the
// function stays pure and table-testable.
func patchRetryDelay(failures int, jitterFrac, rnd float64) time.Duration {
	if failures < 1 || failures > maxPatchSendRetries {
		return 0
	}
	delay := patchRetryBaseDelay << (failures - 1) // 5m, 10m, 20m, 40m
	if delay > patchRetryMaxDelay {
		delay = patchRetryMaxDelay
	}
	if jitterFrac > 0 {
		// Additive-only: spreads a synchronized fleet forward in time without
		// any agent retrying sooner than the base delay.
		delay = time.Duration(float64(delay) * (1 + jitterFrac*rnd))
	}
	return delay
}

// patchScanDue reports whether a patch scan should run now — either because the
// normal interval elapsed, or because a bounded retry after a failed submission
// has come due (#2728).
func patchScanDue(now, lastUpdate, nextRetryAt time.Time, interval time.Duration) bool {
	if dueForRun(now, lastUpdate, interval) {
		return true
	}
	return !nextRetryAt.IsZero() && !now.Before(nextRetryAt)
}

// claimPatchScanLocked decides whether a patch scan is due and, if so, claims
// it by advancing the gate so the next tick can't dispatch a duplicate
// concurrent scan. Returns whether the caller should dispatch.
//
// The decision and the state transition live together here (rather than being
// open-coded in the tick loop) so the whole gate is exercised by one test
// instead of only its pure predicate. Caller must hold h.mu.
func (h *Heartbeat) claimPatchScanLocked(now time.Time, interval time.Duration) bool {
	if !patchScanDue(now, h.lastPatchUpdate, h.nextPatchRetryAt, interval) {
		return false
	}
	h.lastPatchUpdate = now
	// Clear the retry slot as we dispatch; sendPatchInventory re-arms it if
	// this attempt also fails.
	h.nextPatchRetryAt = time.Time{}
	return true
}

// runProcessSampler periodically captures a top-N process snapshot and POSTs it,
// on its own ticker decoupled from the heartbeat (spec: process-sample pipeline).
func (h *Heartbeat) runProcessSampler() {
	// Launched as a bare goroutine; without this a panic takes down the process.
	defer observability.Recoverer("heartbeat.processSampler")
	configured := h.config.ProcessSampleIntervalSeconds
	secs := clampProcessSampleInterval(configured)
	if secs != configured {
		log.Warn("clamped process_sample_interval_seconds", "configured", configured, "clamped", secs)
	}
	ticker := time.NewTicker(time.Duration(secs) * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			// Per-iteration recovery: a panic in a single sample must not kill the
			// long-lived sampler goroutine (a top-level defer Recoverer would).
			func() {
				defer observability.Recoverer("heartbeat.processSampler")
				if h.authMon != nil && h.authMon.ShouldSkip() {
					return
				}
				h.sendProcessSample()
			}()
		case <-h.stopChan:
			return
		}
	}
}

// sendProcessSample builds a top-N process snapshot and POSTs it to the ingest
// route, mirroring sendInventoryData's auth/retry/timeout handling.
func (h *Heartbeat) sendProcessSample() {
	if !h.loopReady("POST", h.agentRouteURL("process-sample")) {
		return
	}
	entries, err := tools.TopProcessSample(processSampleTopN)
	if err != nil {
		log.Error("failed to collect process sample", "error", err.Error())
		return
	}

	payload := map[string]any{
		"timestamp": time.Now().UTC().Format(time.RFC3339),
		"processes": entries,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		log.Error("failed to marshal process sample", "error", err.Error())
		return
	}

	url := fmt.Sprintf("%s/api/v1/agents/%s/process-sample", h.serverURL(), h.config.AgentID)
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	resp, err := httputil.Do(ctx, h.httpClient(), "POST", url, body, headers, h.retryCfg)
	if err != nil {
		h.noteLoopAnswer("POST", url, err)
		log.Error("failed to send process sample", "error", err.Error())
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= http.StatusOK && resp.StatusCode < http.StatusMultipleChoices {
		log.Debug("process sample sent", "count", len(entries))
	} else if h.noteParkedRefusal(resp) {
		log.Debug("process sample refused: device awaiting assignment")
	} else {
		log.Warn("process sample send failed", "status", resp.StatusCode)
	}
}

// submitPeripheralEvents sends detected peripheral events to the server.
func (h *Heartbeat) submitPeripheralEvents(events []peripheral.PeripheralEvent) error {
	body, err := json.Marshal(peripheral.EventSubmission{Events: events})
	if err != nil {
		return fmt.Errorf("marshal peripheral events: %w", err)
	}

	url := fmt.Sprintf("%s/api/v1/agents/%s/peripherals/events", h.serverURL(), h.config.AgentID)
	if !h.loopReady("PUT", url) {
		return h.deferredErr()
	}
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	resp, err := httputil.Do(ctx, h.httpClient(), "PUT", url, body, headers, h.retryCfg)
	if err != nil {
		h.noteLoopAnswer("PUT", url, err)
		return fmt.Errorf("PUT peripheral events: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return fmt.Errorf("peripheral events submission failed: HTTP %d", resp.StatusCode)
	}
	return nil
}

func (h *Heartbeat) sendHardwareInventory() {
	// Launched as a bare goroutine; without this a panic takes down the process.
	defer observability.Recoverer("heartbeat.hardwareInventory")

	if h.isParked() {
		// The hardware route is refused while parked and re-run on
		// assignment, but TPM attestation is on the parked allow-list: a
		// parked reattach source must still be able to prove its key.
		log.Debug("hardware inventory skipped: device awaiting assignment")
		h.maybeAttestTPM(h.tpmAvailability())
		return
	}
	collectHW := h.hardwareCollectFn
	if collectHW == nil {
		collectHW = h.hardwareCol.CollectHardware
	}
	hw, err := collectors.Guard("hardware", collectHW)
	if err != nil {
		log.Error("failed to collect hardware info", "error", err.Error())
		return
	}

	// Per-slot memory rides on this send only (startup, 24 h, manual
	// refresh) — deliberately not inside CollectHardware(), which also runs
	// on the 15-minute change-tracker tick and at enrollment. It is collected
	// independently: on any failure the `memory` key is omitted (the API then
	// keeps what it stored) and base hardware still goes out.
	tpmAvailable := h.tpmAvailability()
	payload := hardwareInventoryPayload{HardwareInfo: hw, Memory: h.collectMemoryModules(), TPMAvailable: tpmAvailable}
	label := "hardware"
	if payload.Memory != nil {
		label = fmt.Sprintf("hardware (%d memory slots)", len(payload.Memory.Modules))
	}
	_ = h.sendInventoryData("hardware", payload, label)
	h.maybeAttestTPM(tpmAvailable)
}

// hardwareInventoryPayload is the PUT /agents/:id/hardware body: the base
// hardware fields flattened at the top level plus the optional `memory`
// block. Older APIs strip the unknown key.
type hardwareInventoryPayload struct {
	*collectors.HardwareInfo
	Memory *collectors.MemoryInfo `json:"memory,omitempty"`
	// TPMAvailable: whether a TPM 2.0 answers here (#8318 T1); omitted when
	// the probe could not tell.
	TPMAvailable *bool `json:"tpmAvailable,omitempty"`
}

const defaultMemoryCollectTimeout = 45 * time.Second

// collectMemoryModules runs the memory collector with panic recovery and a
// hard deadline, returning nil (omit the key) on any failure.
func (h *Heartbeat) collectMemoryModules() *collectors.MemoryInfo {
	collect := h.memoryCollectFn
	if collect == nil {
		collect = collectors.CollectMemoryModules
	}
	timeout := h.memoryCollectTimeout
	if timeout <= 0 {
		timeout = defaultMemoryCollectTimeout
	}

	type result struct {
		info *collectors.MemoryInfo
		err  error
	}
	done := make(chan result, 1)
	go func() {
		defer observability.Recoverer("heartbeat.memoryModules")
		info, err := collectors.Guard("memory-modules", collect)
		done <- result{info, err}
	}()

	select {
	case r := <-done:
		switch {
		case errors.Is(r.err, collectors.ErrMemoryUnsupported):
			log.Debug("memory module inventory unsupported on this platform")
			return nil
		case r.err != nil:
			log.Warn("failed to collect memory modules; sending hardware without them", "error", r.err.Error())
			return nil
		case r.info == nil || len(r.info.Modules) == 0:
			log.Warn("memory module collector returned no modules; sending hardware without them")
			return nil
		}
		return r.info
	case <-time.After(timeout):
		log.Warn("memory module collection timed out; sending hardware without them", "timeout", timeout.String())
		return nil
	}
}

func (h *Heartbeat) sendAppleWarrantyInfo() {
	if runtime.GOOS != "darwin" {
		return
	}
	info, err := collectors.CollectAppleWarranty()
	if err != nil {
		log.Warn("failed to collect Apple warranty info", "error", err.Error())
		return
	}
	if info == nil {
		log.Debug("no Apple warranty plist data found")
		return
	}

	payload := map[string]any{
		"source":            "agent_plist",
		"manufacturer":      "Apple",
		"coverageEndDate":   info.CoverageEndDate,
		"coverageStartDate": info.CoverageStartDate,
		"coverageType":      info.CoverageType,
		"deviceName":        info.DeviceName,
	}
	// Only include coverageKind when the NDO verb is recognized; omit the key for
	// timestamp-only/labelless/localized/plist-fallback coverage where it can't be
	// classified (#1320). The API schema tolerates an empty/absent value and treats
	// it as fixed for back-compat (#1344), so omitting it here is safe — no 400.
	if info.CoverageKind != "" {
		payload["coverageKind"] = info.CoverageKind
	}
	h.sendInventoryData("warranty-info", payload, "apple warranty")
}

// softwareItemKindCapability is advertised by an API whose software report has the
// `kind` field. That report is strict: an API without the field refuses all of it.
// Pinned to AGENT_WS_CAPABILITIES in apps/api/src/routes/agentWs.ts.
const softwareItemKindCapability = "software_item_kind"

func (h *Heartbeat) serverAcceptsSoftwareItemKind() bool {
	if h.softwareItemKindFn != nil {
		return h.softwareItemKindFn()
	}
	return h.wsClient != nil && h.wsClient.HasServerCapability(softwareItemKindCapability)
}

func (h *Heartbeat) sendSoftwareInventory() {
	collect := h.softwareObservationFn
	if collect == nil {
		collect = h.softwareCol.CollectObservation
	}
	observation, err := collectors.Guard("software", collect)
	if err != nil {
		log.Error("failed to collect software inventory", "error", err.Error())
		return
	}
	if !h.serverAcceptsSoftwareItemKind() {
		observation = observation.WithoutAgentRows()
	}
	_ = h.sendInventoryData("software", observation, fmt.Sprintf("software observation (%s, %d items)", observation.Completeness, observation.ItemCount))
}

func (h *Heartbeat) sendDiskInventory() {
	disks, err := h.inventoryCol.CollectDisks()
	if err != nil {
		log.Error("failed to collect disk inventory", "error", err.Error())
		return
	}

	h.sendInventoryData("disks", map[string]any{"disks": disks}, fmt.Sprintf("disks (%d)", len(disks)))
}

func (h *Heartbeat) sendNetworkInventory() {
	adapters, err := h.inventoryCol.CollectNetworkAdapters()
	if err != nil {
		log.Error("failed to collect network inventory", "error", err.Error())
		return
	}

	// Active-VPN-client presence (#2139) rides along with the network payload
	// on the same cached-inventory cadence. Non-fatal: if VPN detection fails
	// we still ship the adapter list. Crucially we OMIT the `vpns` key on
	// failure rather than sending `[]` — an empty array means "collected, no
	// active VPN", and the API only overwrites the stored snapshot when the key
	// is present, so a transient failure preserves last-known state instead of
	// clobbering a live tunnel to "no VPN".
	payload := map[string]any{"adapters": adapters}
	vpnLabel := "vpns skipped"
	if h.vpnCol != nil {
		if detected, vErr := collectors.Guard("vpn", h.vpnCol.Collect); vErr != nil {
			log.Warn("failed to collect VPN presence", "error", vErr.Error())
		} else {
			if detected == nil {
				detected = []collectors.VpnPresence{}
			}
			payload["vpns"] = detected
			vpnLabel = fmt.Sprintf("%d vpns", len(detected))
		}
	}

	h.sendInventoryData(
		"network",
		payload,
		fmt.Sprintf("network (%d adapters, %s)", len(adapters), vpnLabel),
	)
}

// sendConfigurationChanges uploads the config-change delta on the collect →
// send → commit ordering: the tracker's diff baseline advances only once the
// API has accepted the records.
//
// Committing first (the old order) rebased the diff on a world where the change
// had already happened, so anything the server rejected could never be
// re-derived — the delta was gone for good (#3529). Leaving the baseline in
// place instead means the next cycle simply re-reports the same changes, at the
// cost of a possible duplicate if a response was lost after the server had
// already stored them. At-least-once is the correct trade for an audit trail.
func (h *Heartbeat) sendConfigurationChanges() {
	if h.changeTrackerCol == nil {
		return
	}

	h.changeTrackerMu.Lock()
	defer h.changeTrackerMu.Unlock()

	pending, err := h.changeTrackerCol.CollectPendingChanges()
	if err != nil {
		log.Error("failed to collect configuration changes", "error", err.Error())
		return
	}
	if pending == nil {
		return
	}

	if len(pending.Records) > 0 {
		if err := h.sendInventoryData(
			"changes",
			map[string]any{"changes": pending.Records},
			fmt.Sprintf("changes (%d)", len(pending.Records)),
		); err != nil {
			log.Warn("configuration changes upload failed, baseline retained for retry",
				"changes", len(pending.Records),
				"error", err.Error())
			return
		}
	}

	// Committing with zero records is deliberate: the snapshot may have moved
	// in ways the diff filtered as noise, and holding the old baseline would
	// re-run that same filtered diff every cycle.
	if err := h.changeTrackerCol.Commit(pending); err != nil {
		log.Warn("failed to persist change tracker baseline after upload", "error", err.Error())
	}
}

func (h *Heartbeat) policyRegistryProbes() []collectors.RegistryProbe {
	h.mu.Lock()
	configured := slices.Clone(h.config.PolicyRegistryStateProbes)
	h.mu.Unlock()

	probes := make([]collectors.RegistryProbe, 0, len(configured))
	for _, probe := range configured {
		registryPath := strings.TrimSpace(probe.RegistryPath)
		valueName := strings.TrimSpace(probe.ValueName)
		if registryPath == "" || valueName == "" {
			continue
		}
		probes = append(probes, collectors.RegistryProbe{
			RegistryPath: registryPath,
			ValueName:    valueName,
		})
	}
	return probes
}

func (h *Heartbeat) policyConfigProbes() []collectors.ConfigProbe {
	h.mu.Lock()
	configured := slices.Clone(h.config.PolicyConfigStateProbes)
	h.mu.Unlock()

	probes := make([]collectors.ConfigProbe, 0, len(configured))
	for _, probe := range configured {
		filePath := strings.TrimSpace(probe.FilePath)
		configKey := strings.TrimSpace(probe.ConfigKey)
		if filePath == "" || configKey == "" {
			continue
		}
		probes = append(probes, collectors.ConfigProbe{
			FilePath:  filePath,
			ConfigKey: configKey,
		})
	}
	return probes
}

func normalizeProbePath(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}

func normalizeProbeKey(value string) string {
	return strings.ToLower(strings.TrimSpace(value))
}

func parsePolicyRegistryProbeList(raw any) ([]config.PolicyRegistryStateProbe, bool) {
	items, ok := raw.([]any)
	if !ok {
		return nil, false
	}

	probes := make([]config.PolicyRegistryStateProbe, 0, len(items))
	seen := make(map[string]struct{})
	for _, item := range items {
		record, ok := item.(map[string]any)
		if !ok {
			continue
		}

		registryPath := ""
		if value, exists := record["registry_path"]; exists {
			if typed, ok := value.(string); ok {
				registryPath = strings.TrimSpace(typed)
			}
		}
		if registryPath == "" {
			if value, exists := record["registryPath"]; exists {
				if typed, ok := value.(string); ok {
					registryPath = strings.TrimSpace(typed)
				}
			}
		}

		valueName := ""
		if value, exists := record["value_name"]; exists {
			if typed, ok := value.(string); ok {
				valueName = strings.TrimSpace(typed)
			}
		}
		if valueName == "" {
			if value, exists := record["valueName"]; exists {
				if typed, ok := value.(string); ok {
					valueName = strings.TrimSpace(typed)
				}
			}
		}

		if registryPath == "" || valueName == "" {
			continue
		}

		dedupeKey := normalizeProbePath(registryPath) + "::" + normalizeProbeKey(valueName)
		if _, exists := seen[dedupeKey]; exists {
			continue
		}
		seen[dedupeKey] = struct{}{}
		probes = append(probes, config.PolicyRegistryStateProbe{
			RegistryPath: registryPath,
			ValueName:    valueName,
		})
	}

	return probes, true
}

func parsePolicyConfigProbeList(raw any) ([]config.PolicyConfigStateProbe, bool) {
	items, ok := raw.([]any)
	if !ok {
		return nil, false
	}

	probes := make([]config.PolicyConfigStateProbe, 0, len(items))
	seen := make(map[string]struct{})
	for _, item := range items {
		record, ok := item.(map[string]any)
		if !ok {
			continue
		}

		filePath := ""
		if value, exists := record["file_path"]; exists {
			if typed, ok := value.(string); ok {
				filePath = strings.TrimSpace(typed)
			}
		}
		if filePath == "" {
			if value, exists := record["filePath"]; exists {
				if typed, ok := value.(string); ok {
					filePath = strings.TrimSpace(typed)
				}
			}
		}

		configKey := ""
		if value, exists := record["config_key"]; exists {
			if typed, ok := value.(string); ok {
				configKey = strings.TrimSpace(typed)
			}
		}
		if configKey == "" {
			if value, exists := record["configKey"]; exists {
				if typed, ok := value.(string); ok {
					configKey = strings.TrimSpace(typed)
				}
			}
		}

		if filePath == "" || configKey == "" {
			continue
		}

		dedupeKey := normalizeProbePath(filePath) + "::" + normalizeProbeKey(configKey)
		if _, exists := seen[dedupeKey]; exists {
			continue
		}
		seen[dedupeKey] = struct{}{}
		probes = append(probes, config.PolicyConfigStateProbe{
			FilePath:  filePath,
			ConfigKey: configKey,
		})
	}

	return probes, true
}

func equalPolicyRegistryProbes(left, right []config.PolicyRegistryStateProbe) bool {
	if len(left) != len(right) {
		return false
	}
	for idx := range left {
		if !strings.EqualFold(strings.TrimSpace(left[idx].RegistryPath), strings.TrimSpace(right[idx].RegistryPath)) {
			return false
		}
		if !strings.EqualFold(strings.TrimSpace(left[idx].ValueName), strings.TrimSpace(right[idx].ValueName)) {
			return false
		}
	}
	return true
}

func equalPolicyConfigProbes(left, right []config.PolicyConfigStateProbe) bool {
	if len(left) != len(right) {
		return false
	}
	for idx := range left {
		if !strings.EqualFold(strings.TrimSpace(left[idx].FilePath), strings.TrimSpace(right[idx].FilePath)) {
			return false
		}
		if !strings.EqualFold(strings.TrimSpace(left[idx].ConfigKey), strings.TrimSpace(right[idx].ConfigKey)) {
			return false
		}
	}
	return true
}

// decideBackupURLUpdate is the pure decision core for a pushed
// backup_server_url value. Empty string = clear, equal-to-primary and
// invalid values are ignored. Returns (newValue, apply).
func decideBackupURLUpdate(raw any, primary, current string) (string, bool) {
	s, ok := raw.(string)
	if !ok {
		log.Warn("ignoring non-string backup_server_url config update payload")
		return "", false
	}
	s = strings.TrimSpace(s)
	if s == current {
		return "", false
	}
	if s == "" {
		return "", true // clear
	}
	if s == primary {
		log.Debug("ignoring backup_server_url identical to primary server_url")
		return "", false
	}
	if err := config.ValidateBackupServerURL(s); err != nil {
		log.Warn("ignoring invalid backup_server_url config update", "error", err.Error())
		return "", false
	}
	return s, true
}

func (h *Heartbeat) applyBackupServerURLConfig(raw any) {
	h.mu.Lock()
	primary, current := h.config.ServerURL, h.config.BackupServerURL
	h.mu.Unlock()

	val, apply := decideBackupURLUpdate(raw, primary, current)
	if !apply {
		return
	}
	h.mu.Lock()
	h.config.BackupServerURL = val
	h.mu.Unlock()
	if err := config.SetAndPersist("backup_server_url", val); err != nil {
		log.Warn("failed to persist backup_server_url", "error", err.Error())
		return
	}
	if val == "" {
		log.Info("cleared backup server URL")
	} else {
		log.Info("stored backup server URL", "backupServerUrl", val)
	}
}

// decideRequireManifestSigningKeyIDUpdate is the pure decision core for a
// pushed require_manifest_signing_key_id value (Wave 6 Task 6/9, approved
// deviation D4). Only a JSON boolean is accepted — a string, number, or any
// other type is ignored rather than coerced, because misreading the payload
// directly controls whether an ID-less update manifest is still accepted
// (false) or rejected outright (true). No-op if the value already matches
// the current setting.
func decideRequireManifestSigningKeyIDUpdate(raw any, current bool) (bool, bool) {
	b, ok := raw.(bool)
	if !ok {
		log.Warn("ignoring non-boolean require_manifest_signing_key_id config update payload")
		return false, false
	}
	if b == current {
		return false, false
	}
	return b, true
}

// applyRequireManifestSigningKeyIDConfig applies and persists a pushed
// require_manifest_signing_key_id value. This is the agent-side half of the
// control Task 9 wires on the API: without this, the server's instruction
// was silently discarded and the field could only ever be set by hand-
// editing agent.yaml (deviation D4).
//
// Consumers re-read the value through h.requireManifestSigningKeyID() at
// updater-construction time — handlers_devupdate.go's ManifestPolicy, and
// the main/helper/watchdog update-check call sites in this file — so a
// pushed change takes effect on the NEXT update check, no restart required.
// The helper Manager is included: helper.WithRequireManifestSigningKeyID and
// helper.WithManifestKeys take PROVIDERS wired to these accessors, so the
// helper's verified downloader resolves them per download rather than freezing
// a process-start snapshot. Passing them by value was the I4 defect: once a
// delegated key was activated the server signed helper manifests with the new
// key ID while the Manager still verified against the superseded set, failing
// Breeze Assist install/update closed until a restart with no server-side
// signal (see docs/operations/agent-network-and-manifest-rollout.md).
func (h *Heartbeat) applyRequireManifestSigningKeyIDConfig(raw any) {
	h.mu.Lock()
	current := h.config.RequireManifestSigningKeyID
	h.mu.Unlock()

	val, apply := decideRequireManifestSigningKeyIDUpdate(raw, current)
	if !apply {
		return
	}
	h.mu.Lock()
	h.config.RequireManifestSigningKeyID = val
	h.mu.Unlock()
	if err := config.SetAndPersist("require_manifest_signing_key_id", val); err != nil {
		log.Warn("failed to persist require_manifest_signing_key_id", "error", err.Error())
		return
	}
	if val {
		log.Info("require_manifest_signing_key_id enabled by control plane — update responses that omit signingKeyId will now be rejected on the next update check")
	} else {
		log.Info("require_manifest_signing_key_id disabled by control plane")
	}
}

// decideECHEnabledUpdate is the pure decision core for a pushed ech_enabled
// value (the server-side ECH kill switch, #8869). It accepts a JSON boolean or
// the strings "true"/"false"; anything else is ignored (ok=false) rather than
// coerced. changed is false when value already matches current, so a server
// pushing the same value every heartbeat never causes a write.
func decideECHEnabledUpdate(raw any, current bool) (value bool, changed bool, ok bool) {
	switch v := raw.(type) {
	case bool:
		value = v
	case string:
		switch v {
		case "true":
			value = true
		case "false":
			value = false
		default:
			log.Warn("ignoring unrecognized ech_enabled config update payload")
			return false, false, false
		}
	default:
		log.Warn("ignoring non-boolean ech_enabled config update payload")
		return false, false, false
	}
	return value, value != current, true
}

// applyECHEnabledConfig applies the server-side ECH kill switch. The dialer
// flag flips BEFORE persistence so a disk failure cannot leave the switch
// unapplied for the life of the process. It deliberately never touches
// h.wsClient: the switch only affects subsequent dials and must not tear down
// live connections.
func (h *Heartbeat) applyECHEnabledConfig(raw any) {
	h.mu.Lock()
	current := h.config.ECHServerEnabled
	h.mu.Unlock()

	value, changed, ok := decideECHEnabledUpdate(raw, current)
	if !ok || !changed {
		return
	}
	h.mu.Lock()
	h.config.ECHServerEnabled = value
	h.mu.Unlock()
	ech.Shared().SetServerEnabled(value)
	if err := config.SetAndPersist("ech_server_enabled", value); err != nil {
		log.Warn("failed to persist ech_server_enabled; applied in memory only", "error", err.Error())
	}
	if value {
		log.Info("encrypted client hello re-enabled by control plane; applies to new connections")
	} else {
		log.Info("encrypted client hello disabled by control plane; applies to new connections")
	}
}

func (h *Heartbeat) applyConfigUpdate(update map[string]any) {
	if len(update) == 0 {
		return
	}

	if raw, ok := update["networkContext"]; ok {
		h.applyNetworkContextConfig(raw)
	}

	// UniFi collector presence hint (#7970). Above the policy-probe early
	// return below, like every key that must run on an ordinary beat.
	ucRaw, hasUC := update["unifi_collectors_assigned"]
	if !hasUC {
		ucRaw, hasUC = update["unifiCollectorsAssigned"]
	}
	if hasUC {
		h.applyUnifiCollectorHint(ucRaw)
	}

	hwRaw, hasHW := update["hardware_monitoring_settings"]
	if !hasHW {
		hwRaw, hasHW = update["hardwareMonitoringSettings"]
	}
	if hasHW {
		h.applyHardwareMonitoringConfig(hwRaw)
	}

	// Apply event_log_settings if present
	elRaw, hasEL := update["event_log_settings"]
	if !hasEL {
		elRaw, hasEL = update["eventLogSettings"]
	}
	if hasEL {
		h.applyEventLogConfig(elRaw)
	}

	// Apply monitoring_settings if present.
	// The API may send config keys in either snake_case or camelCase; check both.
	monRaw, hasMon := update["monitoring_settings"]
	if !hasMon {
		monRaw, hasMon = update["monitoringSettings"]
	}
	if hasMon && h.monitor != nil {
		if cfg, ok := monitoring.ParseMonitorConfig(monRaw); ok {
			h.monitor.ApplyConfig(cfg)
		}
	}

	// Apply patch_source_settings if present (#1872): enforce/revert Breeze as
	// the sole Windows Update source. No-op on non-Windows.
	psRaw, hasPS := update["patch_source_settings"]
	if !hasPS {
		psRaw, hasPS = update["patchSourceSettings"]
	}
	if hasPS {
		h.applyPatchSourceConfig(psRaw)
	}

	// Apply feature_update_settings if present: the update ring's decision on
	// Windows feature releases (block / allow / pin). Filters the WUA scan on
	// every platform; writes the WUfB target-release policy on Windows only.
	fuRaw, hasFU := update["feature_update_settings"]
	if !hasFU {
		fuRaw, hasFU = update["featureUpdateSettings"]
	}
	if hasFU {
		h.applyFeatureUpdateConfig(fuRaw)
	}

	// Backup control-plane URL (#2288). Key absent = no change; present
	// empty string = clear. Snake_case and camelCase both accepted.
	bsRaw, hasBS := update["backup_server_url"]
	if !hasBS {
		bsRaw, hasBS = update["backupServerUrl"]
	}
	if hasBS {
		h.applyBackupServerURLConfig(bsRaw)
	}

	// Manifest signing key ID requirement (Wave 6 Task 6/9, deviation D4).
	// Key absent = no change — compatible with servers/heartbeats that
	// predate this control. Snake_case and camelCase both accepted, same as
	// every other key in this function.
	rmskRaw, hasRMSK := update["require_manifest_signing_key_id"]
	if !hasRMSK {
		rmskRaw, hasRMSK = update["requireManifestSigningKeyId"]
	}
	if hasRMSK {
		h.applyRequireManifestSigningKeyIDConfig(rmskRaw)
	}

	// Server-side TPM attestation switch (#8318 T1). Key absent = no change
	// (an older API: the switch stays off). Must stay above the policy-probe
	// early return below.
	tpmRaw, hasTPM := update["tpm_attestation_enabled"]
	if !hasTPM {
		tpmRaw, hasTPM = update["tpmAttestationEnabled"]
	}
	if hasTPM {
		h.applyTPMAttestationConfig(tpmRaw)
	}

	// Server-side ECH kill switch (#8869). Key absent = no change. Must stay
	// above the policy-probe early return below.
	echRaw, hasECH := update["ech_enabled"]
	if !hasECH {
		echRaw, hasECH = update["echEnabled"]
	}
	if hasECH {
		h.applyECHEnabledConfig(echRaw)
	}

	// Apply onedrive_helper_settings if present (Phase 2). No-op on non-Windows.
	odRaw, hasOD := update["onedrive_helper_settings"]
	if !hasOD {
		odRaw, hasOD = update["onedriveHelperSettings"]
	}
	if hasOD {
		h.applyOneDriveHelperConfig(odRaw)
	}

	// Apply warranty_settings if present (#5511 W02): permit or stop device-side
	// HP CMSL warranty collection. The flag is stored on every OS; only the
	// (Windows-only, W03) collector acts on it.
	//
	// THIS MUST STAY ABOVE THE POLICY-PROBE BLOCK BELOW. That block returns
	// unconditionally when neither probe key is present, which is most
	// heartbeats — a key dispatched after it is silently unreachable in
	// production with nothing in the logs to show for it.
	warRaw, hasWar := update["warranty_settings"]
	if !hasWar {
		warRaw, hasWar = update["warrantySettings"]
	}
	if hasWar {
		h.applyWarrantyConfig(warRaw)
	}

	// Apply time_sync_settings (#7452 W03b). Same rule as warranty above: this
	// must stay above the policy-probe early return or it never runs.
	tsRaw, hasTS := update["time_sync_settings"]
	if !hasTS {
		tsRaw, hasTS = update["timeSyncSettings"]
	}
	if hasTS {
		h.applyTimeSyncSettings(tsRaw)
	}

	// Apply workload_inventory_settings. Same rule as warranty and time sync:
	// this must stay above the policy-probe early return or it never runs.
	wiRaw, hasWI := update["workload_inventory_settings"]
	if !hasWI {
		wiRaw, hasWI = update["workloadInventorySettings"]
	}
	if hasWI {
		h.applyWorkloadInventoryConfig(wiRaw)
	}

	// Apply wake_on_lan_settings (readiness collection; writes inactive). Same rule:
	// above the policy-probe early return. An absent block changes nothing.
	h.applyWakeOnLanFromUpdate(update)

	registryRaw, hasRegistry := update["policy_registry_state_probes"]
	if !hasRegistry {
		registryRaw, hasRegistry = update["policyRegistryStateProbes"]
	}

	configRaw, hasConfig := update["policy_config_state_probes"]
	if !hasConfig {
		configRaw, hasConfig = update["policyConfigStateProbes"]
	}

	if !hasRegistry && !hasConfig {
		return
	}

	var (
		parsedRegistry []config.PolicyRegistryStateProbe
		parsedConfig   []config.PolicyConfigStateProbe
		ok             bool
	)

	if hasRegistry {
		parsedRegistry, ok = parsePolicyRegistryProbeList(registryRaw)
		if !ok {
			log.Warn("ignoring invalid policy_registry_state_probes config update payload")
			hasRegistry = false
		}
	}
	if hasConfig {
		parsedConfig, ok = parsePolicyConfigProbeList(configRaw)
		if !ok {
			log.Warn("ignoring invalid policy_config_state_probes config update payload")
			hasConfig = false
		}
	}

	if !hasRegistry && !hasConfig {
		return
	}

	registryChanged := false
	configChanged := false
	registryCount := 0
	configCount := 0

	h.mu.Lock()
	if hasRegistry && !equalPolicyRegistryProbes(h.config.PolicyRegistryStateProbes, parsedRegistry) {
		h.config.PolicyRegistryStateProbes = parsedRegistry
		registryChanged = true
	}
	if hasConfig && !equalPolicyConfigProbes(h.config.PolicyConfigStateProbes, parsedConfig) {
		h.config.PolicyConfigStateProbes = parsedConfig
		configChanged = true
	}
	registryCount = len(h.config.PolicyRegistryStateProbes)
	configCount = len(h.config.PolicyConfigStateProbes)
	h.mu.Unlock()

	if registryChanged || configChanged {
		log.Info(
			"applied config update",
			"policyRegistryStateProbes", registryCount,
			"policyConfigStateProbes", configCount,
		)
	}
}

func (h *Heartbeat) applyEventLogConfig(raw any) {
	m, ok := raw.(map[string]any)
	if !ok {
		log.Warn("ignoring invalid event_log_settings payload: not an object")
		return
	}

	// JSON numbers are float64 in Go
	asInt := func(key string) int {
		if v, ok := m[key]; ok {
			switch n := v.(type) {
			case float64:
				return int(n)
			case int:
				return n
			}
		}
		return 0
	}

	asString := func(key string) string {
		if v, ok := m[key].(string); ok {
			return v
		}
		return ""
	}

	asStringSlice := func(key string) []string {
		arr, ok := m[key].([]any)
		if !ok {
			return nil
		}
		var result []string
		for _, item := range arr {
			if s, ok := item.(string); ok {
				result = append(result, s)
			}
		}
		return result
	}

	maxEvents := asInt("max_events_per_cycle")
	if maxEvents == 0 {
		maxEvents = asInt("maxEventsPerCycle")
	}
	categories := asStringSlice("collect_categories")
	if len(categories) == 0 {
		categories = asStringSlice("collectCategories")
	}
	minLevel := asString("minimum_level")
	if minLevel == "" {
		minLevel = asString("minimumLevel")
	}
	interval := asInt("collection_interval_minutes")
	if interval == 0 {
		interval = asInt("collectionIntervalMinutes")
	}

	// Presence is distinct from an empty list: old servers omit this key, while
	// an empty array deliberately removes all policy additions.
	providersRaw, providersPresent := m["application_providers"]
	if !providersPresent {
		providersRaw, providersPresent = m["applicationProviders"]
	}
	var providers []string
	var rejectedNonStrings []string
	providersArray := false
	switch values := providersRaw.(type) {
	case []any:
		providersArray = true
		for _, value := range values {
			if name, ok := value.(string); ok {
				providers = append(providers, name)
			} else {
				rejectedNonStrings = append(rejectedNonStrings, fmt.Sprint(value))
			}
		}
	case []string:
		providersArray = true
		providers = values
	}
	if providersPresent && !providersArray {
		log.Warn("event log application_providers is not an array; keeping current list", "type", fmt.Sprintf("%T", providersRaw))
	}
	if providersPresent && providersArray {
		changed, rejected := h.eventLogCol.UpdateApplicationProviders(providers)
		rejected = append(rejected, rejectedNonStrings...)
		h.mu.Lock()
		warnRejected := len(rejected) > 0 && (changed || !slices.Equal(h.eventLogRejectedProviders, rejected))
		h.eventLogRejectedProviders = append([]string(nil), rejected...)
		h.mu.Unlock()
		if warnRejected {
			log.Warn("rejected event log application providers (invalid name or over the 20-provider limit)", "providers", rejected)
		}
		if changed {
			log.Info("applied event log application providers", "applicationProviders", h.eventLogCol.ApplicationProviders())
		}
	}

	if maxEvents > 0 || len(categories) > 0 || minLevel != "" || interval > 0 {
		changed := h.eventLogCol.UpdateConfig(maxEvents, categories, minLevel, interval)
		if changed {
			logFields := []any{}
			if maxEvents > 0 {
				logFields = append(logFields, "maxEventsPerCycle", maxEvents)
			}
			if len(categories) > 0 {
				logFields = append(logFields, "collectCategories", categories)
			}
			if minLevel != "" {
				logFields = append(logFields, "minimumLevel", minLevel)
			}
			if interval > 0 {
				logFields = append(logFields, "collectionIntervalMinutes", interval)
			}
			log.Info("applied event log config update", logFields...)
		}
	} else if len(m) > 0 && !providersPresent {
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		log.Warn("event_log_settings received but no recognized fields found", "keys", keys)
	}
}

func (h *Heartbeat) sendPolicyRegistryState() {
	entries, err := h.policyStateCol.CollectRegistryState(h.policyRegistryProbes())
	if err != nil {
		log.Warn("failed to collect policy registry state", "error", err.Error())
	}

	sendPolicyState(h, "registry-state", "registry state", entries, err)
}

func (h *Heartbeat) sendPolicyConfigState() {
	entries, err := h.policyStateCol.CollectConfigState(h.policyConfigProbes())
	if err != nil {
		log.Warn("failed to collect policy config state", "error", err.Error())
	}

	sendPolicyState(h, "config-state", "config state", entries, err)
}

// sendPolicyState uploads a policy-state observation, choosing the write mode
// from whether the collection was complete.
//
// `replace: true` makes the API delete every prior row for the device before
// inserting, so it is only safe when the batch is authoritative. A collection
// that hit a read error is NOT authoritative: uploading it with replace:true
// erases the server's last good observation of every probe that failed, and the
// dashboard reads the result as a fresh, successful inventory (#3529). A
// partial batch is therefore merged (replace:false), and a batch that failed
// and produced nothing is skipped entirely — there is nothing to merge.
func sendPolicyState[T any](h *Heartbeat, endpoint string, label string, entries []T, collectErr error) {
	complete := collectErr == nil
	if !complete && len(entries) == 0 {
		log.Warn("skipping policy state upload, collection failed and produced no entries", "label", label)
		return
	}

	mode := "replace"
	if !complete {
		mode = "partial merge"
	}

	// Nothing to roll back on failure: policy state is a full re-read of local
	// state every cycle, so the next cycle re-derives it. sendInventoryData
	// already logs the failure, and its label carries the mode.
	_ = h.sendInventoryData(
		endpoint,
		map[string]any{
			"entries": entries,
			"replace": complete,
		},
		fmt.Sprintf("%s (%d entries, %s)", label, len(entries), mode),
	)
}

func (h *Heartbeat) sendPatchInventory() {
	// Launched as a bare goroutine; without this a panic takes down the process.
	defer observability.Recoverer("heartbeat.patchInventory")

	if h.isParked() {
		// Refused while parked: no scan, no failed-send retry. Re-run on
		// assignment.
		log.Debug("patch inventory skipped: device awaiting assignment")
		return
	}
	pendingItems, installedItems, coveredSources, installedCoveredSources, err := h.collectPatchInventory()
	if err != nil {
		log.Warn("patch inventory collection warning", "error", err.Error())
	}
	installedItems = installedPatchStateItems(installedItems)

	// A complete installed listing is worth sending even when it is empty: it
	// is how the server learns the last update of a source went away (#14480).
	// So is a pending scan that found nothing (reportsEmptyPatchScan).
	if len(pendingItems) == 0 && len(installedItems) == 0 && len(installedCoveredSources) == 0 &&
		!reportsEmptyPatchScan(coveredSources, err) {
		if err != nil {
			// Collection FAILED and produced nothing. The scheduler already
			// stamped lastPatchUpdate, so returning quietly here would strand
			// posture for a full interval with no retry — the same #2728
			// symptom, reached through the collector instead of the network.
			log.Warn("patch inventory collection produced no items after an error — arming retry")
			h.recordPatchSendOutcome(false)
			return
		}
		// No source was looked at (every provider skipped, or none registered
		// and the collectors found nothing), so there is no result to report.
		// Clear any armed retry so an earlier failure doesn't linger.
		log.Debug("no patches found and no patch source covered; nothing to report")
		h.recordPatchSendOutcome(true)
		return
	}

	// A failed pending collection that yielded nothing must NOT be uploaded as an
	// unbounded full sweep: an empty pending list with full=true and a NIL
	// coveredSources tombstones every pending patch on the device (#2217). That
	// combination only arises on the legacy collector path, which reports no
	// per-provider coverage. A non-nil coveredSources already narrows the sweep
	// to the buckets that genuinely scanned clean (failed providers are excluded
	// upstream), so it stays a full sweep even after an error — suppressing it
	// there would strand already-installed patches as pending indefinitely.
	fullSweep := err == nil || len(pendingItems) > 0 || coveredSources != nil
	if !fullSweep {
		log.Warn("pending patch collection failed and produced no items with no coverage info — uploading installed only, skipping full sweep")
	}

	pendingErr, installedErr := h.sendPatchInventoryData(pendingItems, installedItems, "", fullSweep, coveredSources, installedCoveredSources)
	if pendingErr != nil {
		log.Warn("failed to send pending patch inventory", "error", pendingErr.Error())
	}
	if installedErr != nil {
		// Not retried: the retry budget is gated on the PENDING upload, which
		// is the one carrying operator-facing patch posture. This is a
		// severity call, not a claim that the data is redundant — both
		// payloads are equally resent by the next scan. Stated explicitly so
		// the non-retry is visible rather than inferred.
		log.Warn("failed to send installed patch inventory — will not be retried until the next scheduled scan",
			"error", installedErr.Error())
	}
	// #2728 — only the pending upload gates the retry schedule (see above).
	h.recordPatchSendOutcome(pendingErr == nil)
}

// reportsEmptyPatchScan reports whether a scan that found nothing is uploaded
// all the same: it had no error and looked at one or more sources. The server
// learns from it that the device was scanned, and marks the pending rows of
// those sources as gone. An up to date Linux device has nothing else to send,
// because its installed packages are never uploaded (installedPatchStateItems).
//
// A nil or empty coveredSources is never reported: the collector path has no
// coverage, and an empty list without it would sweep every source (#2217).
func reportsEmptyPatchScan(coveredSources []string, err error) bool {
	return err == nil && len(coveredSources) > 0
}

// recordPatchSendOutcome arms or clears the bounded patch-submission retry
// (#2728). On success the failure counter resets. On failure the next attempt
// is scheduled with additive jitter, up to maxPatchSendRetries; once that budget
// is spent the device falls back to the normal scan interval.
func (h *Heartbeat) recordPatchSendOutcome(ok bool) {
	h.mu.Lock()
	defer h.mu.Unlock()

	if ok {
		if h.patchSendFailures > 0 {
			log.Info("patch inventory submission recovered",
				"afterFailures", h.patchSendFailures)
		}
		h.patchSendFailures = 0
		h.nextPatchRetryAt = time.Time{}
		return
	}

	h.patchSendFailures++
	delay := patchRetryDelay(h.patchSendFailures, patchRetryJitterFrac, rand.Float64())
	if delay <= 0 {
		// Attempt budget exhausted — stop retrying and let the normal scan
		// interval pick it up. Logged at Error because at this point the
		// device's patch posture IS stale on the server and an operator
		// needs a greppable signal (the "silently dropped" case in #2728).
		log.Error("patch inventory submission failed after all retries — device patch posture is stale until the next scheduled scan",
			"attempts", h.patchSendFailures)
		h.nextPatchRetryAt = time.Time{}
		// Reset the counter so the NEXT scan episode gets a fresh budget.
		// Without this the counter stays above the budget forever (it only
		// ever reset on success), so every future scan would skip retries
		// entirely and silently revert to the pre-#2728 behaviour — an org
		// that is over its ceiling today is usually over it tomorrow too, so
		// the recurring failure is the expected path, not the exception.
		h.patchSendFailures = 0
		return
	}

	h.nextPatchRetryAt = time.Now().Add(delay)
	log.Warn("patch inventory submission failed — scheduling bounded retry",
		"failures", h.patchSendFailures,
		"retryIn", delay,
		"retryAt", h.nextPatchRetryAt.Format(time.RFC3339))
}

// sendPatchInventoryData uploads pending then installed patch inventory.
// coveredSources only applies to full uploads: when non-nil it tells the API
// which source buckets this scan actually covered, so pending rows from
// skipped providers (e.g. winget without a helper session) aren't swept to
// 'missing' (#2217). A nil coveredSources preserves the legacy full sweep.
//
// installedCoveredSources lists the source buckets whose installed listing is
// complete this scan (see installedCoverage). On an untargeted upload with at
// least one such bucket, the installed upload carries full=true and those
// buckets, and the API marks installed rows of those buckets that the list
// no longer contains as missing (#14480). It is sent even when the list is
// empty. Otherwise the installed upload carries no marker and the API only
// upserts, as for every agent before #14480.
func (h *Heartbeat) sendPatchInventoryData(pendingItems, installedItems []map[string]any, source string, full bool, coveredSources, installedCoveredSources []string) (error, error) {
	installedItems = installedPatchStateItems(installedItems)
	pendingPayload := map[string]any{
		"patches": pendingItems,
	}
	// Second coverage axis (#2727): whether this scan could look at per-user
	// installs at all. Sent on every pending upload, targeted or full, because
	// both paths sweep. Omitted entirely when no scope-aware provider is
	// registered, so the API can tell "not applicable" from "not scanned" and
	// leaves user-scope rows alone in both cases.
	if userScan, present := h.wingetUserScopeStatus(); present {
		pendingPayload["userScopeScanned"] = userScan.Scanned
	}
	if source != "" {
		pendingPayload["source"] = source
	} else if full {
		pendingPayload["full"] = true
		if coveredSources != nil {
			pendingPayload["coveredSources"] = coveredSources
		}
	}

	pendingErr := h.sendInventoryData(
		"patches/pending",
		pendingPayload,
		fmt.Sprintf("pending patches (%d)", len(pendingItems)),
	)
	if pendingErr != nil {
		return pendingErr, nil
	}
	installedPayload := map[string]any{"installed": installedItems}
	complete := source == "" && len(installedCoveredSources) > 0
	if complete {
		installedPayload["full"] = true
		installedPayload["coveredSources"] = installedCoveredSources
	}
	if len(installedItems) == 0 && !complete {
		return nil, nil
	}
	installedErr := h.sendInventoryData(
		"patches/installed",
		installedPayload,
		fmt.Sprintf("installed patches (%d)", len(installedItems)),
	)
	return nil, installedErr
}

func installedPatchStateItems(items []map[string]any) []map[string]any {
	filtered := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if source, ok := item["source"].(string); ok && source == "linux" {
			continue
		}
		filtered = append(filtered, item)
	}
	return filtered
}

// collectPatchInventory gathers pending + installed patch inventory. The third
// return value lists the source buckets the pending scan actually covered (see
// coveredPatchSources); it is nil on the legacy collector path, which carries
// no per-provider coverage information. The fourth lists the buckets whose
// installed listing is complete (see installedCoverage); it is nil on the
// legacy collector path, which reads a 90-day window, never a full listing.
func (h *Heartbeat) collectPatchInventory() ([]map[string]any, []map[string]any, []string, []string, error) {
	if h.patchMgr != nil && len(h.patchMgr.ProviderIDs()) > 0 {
		available, coveredProviders, scanErr := h.patchMgr.ScanWithCoverage()
		installed, installedProviders, installedErr := h.patchMgr.GetInstalledWithCoverage()

		pendingItems := h.availablePatchesToMaps(available)
		installedItems := h.installedPatchesToMaps(installed)
		coveredSources := h.coveredPatchSources(h.patchMgr.ProviderIDs(), coveredProviders)
		installedCoveredSources := h.installedCoverage(h.patchMgr.ProviderIDs(), installedProviders)
		if uncovered := h.uncoveredPatchSources(h.patchMgr.ProviderIDs(), installedCoveredSources); len(uncovered) > 0 {
			log.Debug("installed listing not complete for some source buckets; their installed rows will not be swept to missing",
				"installedCoveredSources", installedCoveredSources,
				"notCompleteSources", uncovered)
		}

		// Surface the coverage decision so a field operator can correlate a
		// narrowed full-scan sweep on the server with which providers actually
		// ran on the agent (#2217). When some registered source buckets weren't
		// covered (a provider was skipped/failed — e.g. winget with no helper
		// session), log at Info which buckets will NOT be swept this scan, so the
		// chronically-unswept-bucket case is explainable in the field rather than
		// mute on the happy path. Full coverage stays at Debug.
		if uncovered := h.uncoveredPatchSources(h.patchMgr.ProviderIDs(), coveredSources); len(uncovered) > 0 {
			log.Info("patch scan partial coverage; these source buckets will not be swept to missing this scan",
				"coveredSources", coveredSources,
				"uncoveredSources", uncovered)
		} else {
			log.Debug("patch scan full coverage", "coveredSources", coveredSources)
		}

		// Per-user winget installs are a separate coverage axis from the source
		// buckets above: the machine-scope pass can succeed (third_party covered)
		// while per-user apps went unlooked-at because nobody was logged in.
		// Logged at Info when unscanned so the under-report is explainable in the
		// field (#2727).
		if userScan, present := h.wingetUserScopeStatus(); present && !userScan.Scanned {
			log.Info("winget per-user apps were not scanned this cycle; results cover machine scope only",
				"attempted", userScan.Attempted, "reason", userScan.Reason)
		}

		if scanErr != nil && installedErr != nil {
			return pendingItems, installedItems, coveredSources, installedCoveredSources, fmt.Errorf("patch scan failed: %w; installed scan failed: %w", scanErr, installedErr)
		}
		if scanErr != nil {
			return pendingItems, installedItems, coveredSources, installedCoveredSources, scanErr
		}
		if installedErr != nil {
			return pendingItems, installedItems, coveredSources, installedCoveredSources, installedErr
		}

		return pendingItems, installedItems, coveredSources, installedCoveredSources, nil
	}

	pendingItems, installedItems, err := h.collectPatchInventoryFromCollectors()
	return pendingItems, installedItems, nil, nil, err
}

// coveredPatchSources maps the provider IDs that actually scanned to the API
// source buckets they feed. A bucket only counts as covered when EVERY
// registered provider mapping to it ran: multiple providers can share a bucket
// (winget + chocolatey → third_party), and sweeping the bucket while one of
// them was skipped would tombstone the skipped provider's rows — the exact bug
// this guards against (#2217). Always returns a non-nil slice so a scan where
// everything was skipped serializes as an empty coveredSources array (sweep
// nothing) rather than being omitted (legacy sweep-all).
//
// The SYSTEM winget provider now participates properly, so a winget that never
// actually looked at anything no longer marks third_party as covered: an
// unresolvable winget is never registered as a provider at all, a failed
// invocation returns an error, and output with no parsable table returns
// patching.ErrScanSkipped rather than an empty result (#2726).
func (h *Heartbeat) coveredPatchSources(providerIDs, coveredProviders []string) []string {
	coveredSet := make(map[string]bool, len(coveredProviders))
	for _, id := range coveredProviders {
		coveredSet[id] = true
	}

	fullyCovered := make(map[string]bool)
	for _, id := range providerIDs {
		source := h.mapPatchProviderSource(id)
		if _, seen := fullyCovered[source]; !seen {
			fullyCovered[source] = true
		}
		if !coveredSet[id] {
			fullyCovered[source] = false
		}
	}

	sources := make([]string, 0, len(fullyCovered))
	for source, covered := range fullyCovered {
		if covered {
			sources = append(sources, source)
		}
	}
	slices.Sort(sources)
	return sources
}

// installedCoverage returns the source buckets whose installed listing is
// complete this scan (#14480): every registered provider feeding the bucket
// listed completely (same all-or-nothing rule as coveredPatchSources). The
// linux bucket is never included: installed uploads drop linux rows (see
// installedPatchStateItems), so no installed upload can be complete for it.
func (h *Heartbeat) installedCoverage(providerIDs, completeProviders []string) []string {
	covered := h.coveredPatchSources(providerIDs, completeProviders)
	return slices.DeleteFunc(covered, func(source string) bool { return source == "linux" })
}

// uncoveredPatchSources returns the source buckets that the registered
// providers map to but that coveredSources does NOT include — i.e. buckets a
// full scan will leave untouched because a provider feeding them was skipped or
// failed. Used purely for operator-facing logging (#2217).
func (h *Heartbeat) uncoveredPatchSources(providerIDs, coveredSources []string) []string {
	coveredSet := make(map[string]bool, len(coveredSources))
	for _, s := range coveredSources {
		coveredSet[s] = true
	}

	seen := make(map[string]bool)
	uncovered := make([]string, 0)
	for _, id := range providerIDs {
		source := h.mapPatchProviderSource(id)
		if coveredSet[source] || seen[source] {
			continue
		}
		seen[source] = true
		uncovered = append(uncovered, source)
	}
	slices.Sort(uncovered)
	return uncovered
}

func (h *Heartbeat) availablePatchesToMaps(patches []patching.AvailablePatch) []map[string]any {
	items := make([]map[string]any, len(patches))
	for i, p := range patches {
		severity := p.Severity
		if severity == "" {
			severity = "unknown"
		}
		source := h.mapPatchProviderSource(p.Provider)
		category := p.Category
		if category == "" {
			category = h.mapPatchProviderCategory(p.Provider)
		}
		// Homebrew provider IDs encode casks as "homebrew:cask:<name>".
		// Preserve that distinction so UI can show richer macOS package details.
		if p.Provider == "homebrew" {
			if strings.HasPrefix(p.ID, "homebrew:cask:") {
				category = "homebrew-cask"
			} else {
				category = "homebrew"
			}
		}
		externalId := p.KBNumber
		if externalId == "" {
			externalId = p.ID
			if source == "linux" && p.Version != "" {
				externalId = p.ID + "@" + p.Version
			}
		}
		item := map[string]any{
			"name":            p.Title,
			"version":         p.Version,
			"category":        category,
			"severity":        severity,
			"description":     p.Description,
			"source":          source,
			"externalId":      externalId,
			"packageId":       p.ID,
			"vendor":          extractVendor(p.Provider, p.ID),
			"kbNumber":        p.KBNumber,
			"size":            p.Size,
			"requiresRestart": p.RebootRequired,
			"releaseDate":     p.ReleaseDate,
		}
		// Only providers that can actually distinguish install scope set this
		// (winget, #2727). Omitted rather than defaulted so the API can tell
		// "machine-wide" apart from "this provider has no scope concept".
		if p.Scope != "" {
			item["scope"] = p.Scope
		}
		// Where the severity came from (vendor rating vs. derived from the
		// update's classification, #9387). Omitted when the provider has no
		// provenance, so the API stores NULL rather than a guess.
		if p.SeveritySource != "" && severity != "unknown" {
			item["severitySource"] = p.SeveritySource
		}
		// Omitted, never defaulted: an absent type means the API leaves the patch
		// with Windows Update. An API that predates the field ignores it (#11073).
		if p.ReportedUpdateType != "" {
			item["reportedUpdateType"] = p.ReportedUpdateType
		}
		if p.ReportedUpdateOwner != "" {
			item["reportedUpdateOwner"] = p.ReportedUpdateOwner
		}
		items[i] = item
	}
	return items
}

// wingetUserScopeStatus reports the last user-context winget pass, and whether
// a provider capable of one is even registered. Used to tell the server that
// per-user apps were NOT scanned, so a device showing no per-user updates can
// be read as "not looked at" rather than "clean" (#2727).
func (h *Heartbeat) wingetUserScopeStatus() (patching.UserScanStatus, bool) {
	if h.patchMgr == nil {
		return patching.UserScanStatus{}, false
	}
	provider, ok := h.patchMgr.GetProvider("winget")
	if !ok {
		return patching.UserScanStatus{}, false
	}
	scanner, ok := provider.(patching.UserScopeScanner)
	if !ok {
		return patching.UserScanStatus{}, false
	}
	return scanner.LastUserScan(), true
}

// wingetMachineScanFailure is the sanitized reason the last SYSTEM machine-scope
// winget scan failed, or "" when it succeeded or no winget provider is
// registered (#12835).
func (h *Heartbeat) wingetMachineScanFailure() string {
	if h.patchMgr == nil {
		return ""
	}
	provider, ok := h.patchMgr.GetProvider("winget")
	if !ok {
		return ""
	}
	reporter, ok := provider.(patching.MachineScanReporter)
	if !ok {
		return ""
	}
	return reporter.LastMachineScanFailure()
}

func (h *Heartbeat) installedPatchesToMaps(patches []patching.InstalledPatch) []map[string]any {
	items := make([]map[string]any, len(patches))
	for i, p := range patches {
		category := p.Category
		if category == "" {
			category = h.mapPatchProviderCategory(p.Provider)
		}
		externalId := p.KBNumber
		if externalId == "" {
			externalId = p.ID
		}
		m := map[string]any{
			"name":       p.Title,
			"version":    p.Version,
			"category":   category,
			"source":     h.mapPatchProviderSource(p.Provider),
			"externalId": externalId,
			"packageId":  p.ID,
			"vendor":     extractVendor(p.Provider, p.ID),
		}
		if p.KBNumber != "" {
			m["kbNumber"] = p.KBNumber
		}
		if p.InstalledAt != "" {
			m["installedAt"] = p.InstalledAt
		}
		items[i] = m
	}
	return items
}

func (h *Heartbeat) collectPatchInventoryFromCollectors() ([]map[string]any, []map[string]any, error) {
	patches, collectErr := collectors.Guard("patches", h.patchCol.Collect)
	installedPatches, installedErr := collectors.Guard("installedPatches", func() ([]collectors.InstalledPatchInfo, error) {
		return h.patchCol.CollectInstalled(90 * 24 * time.Hour)
	})

	pendingItems := make([]map[string]any, len(patches))
	for i, patch := range patches {
		pendingItems[i] = map[string]any{
			"name":            patch.Name,
			"version":         patch.Version,
			"currentVersion":  patch.CurrentVer,
			"kbNumber":        patch.KBNumber,
			"externalId":      patch.KBNumber,
			"category":        patch.Category,
			"severity":        h.mapPatchSeverity(patch.Severity),
			"size":            patch.Size,
			"requiresRestart": patch.IsRestart,
			"releaseDate":     patch.ReleaseDate,
			"description":     patch.Description,
			"source":          h.mapPatchSource(patch.Source),
		}
	}

	installedItems := make([]map[string]any, len(installedPatches))
	for i, patch := range installedPatches {
		m := map[string]any{
			"name":        patch.Name,
			"version":     patch.Version,
			"category":    patch.Category,
			"source":      h.mapPatchSource(patch.Source),
			"installedAt": patch.InstalledAt,
			"externalId":  patch.KBNumber,
		}
		if patch.KBNumber != "" {
			m["kbNumber"] = patch.KBNumber
		}
		installedItems[i] = m
	}

	if collectErr != nil && installedErr != nil {
		return pendingItems, installedItems, fmt.Errorf("patch collect failed: %v; installed collect failed: %v", collectErr, installedErr)
	}
	if collectErr != nil {
		return pendingItems, installedItems, collectErr
	}
	if installedErr != nil {
		return pendingItems, installedItems, installedErr
	}

	return pendingItems, installedItems, nil
}

func (h *Heartbeat) mapPatchSource(source string) string {
	switch source {
	case "apple", "homebrew":
		return "apple"
	case "microsoft":
		return "microsoft"
	case "apt", "yum", "dnf":
		return "linux"
	default:
		return "custom"
	}
}

func (h *Heartbeat) mapPatchProviderSource(provider string) string {
	switch provider {
	case "windows-update":
		return "microsoft"
	case "apple-softwareupdate":
		return "apple"
	case "homebrew":
		return "third_party"
	case "chocolatey":
		return "third_party"
	case "winget":
		return "third_party"
	case "apt", "yum":
		return "linux"
	default:
		return "custom"
	}
}

func (h *Heartbeat) mapPatchProviderCategory(provider string) string {
	switch provider {
	case "windows-update", "apple-softwareupdate":
		return "system"
	case "homebrew", "chocolatey", "winget":
		return "application"
	case "apt", "yum":
		return "system"
	default:
		return "application"
	}
}

func extractVendor(provider, packageID string) string {
	if provider != "winget" {
		return ""
	}
	if i := strings.Index(packageID, "."); i > 0 {
		return packageID[:i]
	}
	return ""
}

func (h *Heartbeat) mapPatchSeverity(severity string) string {
	switch severity {
	case "critical", "important", "moderate", "low":
		return severity
	default:
		return "unknown"
	}
}

func (h *Heartbeat) sendConnectionsInventory() {
	connections, err := collectors.Guard("connections", h.connectionsCol.Collect)
	if err != nil {
		log.Error("failed to collect connections", "error", err.Error())
		return
	}

	if len(connections) == 0 {
		log.Debug("no active connections found")
		return
	}

	items := make([]map[string]any, len(connections))
	for i, conn := range connections {
		items[i] = map[string]any{
			"protocol":    conn.Protocol,
			"localAddr":   conn.LocalAddr,
			"localPort":   conn.LocalPort,
			"remoteAddr":  conn.RemoteAddr,
			"remotePort":  conn.RemotePort,
			"state":       conn.State,
			"pid":         conn.Pid,
			"processName": conn.ProcessName,
		}
	}

	h.sendInventoryData("connections", map[string]any{"connections": items}, fmt.Sprintf("connections (%d active)", len(connections)))
}

// eventLogsSubmissionError preserves a rejected upload's HTTP status so only
// permanent client rejections count toward the poison-batch guard.
type eventLogsSubmissionError struct{ status int }

func (e *eventLogsSubmissionError) Error() string {
	return fmt.Sprintf("inventory send failed for event logs: status %d", e.status)
}

func eventLogPassOutcome(err error) collectors.EventLogPassOutcome {
	if err == nil {
		return collectors.EventLogPassSent
	}
	var submission *eventLogsSubmissionError
	if errors.As(err, &submission) && submission.status >= http.StatusBadRequest && submission.status < http.StatusInternalServerError &&
		submission.status != http.StatusRequestTimeout && submission.status != http.StatusTooManyRequests {
		return collectors.EventLogPassRejected
	}
	return collectors.EventLogPassFailed
}

func (h *Heartbeat) sendEventLogs() {
	if !h.eventLogSendInFlight.CompareAndSwap(false, true) {
		log.Debug("event log upload already in flight; skipping this tick")
		return
	}
	defer h.eventLogSendInFlight.Store(false)
	if !h.loopReady("PUT", h.agentRouteURL("eventlogs")) {
		return // Avoid collecting while this upload route is deferred.
	}
	events, err := collectors.Guard("eventLogs", h.eventLogCol.Collect)
	if err != nil {
		log.Error("failed to collect event logs", "error", err.Error())
		return
	}

	if len(events) == 0 {
		h.eventLogCol.CompletePass(collectors.EventLogPassSent)
		return
	}

	err = h.sendInventoryData("eventlogs", map[string]any{"events": events}, fmt.Sprintf("event logs (%d events)", len(events)))
	if errors.Is(err, ErrDeferred) {
		return
	}
	h.eventLogCol.CompletePass(eventLogPassOutcome(err))
}

// sendSecurityStatus uploads security posture. The 5-minute tick passes
// fresh=false (slow Windows probes served from cache, #9267); an explicit
// technician request (Refresh Inventory) passes fresh=true.
func (h *Heartbeat) sendSecurityStatus(fresh bool) {
	collect := security.CollectStatus
	if fresh {
		collect = security.CollectStatusFresh
	}
	status, err := collect(h.config)
	if err != nil {
		log.Warn("security status collection warning", "error", err.Error())
	}

	h.sendInventoryData("security/status", status, "security status")
}

// sendRecoveryKeys escrows the device's BitLocker recovery keys. Runs on the
// security tick but only transmits when the key set changed (fingerprint
// gate) — recovery keys should not transit the wire every 5 minutes — and only
// re-reads the protectors every recoveryKeyCollectInterval (#9267). Drains
// rotation results whose upload previously failed on every tick.
func (h *Heartbeat) sendRecoveryKeys() {
	if !h.loopReady("PUT", h.agentRouteURL("security/recovery-keys")) {
		return // before the pop: parked keys stay parked, no false key-loss ERROR
	}
	h.mu.Lock()
	pending := h.pendingRecoveryKeys
	h.pendingRecoveryKeys = nil
	h.mu.Unlock()
	if len(pending) > 0 {
		if err := h.pushRecoveryKeys("rotation", pending); err != nil {
			h.mu.Lock()
			h.pendingRecoveryKeys = append(pending, h.pendingRecoveryKeys...)
			h.mu.Unlock()
			// Re-park failed: these rotated keys are still unescrowed and remain
			// in memory only (lost on restart). Escalate above the generic
			// inventory WARN so the risk is greppable; no key material logged.
			log.Error("parked recovery key escrow retry failed — keys remain in memory only and will be LOST on agent restart",
				"count", len(pending), "error", err.Error())
		}
	}

	now := time.Now()
	h.mu.Lock()
	due := h.lastRecoveryKeysCollect.IsZero() || now.Sub(h.lastRecoveryKeysCollect) >= recoveryKeyCollectInterval
	if due {
		// Stamped before the read so a failing read (no BitLocker module,
		// PowerShell timeout) is retried after the interval, not every tick.
		h.lastRecoveryKeysCollect = now
	}
	h.mu.Unlock()
	if !due {
		return
	}

	keys, err := collectRecoveryKeys()
	if errors.Is(err, security.ErrBitLockerUnavailable) {
		// No BitLocker on this host (#10902): nothing to escrow, and not a
		// failure. The security package logged it at debug and re-detects on
		// its own TTL; keep the full interval and stay quiet.
		return
	}
	if err != nil {
		// Retry sooner than the full interval: the common transient cause is a
		// PowerShell cold start after boot hitting its timeout, and a newly
		// BitLocker-enabled volume should not wait half an hour for escrow.
		h.mu.Lock()
		h.lastRecoveryKeysCollect = now.Add(recoveryKeyErrorRetry - recoveryKeyCollectInterval)
		h.mu.Unlock()
		log.Warn("recovery key collection failed", "error", err.Error())
		return
	}
	fp := security.FingerprintRecoveryKeys(keys)
	h.mu.Lock()
	last := h.lastRecoveryKeysFP
	h.mu.Unlock()
	if fp == last {
		return
	}
	if err := h.pushRecoveryKeys("snapshot", keys); err != nil {
		// Not escrowed: re-read and retry after recoveryKeyErrorRetry rather
		// than the full interval. Not on the very next tick — a server outage
		// or a persistent rejection would otherwise put the PowerShell read
		// back on every 5-minute tick fleet-wide.
		h.mu.Lock()
		h.lastRecoveryKeysCollect = now.Add(recoveryKeyErrorRetry - recoveryKeyCollectInterval)
		h.mu.Unlock()
		return
	}
	h.mu.Lock()
	h.lastRecoveryKeysFP = fp
	h.mu.Unlock()
}

// pushRecoveryKeys uploads keys for escrow. Key material is never logged —
// sendInventoryData logs only the label.
func (h *Heartbeat) pushRecoveryKeys(source string, keys []security.RecoveryKey) error {
	if keys == nil {
		keys = []security.RecoveryKey{} // marshal as [], not null (zod rejects null)
	}
	payload := map[string]any{"source": source, "keys": keys}
	return h.sendInventoryData("security/recovery-keys", payload, fmt.Sprintf("recovery keys (%s, %d)", source, len(keys)))
}

func (h *Heartbeat) sendManagementPosture() {
	posture := mgmtdetect.CollectPosture()
	total := 0
	for _, dets := range posture.Categories {
		total += len(dets)
	}
	h.sendInventoryData("management/posture", posture, fmt.Sprintf("management posture (%d detections)", total))
}

func (h *Heartbeat) sendSessionInventory() {
	if h.sessionCol == nil {
		return
	}

	sessions, err := collectors.Guard("sessions", h.sessionCol.Collect)
	if err != nil {
		log.Warn("failed to collect sessions", "error", err.Error())
		return
	}
	// Draining removes the events from the collector, so from here until the
	// server confirms receipt this goroutine is their only copy — a discarded
	// send error would lose them permanently (#3529).
	events := h.sessionCol.DrainEvents(256)
	if events == nil {
		events = []collectors.UserSessionEvent{}
	}

	payload := map[string]any{
		"sessions":    sessions,
		"events":      events,
		"collectedAt": time.Now().UTC(),
	}
	sendErr := h.sendInventoryData("sessions", payload, fmt.Sprintf("sessions (%d active, %d events)", len(sessions), len(events)))
	if sendErr != nil && len(events) > 0 {
		h.sessionCol.RequeueEvents(events)
		log.Warn("session events requeued after failed upload",
			"events", len(events),
			"error", sendErr.Error())
	}
}

func (h *Heartbeat) sendBootPerformance(metrics *collectors.BootPerformanceMetrics) {
	body, err := json.Marshal(metrics)
	if err != nil {
		log.Error("failed to marshal boot performance", "error", err.Error())
		return
	}
	url := fmt.Sprintf("%s/api/v1/agents/%s/boot-performance", h.serverURL(), h.config.AgentID)
	if !h.loopReady("POST", url) {
		return
	}
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	resp, err := httputil.Do(ctx, h.httpClient(), "POST", url, body, headers, h.retryCfg)
	if err != nil {
		h.noteLoopAnswer("POST", url, err)
		log.Error("failed to send boot performance", "error", err.Error())
		return
	}
	defer resp.Body.Close()
	if h.noteParkedRefusal(resp) {
		log.Debug("boot performance refused: device awaiting assignment")
	} else if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		log.Warn("boot performance upload returned non-success",
			"status", resp.StatusCode,
			"body", string(errBody))
	} else {
		log.Info("boot performance uploaded successfully")
	}
}

// sendReliabilityMetrics collects and uploads reliability metrics. On a
// confirmed 2xx it persists sentAt as the last-send time so the 24h cadence
// survives restarts (#1906); on any failure the persisted gate is left stale
// so the next restart retries.
func (h *Heartbeat) sendReliabilityMetrics(sentAt time.Time) {
	// Launched as a bare goroutine; without this a panic takes down the process.
	defer observability.Recoverer("heartbeat.reliabilityMetrics")

	if h.reliabilityCol == nil {
		return
	}
	if !h.loopReady("POST", h.agentRouteURL("reliability")) {
		return // persisted 24 h gate stays stale, as on a failed send
	}

	metrics, err := collectors.Guard("reliability", h.reliabilityCol.Collect)
	if err != nil {
		log.Error("failed to collect reliability metrics", "error", err.Error())
		return
	}

	body, err := json.Marshal(metrics)
	if err != nil {
		log.Error("failed to marshal reliability metrics", "error", err.Error())
		return
	}

	url := fmt.Sprintf("%s/api/v1/agents/%s/reliability", h.serverURL(), h.config.AgentID)
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	resp, err := httputil.Do(ctx, h.httpClient(), "POST", url, body, headers, h.retryCfg)
	if err != nil {
		h.noteLoopAnswer("POST", url, err)
		log.Error("failed to send reliability metrics", "error", err.Error())
		return
	}
	defer resp.Body.Close()

	if h.noteParkedRefusal(resp) {
		log.Debug("reliability metrics refused: device awaiting assignment")
		return
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		log.Warn("reliability metrics upload returned non-success",
			"status", resp.StatusCode,
			"body", string(errBody))
		return
	}

	// Confirmed success — advance the persisted 24h gate (#1906).
	h.persistReliabilitySent(sentAt)

	log.Info("reliability metrics uploaded successfully",
		"crashes", len(metrics.CrashEvents),
		"hangs", len(metrics.AppHangs),
		"serviceFailures", len(metrics.ServiceFailures),
		"hardwareErrors", len(metrics.HardwareErrors))
}

// heartbeatWatchdogTimeoutNs is the duration (in nanoseconds) after which
// sendHeartbeatWithWatchdog dumps all goroutine stacks if the wrapped send
// has not returned. Stored as an int64 via sync/atomic so tests can override
// it from another goroutine without tripping -race. Tests may shorten it via
// setHeartbeatWatchdogTimeout().
//
// Production default is 90s. The watchdog times the WHOLE runHeartbeat() —
// metrics collection, the primary POST (one 30s-capped context around the
// retry loop), and once consecutive failures reach backupProbeThreshold
// (with a backup URL configured) a second full backup-probe POST (another
// 30s cap) — so a routine slow/flapping uplink legitimately takes up to
// ~60-65s. The watchdog exists to catch indefinite broker-mutex starvation
// (#387), which blows past any finite bound, so 90s keeps the diagnostic
// while never firing on a merely degraded link (#2386: a 15s timeout fired
// on every heartbeat for days on a slow macOS uplink).
var heartbeatWatchdogTimeoutNs atomic.Int64

// heartbeatWatchdogDumpIntervalNs rate-limits the expensive part of a
// watchdog fire (stop-the-world runtime.Stack over all goroutines + a multi-KB
// WARN log the shipper uploads): at most one goroutine dump per interval,
// across invocations. Fires inside the interval log a cheap one-line WARN
// with a suppressed counter instead. Atomic so tests can shrink it.
var heartbeatWatchdogDumpIntervalNs atomic.Int64

// heartbeatWatchdogLastDumpNs is the unix-nano timestamp of the last emitted
// goroutine dump (0 = never). heartbeatWatchdogSuppressedDumps counts fires
// whose dump was rate-limited since the last emitted dump.
var (
	heartbeatWatchdogLastDumpNs      atomic.Int64
	heartbeatWatchdogSuppressedDumps atomic.Int64
)

// heartbeatWatchdogMaxDumpBytes caps the raw goroutine dump put in the WARN
// log's `goroutines` field. The API's log endpoint rejects any entry whose
// stringified `fields` object exceeds 32,000 chars — and one oversized entry
// 400s the WHOLE shipped batch (#2386). Typical dumps inflate only a few
// percent under JSON escaping (one \n + one \t per frame line), but the cap
// is sized for the ~2x worst case where every char escapes to two
// (TestWatchdogDumpFitsAPIFieldsLimit models this): 12KB*2 leaves headroom
// under the ceiling. Pathological dumps heavy in <>& (six-byte \u00XX
// escapes) are backstopped by the shipper's capFields, which replaces
// oversized fields with a marker rather than burning the batch.
const heartbeatWatchdogMaxDumpBytes = 12 * 1024

func init() {
	heartbeatWatchdogTimeoutNs.Store(int64(90 * time.Second))
	heartbeatWatchdogDumpIntervalNs.Store(int64(10 * time.Minute))
}

// heartbeatWatchdogTimeout returns the current watchdog timeout as a duration.
func heartbeatWatchdogTimeout() time.Duration {
	return time.Duration(heartbeatWatchdogTimeoutNs.Load())
}

// setHeartbeatWatchdogTimeout overrides the watchdog timeout and returns the
// previous value. Intended for tests — production code should leave the
// default alone.
func setHeartbeatWatchdogTimeout(d time.Duration) time.Duration {
	return time.Duration(heartbeatWatchdogTimeoutNs.Swap(int64(d)))
}

// heartbeatWatchdogDumpInterval returns the current minimum interval between
// emitted goroutine dumps.
func heartbeatWatchdogDumpInterval() time.Duration {
	return time.Duration(heartbeatWatchdogDumpIntervalNs.Load())
}

// setHeartbeatWatchdogDumpInterval overrides the dump rate-limit interval and
// returns the previous value. Intended for tests.
func setHeartbeatWatchdogDumpInterval(d time.Duration) time.Duration {
	return time.Duration(heartbeatWatchdogDumpIntervalNs.Swap(int64(d)))
}

// resetHeartbeatWatchdogDumpState clears the cross-invocation rate-limit
// state (last-dump timestamp + suppressed counter). Intended for tests.
func resetHeartbeatWatchdogDumpState() {
	heartbeatWatchdogLastDumpNs.Store(0)
	heartbeatWatchdogSuppressedDumps.Store(0)
}

// heartbeatWatchdogStartHook and heartbeatWatchdogFinishHook, when non-nil,
// are invoked by the watchdog goroutine immediately before it enters its
// `select` and immediately after that select resolves, respectively. They
// are synchronization points for tests that need to know precisely when the
// watchdog goroutine has been scheduled and started racing `done` against
// the timer, and when it has finished — instead of inferring either from a
// wall-clock sleep (#6645: under a loaded CI runner, the watchdog goroutine
// itself can be starved of scheduling for longer than a test's fixed sleep,
// making sleep-based "surely it's running/done by now" assumptions flaky).
// Both are nil in production and never allocate/branch in the hot path
// beyond a single atomic load.
var (
	heartbeatWatchdogStartHook  atomic.Pointer[func()]
	heartbeatWatchdogFinishHook atomic.Pointer[func()]
)

// setHeartbeatWatchdogStartHook installs a start hook and returns a restore
// func that puts back whatever was previously installed. Intended for tests.
func setHeartbeatWatchdogStartHook(fn func()) (restore func()) {
	var p *func()
	if fn != nil {
		p = &fn
	}
	prev := heartbeatWatchdogStartHook.Swap(p)
	return func() { heartbeatWatchdogStartHook.Store(prev) }
}

// setHeartbeatWatchdogFinishHook installs a finish hook and returns a
// restore func that puts back whatever was previously installed. Intended
// for tests.
func setHeartbeatWatchdogFinishHook(fn func()) (restore func()) {
	var p *func()
	if fn != nil {
		p = &fn
	}
	prev := heartbeatWatchdogFinishHook.Swap(p)
	return func() { heartbeatWatchdogFinishHook.Store(prev) }
}

// heartbeatWatchdogTryAcquireDump reports whether a goroutine dump may be
// emitted now, atomically claiming the slot if so. Safe for concurrent
// watchdog goroutines (overlapping invocations race for one slot).
//
// The slot is consumed even if the resulting WARN entry is later dropped by
// a full shipper buffer — acceptable because the dump still reaches the
// local log via the base handler, and when the buffer is full (network
// dead) nothing would ship anyway.
func heartbeatWatchdogTryAcquireDump(now time.Time, interval time.Duration) bool {
	for {
		last := heartbeatWatchdogLastDumpNs.Load()
		if last != 0 && now.UnixNano()-last < int64(interval) {
			return false
		}
		if heartbeatWatchdogLastDumpNs.CompareAndSwap(last, now.UnixNano()) {
			return true
		}
	}
}

// truncateGoroutineDump caps a runtime.Stack dump at max bytes, cutting at a
// goroutine boundary when possible so the tail isn't a half-printed frame.
func truncateGoroutineDump(dump string, max int) string {
	if len(dump) <= max {
		return dump
	}
	total := len(dump)
	cut := dump[:max]
	if i := strings.LastIndex(cut, "\n\ngoroutine "); i > 0 {
		cut = cut[:i]
	}
	return cut + fmt.Sprintf("\n... [truncated, %d of %d bytes]", len(cut), total)
}

// sendHeartbeatFn is the function invoked inside sendHeartbeatWithWatchdog.
// Tests may replace it via the sendHeartbeatFn field on *Heartbeat to inject
// a blocking/fast implementation without spawning a real HTTP client.
// In production it's always h.sendHeartbeat.
func (h *Heartbeat) runHeartbeat() {
	if fn := h.sendHeartbeatFn; fn != nil {
		fn()
		return
	}
	h.sendHeartbeat()
}

// controlPlaneComponentName is the health component carrying the control
// plane's ECH / network-filter state (#8869).
const controlPlaneComponentName = "control_plane"

// filterSignatureCurrent reports whether st's filter signature is newer than
// its last plain success. A plain handshake after the signature means the host
// is reachable, so the signature is stale.
func filterSignatureCurrent(st ech.HostStatus) bool {
	return !st.FilterSignatureSeenAt.IsZero() && st.FilterSignatureSeenAt.After(st.LastPlainSuccessAt)
}

// controlPlaneComponent maps a host's ECH state to the control_plane health
// component. Row order matters: ECH active with ECH switched off (the live
// connection is still ECH, but the next reconnect dials plain), then ECH
// active while the host is in cooldown, then ECH active, then a current filter signature (newer than the last plain success)
// seen within the last 10 minutes, then cooldown.
func controlPlaneComponent(st ech.HostStatus) (status health.Status, message string) {
	switch {
	case st.ECHActive && st.Disabled == ech.DisabledByConfig:
		return health.Degraded, "encrypted client hello disabled by configuration; the next reconnect dials plain"
	case st.ECHActive && st.Disabled == ech.DisabledByServer:
		return health.Degraded, "encrypted client hello disabled by control plane; the next reconnect dials plain"
	case st.ECHActive && st.InCooldown:
		// ECH state is per host and shared by every client in the process:
		// another client exhausted ECH while this connection is still live,
		// so the next reconnect is stranded until the cooldown ends.
		return health.Degraded, "encrypted client hello unavailable; retrying later"
	case st.ECHActive:
		return health.Healthy, "reachable via encrypted client hello"
	case filterSignatureCurrent(st) && time.Since(st.FilterSignatureSeenAt) < 10*time.Minute:
		return health.Degraded, "control plane blocked by a network security filter (plaintext HTTP answered on the TLS port)"
	case st.InCooldown:
		return health.Degraded, "encrypted client hello unavailable; retrying later"
	default:
		return health.Healthy, ""
	}
}

// classifiedSendFailure is the heartbeat health component's message for a
// failed send (#8868): what answered in place of the control plane, when the
// error is positive evidence of an interceptor, else err.Error() unchanged.
// st is the dialer's status for the host; its evidence adds the filter's
// Location host when it is current and of the same class as err.
func classifiedSendFailure(err error, st ech.HostStatus) string {
	ev, ok := ech.ErrorEvidence(err, time.Time{})
	if !ok {
		return err.Error()
	}
	if cur := st.Evidence; !cur.IsZero() && cur.SeenAt.After(st.LastPlainSuccessAt) &&
		cur.Kind.PlaintextSignature() == ev.Kind.PlaintextSignature() {
		if ev.Kind == ech.BlockPlaintextUnknown || cur.Kind == ev.Kind {
			ev = cur
		}
	}
	switch ev.Kind {
	case ech.BlockCaptivePortal:
		return "control plane held by a captive portal"
	case ech.BlockUntrustedCertificate:
		issuer := ev.CertIssuer
		if issuer == "" {
			issuer = "unknown"
		}
		return "control plane certificate not trusted (issuer: " + issuer + ")"
	default:
		detail := ev.LocationHost
		if detail == "" {
			detail = "no detail"
		}
		return "control plane blocked by a network security filter (" + detail + ")"
	}
}

// serverHost returns raw's hostname (no port), or "" when raw does not parse.
func serverHost(raw string) string {
	u, err := neturl.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

// observeControlPlane reads the shared ECH dialer's state for the primary
// control plane and records the control_plane health component, but only when
// (status, message) changed since the last beat.
func (h *Heartbeat) observeControlPlane() ech.HostStatus {
	primary := serverHost(h.serverURL())
	st := ech.Shared().Status(primary)
	// Primary first: the tracker keeps one active episode. An episode for a
	// host that is neither primary nor backup any more is closed first.
	backup := serverHost(h.backupServerURL())
	h.blocks.ForgetOtherHosts(primary, backup)
	h.blocks.Observe(primary, st)
	if backup != "" && backup != primary {
		h.blocks.Observe(backup, ech.Shared().Status(backup))
	}
	status, message := controlPlaneComponent(st)
	h.mu.Lock()
	changed := status != h.lastControlPlaneStatus || message != h.lastControlPlaneMessage
	if changed {
		h.lastControlPlaneStatus = status
		h.lastControlPlaneMessage = message
	}
	h.mu.Unlock()
	if changed && h.healthMon != nil {
		h.healthMon.Update(controlPlaneComponentName, status, message)
	}
	return st
}

// setECHStatus copies st into the payload's echActive/filterSignatureSeenAt
// fields. filterSignatureSeenAt is omitted when no signature was seen or a
// plain handshake succeeded since (the signature is stale).
func (p *HeartbeatPayload) setECHStatus(st ech.HostStatus) {
	p.ECHActive = st.ECHActive
	if filterSignatureCurrent(st) {
		p.FilterSignatureSeenAt = st.FilterSignatureSeenAt.UTC().Format(time.RFC3339)
	}
}

func (h *Heartbeat) serverURL() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.config.ServerURL
}

// backupServerURL returns the current backup control-plane URL, mirroring
// serverURL's locking. Updater construction sites pass this (as the plain-
// string updater.Config.BackupServerURL, not a re-resolving provider — see
// that field's doc) so netpolicy's ControlPlaneOrigins includes the backup
// control plane alongside the primary; omitting it silently rejects
// cleartext/private-address downloads from the backup after a failover.
func (h *Heartbeat) backupServerURL() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.config.BackupServerURL
}

// requireManifestSigningKeyID reads the manifest key-ID enforcement flag under
// h.mu. Wave 6 deviation D4 made this field mutable at runtime — the control
// plane can push require_manifest_signing_key_id through configUpdate, and
// applyRequireManifestSigningKeyIDConfig writes it while holding h.mu. Every
// reader therefore has to take the same lock: the updater-construction sites
// run on update and command goroutines, so touching h.config directly there is
// a data race under the Go memory model (and `go test -race` is the gate this
// repo enforces). Same shape, same reason, as backupServerURL above.
func (h *Heartbeat) requireManifestSigningKeyID() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.config.RequireManifestSigningKeyID
}

// pinnedManifestPubKeys reads the pinned manifest trust-key set under h.mu.
// Wave 6 also made this field mutable at runtime: applyManifestKeyDelegations
// and the manifest-trust-pin path in processHeartbeatResponse both replace it
// in-memory (after config.Reload()) on the heartbeat-response goroutine, while
// the same five updater-construction sites as requireManifestSigningKeyID
// read it to build an updater.Config. Unlike a bool, a slice header read
// without synchronization can observe a torn (len, cap, ptr) triple against a
// concurrent write — a genuine data race, not just a stale-value nuisance.
// Same shape, same reason, as requireManifestSigningKeyID above.
func (h *Heartbeat) pinnedManifestPubKeys() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.config.PinnedManifestPubKeys
}

// autoUpdate reads the auto-update gate under h.mu. This is the FOURTH
// runtime-mutable field on h.config (after backupServerURL,
// requireManifestSigningKeyID and pinnedManifestPubKeys) and it gates every
// server-directed binary swap, so an unsynchronized read is both a data race
// and a security-relevant one.
//
// The writers are all off the heartbeat goroutine: handleSetAutoUpdate (command
// worker pool), applyDevUpdateAutoUpdatePolicy (same pool) and doUpgrade's
// read-only-filesystem branch (the upgrade goroutine). The readers are
// processHeartbeatResponse's upgrade branch and handleWatchdogUpgrade — and
// processHeartbeatResponse SPAWNS the watchdog-upgrade goroutine and SUBMITS
// pool commands from the same response, so the interleaving is one heartbeat
// wide, not a rare startup window.
func (h *Heartbeat) autoUpdate() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.config.AutoUpdate
}

// setAutoUpdate writes the auto-update gate under h.mu. In-memory only: every
// caller that wants the change to survive a restart also calls
// config.SetAndPersist (which has its own lock — see config.persistMu).
func (h *Heartbeat) setAutoUpdate(enabled bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.config.AutoUpdate = enabled
}

// manifestDelegationEpoch reads the highest-adopted signed-key-delegation
// epoch under h.mu, mirroring pinnedManifestPubKeys above.
// applyManifestKeyDelegations writes it on the heartbeat-response goroutine
// after config.Reload(); any future reader must take the same lock rather
// than touching h.config directly.
func (h *Heartbeat) manifestDelegationEpoch() uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.config.ManifestDelegationEpoch
}

// BackupServerURL is the exported form of backupServerURL, passed to
// long-lived callers (e.g. the helper.Manager) as a provider so they
// re-resolve it on every download instead of pinning a startup snapshot.
func (h *Heartbeat) BackupServerURL() string {
	return h.backupServerURL()
}

// ServerURL returns the current server base URL, reflecting any
// backup-server-URL promotion (#2323). Long-lived client loops (UniFi
// telemetry, workspace indexing) must read the URL through this getter on
// every request instead of copying cfg.ServerURL once at startup — a copied
// string keeps pointing at a dead primary after failover (#2423).
func (h *Heartbeat) ServerURL() string {
	return h.serverURL()
}

func (h *Heartbeat) monitoringResultsURL() string {
	return fmt.Sprintf("%s/api/v1/agents/%s/monitoring-results", h.serverURL(), h.config.AgentID)
}

func (h *Heartbeat) resetHeartbeatFailures() {
	h.mu.Lock()
	recovered := h.hbConsecutiveFailures > 0
	h.hbConsecutiveFailures = 0
	h.mu.Unlock()
	if recovered && h.principalTokens != nil {
		h.principalTokens.serverAnswersAgain()
	}
}

// recordHeartbeatFailure advances the consecutive-failure counter and, past
// the threshold, probes the backup URL with a full authenticated heartbeat.
// A successful response from the backup is the validate-before-persist gate:
// only then do we promote-and-swap. A failed probe persists nothing; we
// re-probe every subsequent failed cycle.
func (h *Heartbeat) recordHeartbeatFailure(payload *HeartbeatPayload) {
	h.mu.Lock()
	h.hbConsecutiveFailures++
	failures := h.hbConsecutiveFailures
	backup := h.config.BackupServerURL
	h.mu.Unlock()

	if failures < backupProbeThreshold || backup == "" {
		return
	}
	log.Warn("primary server unreachable, probing backup", "failures", failures, "backupServerUrl", backup)
	response, ok := h.doHeartbeatPost(backup, payload)
	if !ok {
		return
	}
	// Promote BEFORE processing the response: its directives (commands,
	// upgrades, token/cert rotation) must run against the control plane that
	// issued them, and their result/rotation requests read h.serverURL().
	// Promotion is synchronous (in-memory swap + single-write persist), so by
	// the time any directive runs, the probed URL is current everywhere.
	h.promoteBackupServerURL(backup)
	h.resetHeartbeatFailures()
	// Drop the probe response's own backup_server_url directive: promotion
	// just installed the old primary as the rollback backup, and letting the
	// probe clear/replace it one cycle earlier than the next regular
	// heartbeat buys nothing while costing the rollback if this promotion
	// turns out to be a false positive.
	delete(response.ConfigUpdate, "backup_server_url")
	delete(response.ConfigUpdate, "backupServerUrl")
	h.processHeartbeatResponse(response)
}

// promoteBackupServerURL swaps probedURL — the backup that just answered a
// fully authenticated heartbeat — to primary in the shared in-memory config
// and persists both sides of the swap. The old primary remains the backup so
// the same probe logic can roll back a false-positive promotion.
//
// probedURL is a parameter, NOT re-read from config: the probe response's
// own configUpdate is applied inside postHeartbeat and may have already
// rewritten or cleared BackupServerURL (the API sends the key on every
// heartbeat — a backup instance with the env var unset pushes a clear).
// Only the URL that actually passed the probe may be promoted; re-reading
// config here bricked stragglers with server_url="" during migrations.
func (h *Heartbeat) promoteBackupServerURL(probedURL string) {
	if probedURL == "" {
		log.Error("refusing to promote empty backup server URL")
		return
	}
	// Defense-in-depth: Task 4 already gated ingestion of backup_server_url,
	// so probedURL should only ever be a previously-allowlisted value. This
	// guards against a torn-persist or a backup that predates the hosted
	// flip. Gated on Strict() (not Enforced()) so an existing-fleet gap
	// build keeps promoting normally — only a strict build refuses.
	if hostpolicy.Strict() {
		if err := hostpolicy.AllowedURL(probedURL); err != nil {
			log.Warn("refusing failover promotion to non-allowlisted host",
				"host", probedURL, "error", err.Error())
			return
		}
	}
	h.mu.Lock()
	oldPrimary := h.config.ServerURL
	newPrimary := probedURL
	h.config.ServerURL = newPrimary
	h.config.BackupServerURL = oldPrimary
	h.mu.Unlock()

	if h.wsClient != nil {
		h.wsClient.SetServerURL(newPrimary)
	}

	if err := config.SetAllAndPersist(map[string]any{
		"server_url":        newPrimary,
		"backup_server_url": oldPrimary,
	}); err != nil {
		log.Error("failed to persist promoted server URL swap", "error", err.Error())
	}
	log.Warn("PROMOTED backup server URL to primary",
		"newServerUrl", newPrimary, "rollbackBackupUrl", oldPrimary)
}

// sendHeartbeatWithWatchdog wraps sendHeartbeat with a watchdog that dumps all
// goroutine stacks if the call blocks longer than heartbeatWatchdogTimeout.
// This instruments the heartbeat starvation symptom described in issue #387:
// the heartbeat loop can block indefinitely waiting on broker mutex reads
// while the reconnect storm holds write locks.
//
// `done` is closed via defer so that a panic in sendHeartbeat still cancels
// the watchdog instead of letting it fire a misleading "exceeded" warning.
func (h *Heartbeat) sendHeartbeatWithWatchdog() {
	start := time.Now()
	// Snapshot the current timeout into a local so any test that overrides
	// heartbeatWatchdogTimeoutNs after this call returns cannot race with
	// the watchdog goroutine.
	timeout := heartbeatWatchdogTimeout()
	done := make(chan struct{})
	defer close(done)

	go func() {
		if hook := heartbeatWatchdogStartHook.Load(); hook != nil {
			(*hook)()
		}
		if hook := heartbeatWatchdogFinishHook.Load(); hook != nil {
			defer (*hook)()
		}
		// The select fires at most once per invocation, so sync.Once is
		// unnecessary — a plain select is sufficient.
		select {
		case <-done:
			// Normal return — watchdog cancelled.
		case <-time.After(timeout):
			elapsedMs := time.Since(start).Milliseconds()
			if !heartbeatWatchdogTryAcquireDump(time.Now(), heartbeatWatchdogDumpInterval()) {
				// Rate-limited: skip the stop-the-world stack dump and the
				// multi-KB log entry; note the fire cheaply instead.
				suppressed := heartbeatWatchdogSuppressedDumps.Add(1)
				log.Warn("heartbeat send exceeded watchdog timeout (goroutine dump rate-limited)",
					"elapsed_ms", elapsedMs,
					"timeout_ms", timeout.Milliseconds(),
					"suppressed_dumps", suppressed)
				return
			}
			suppressed := heartbeatWatchdogSuppressedDumps.Swap(0)
			buf := make([]byte, 1<<20) // 1 MiB stack buffer
			n := runtime.Stack(buf, true)
			dump := truncateGoroutineDump(string(buf[:n]), heartbeatWatchdogMaxDumpBytes)
			log.Warn("heartbeat send exceeded watchdog timeout — dumping goroutine stacks",
				"elapsed_ms", elapsedMs,
				"timeout_ms", timeout.Milliseconds(),
				"goroutine_count", runtime.NumGoroutine(),
				"suppressed_dumps_since_last", suppressed,
				"goroutines", dump)
		}
	}()

	h.runHeartbeat()

	log.Debug("heartbeat sent", "duration_ms", time.Since(start).Milliseconds())
}

// headlessCache is the memoized result of a Linux headless probe.
type headlessCache struct {
	headless bool
	at       time.Time
}

// currentHeadless reports whether the device currently lacks an attachable
// graphical session, for the outgoing heartbeat payload ONLY. On non-Linux it
// returns the boot-time flag. On Linux it is resolver-backed (cached ≤30s) so
// xrdp session churn is reflected without an agent restart. It never mutates
// h.isHeadless — that flag is read unsynchronized by pool-worker goroutines and
// also drives helper stop-routing, so flipping it would both race and misroute.
// The probe result is stored in an atomic so heartbeat and command-handler
// goroutines never race on a plain bool.
func (h *Heartbeat) currentHeadless() bool {
	if runtime.GOOS != "linux" {
		return h.isHeadless
	}
	now := time.Now()
	if cached := h.headlessCachedAt.Load(); cached != nil {
		if c, ok := cached.(headlessCache); ok && now.Sub(c.at) < 30*time.Second {
			return c.headless
		}
	}
	_, err := x11.SelectX11Target()
	headless := err != nil
	h.headlessCachedAt.Store(headlessCache{headless: headless, at: now})
	return headless
}

// beatSkipReason reports why this process must not heartbeat now, or "" when
// it should. A beat is also what delivers queued commands, so a process that
// is about to be replaced skips it and leaves them queued for its successor.
func (h *Heartbeat) beatSkipReason() string {
	// After a successful self-update, the old process continues running until
	// the service manager kills it. Don't send heartbeats with stale version info.
	if h.upgradeInProgress.Load() {
		return "upgrade in progress"
	}
	// #8382 — a restart for a new identity waits only for what is already
	// running; see identityIntakePauseMax.
	if h.identityIntakePaused() {
		return "restarting to apply a server-assigned identity"
	}
	// #8318 — the identity on disk is the reattached one; the credentials in
	// memory are the retired source's.
	if h.rebindOwnsIdentity() {
		return "restarting to apply a reattached identity"
	}
	return ""
}

func (h *Heartbeat) sendHeartbeat() {
	if reason := h.beatSkipReason(); reason != "" {
		log.Debug("skipping heartbeat", "reason", reason)
		return
	}

	metrics, err := collectors.Guard("metrics", h.metricsCol.Collect)
	metricsAvailable := true
	if err != nil {
		log.Error("failed to collect metrics", "error", err.Error())
		h.healthMon.Update("metrics", health.Degraded, err.Error())
		metricsAvailable = false
	} else {
		h.healthMon.Update("metrics", health.Healthy, "")
	}

	status := "ok"
	if metricsAvailable && (metrics.CPUPercent > 90 || metrics.RAMPercent > 90 || metrics.DiskPercent > 90) {
		status = "warning"
	}

	// Refresh cached system info every 10 minutes to pick up hostname/OS changes
	h.mu.Lock()
	if time.Since(h.lastSysInfoRefresh) > 10*time.Minute {
		if freshInfo, infoErr := h.hardwareCol.CollectSystemInfo(); infoErr == nil {
			h.cachedSysInfo = freshInfo
			h.lastSysInfoRefresh = time.Now()
		}
	}
	sysInfo := h.cachedSysInfo
	deviceRole := h.cachedDeviceRole
	isVirtual := h.cachedIsVirtual
	virtPlatform := h.cachedVirtPlatform
	virtComputed := h.cachedVirtComputed
	h.mu.Unlock()

	if runtime.GOOS == "darwin" {
		updateRelocationFDAHealth(h.healthMon, defaultRelocationFDAProbe())
	}

	// Before the snapshot so this beat's control_plane and server_connection
	// components are current.
	echStatus := h.observeControlPlane()
	h.observeServerConnection()

	healthSnapshot := h.healthMon.Snapshot(health.SnapshotMetadata{
		DeviceID:         h.config.DeviceID,
		AgentVersion:     h.agentVersion,
		MetricsAvailable: &metricsAvailable,
		ObservedAt:       time.Now().UTC(),
	})
	payload := HeartbeatPayload{
		Status:        status,
		AgentVersion:  h.agentVersion,
		HelperVersion: h.helperMgr.InstalledVersion(),
		// Observed by the previous heartbeat's Apply (#6925).
		HelperInstallIssue: h.helperMgr.InstallIssue(),
		WatchdogVersion:    h.installedWatchdogVersion(),
		WatchdogInstall:    h.watchdogInstallReport(),
		BackupVersion:      h.installedBackupVersion(),
		HealthStatus:       &healthSnapshot,
		DeviceRole:         deviceRole,
		IsHeadless:         h.currentHeadless(),
		// Wave 6 Task 4 — this build enforces internal/netpolicy (Tasks 1-3),
		// so it always declares version 1. Unconditional (not gated on any
		// runtime check): the enforcement is compiled in, not a runtime
		// toggle.
		SecurityCapabilities: h.securityCapabilitiesForBeat(),
		Containment:          h.containmentReport(),
		ReportedIdentity:     h.reportIdentityForBeat(),
		// #8382 — why the last identity assertion was refused, once.
		IdentityAssertionRejection: h.identityRejectionForBeat(),
	}
	// Read from the installed helper at startup and again after any helper
	// install (invalidateBackupVersionCache); unknown while the probe gets
	// no answer.
	payload.setBackupProtocols(h.backupProtocols())
	payload.setECHStatus(echStatus)
	payload.SecurityCapabilities.PamLifetimeProtocolVersion = h.pamLifetimeProtocolVersion()
	pamReconciliation := h.pamReconciliationStatus()
	payload.SecurityCapabilities.PamReconciliation = &pamReconciliation
	if componentVersions, complete := h.rollbackComponentVersions(); complete {
		payload.RollbackComponentVersions = componentVersions
	}
	payload.RestartBitLockerEvents = restartBitLockerEvents()
	if h.rollbackController != nil {
		if observation, err := h.rollbackController.PendingObservation(); err != nil {
			log.Warn("failed to load pending rollback observation", "error", err.Error())
		} else {
			payload.RollbackObservation = observation
		}
	}
	// Hosted/self-host build-edition + migration-needed telemetry (Task 8).
	// Independent of hostpolicy.Strict() — see migrationSignal doc comment.
	// Checks the persisted backup as well as the primary so a hosted-gap
	// build with an allowlisted primary but a non-allowlisted backup still
	// surfaces the dashboard migration banner.
	payload.AgentEdition, payload.MigrationRequired = migrationSignal(h.ServerURL(), h.BackupServerURL())

	h.mu.Lock()
	if h.helperLifecycle != nil {
		payload.HelperLifecycleMode = h.helperLifecycle.Mode()
	}
	h.mu.Unlock()

	// Only report virtualization once background hardware collection has
	// actually classified it (#1387). Before then — or if hardware collection
	// failed — leave IsVirtual nil so the field is omitted and the server keeps
	// the value synchronous enrollment already established, rather than letting
	// a not-yet-determined zero value flip a real VM to "physical".
	if virtComputed {
		payload.IsVirtual = &isVirtual
		payload.VirtualizationPlatform = virtPlatform
	}

	// Include hostname/OS version so the server can detect changes
	if sysInfo != nil {
		payload.Hostname = sysInfo.Hostname
		payload.OSVersion = sysInfo.OSVersion
		payload.OSBuild = sysInfo.OSBuild
	}
	if metricsAvailable {
		payload.Metrics = metrics
	} else {
		payload.MetricsAvailable = &metricsAvailable
	}

	// Current power/battery state (#2142). Nil on platforms that can't report
	// it or when the query failed — omitempty then drops the field.
	payload.Battery = h.hardwareCol.CollectBattery()

	// Agent's own runtime memory gauges (#2389), plus worker-pool wedge
	// gauges (#2400) so in-flight/overdue commands are visible fleet-wide.
	payload.AgentRuntime = h.collectAgentRuntime(time.Now())

	// OneDrive helper state (Phase 2). Nil until a config has been applied on a
	// Windows box — omitempty then drops the field entirely.
	h.onedriveMu.Lock()
	payload.OneDriveDeviceState = h.onedriveState
	h.onedriveMu.Unlock()

	// Check for pending reboot
	pendingReboot, _ := patching.DetectPendingReboot()
	payload.PendingReboot = pendingReboot
	// Scheduled-restart snapshot (#3207 W5). nil here is not "skip it" — it
	// marshals to an explicit null, which is how the server learns a restart it
	// was told about is no longer happening.
	payload.RebootStatus = h.rebootStatusForHeartbeat()
	payload.RebootDropped = h.rebootDroppedForHeartbeat()
	if h.sessionCol != nil {
		payload.LastUser = h.sessionCol.LastUser()
	}
	payload.HelperCapabilities = h.callerHelperCapabilities()

	// Compute uptime from boot time
	if bootTime, err := host.BootTime(); err != nil {
		log.Warn("failed to read boot time for uptime calculation", "error", err.Error())
	} else if bootTime > 0 {
		payload.UptimeSeconds = time.Now().Unix() - int64(bootTime)
	}

	// Log-shipping health plus the legacy top-level droppedLogs (#8610).
	attachLogShipping(&payload)
	h.attachNetworkAttachments(&payload)

	h.attachNetworkContext(&payload)

	// Attach IP history update when assignments changed since last heartbeat.
	if ipUpdate, ipErr := h.collectIPHistory(); ipErr != nil {
		log.Error("failed to collect ip history", "error", ipErr.Error())
		h.healthMon.Update("ip_history", health.Degraded, ipErr.Error())
	} else {
		payload.IPHistoryUpdate = ipUpdate
	}

	// Include TCC permission status for macOS devices
	if runtime.GOOS == "darwin" && h.sessionBroker != nil {
		payload.TCCPermissions = h.tccStatusForHeartbeat()
		payload.DesktopAccess = h.computeDesktopAccess(sysInfo)
	} else if runtime.GOOS == "linux" {
		payload.DesktopAccess = h.computeDesktopAccess(sysInfo)
	}

	// Bare-metal recovery W04a: send until the server acks (see
	// processHeartbeatResponse, which clears it on RecoveryMarkerAck).
	payload.RecoveryMarker = h.recoveryMarker()

	if h.postHeartbeat(h.serverURL(), &payload) {
		h.resetHeartbeatFailures()
		return
	}
	h.recordHeartbeatFailure(&payload)
}

// postHeartbeat POSTs the payload to baseURL and, on an authenticated 2xx,
// processes the full response (configUpdate, commands, upgrades, rotation).
// The regular heartbeat path uses this; the backup PROBE path must NOT — it
// uses doHeartbeatPost + processHeartbeatResponse separately so promotion
// runs between validation and side effects (see recordHeartbeatFailure).
func (h *Heartbeat) postHeartbeat(baseURL string, payload *HeartbeatPayload) bool {
	response, ok := h.doHeartbeatPost(baseURL, payload)
	if !ok {
		return false
	}
	h.processHeartbeatResponse(response)
	return true
}

// HTTP and the socket can both deliver commands. Serialize only their first
// contact so the empty inventory is true when the server applies it. A new
// process cannot reattach to the previous helper. After either succeeds,
// omit the header even on reconnect: async work can outlive a socket.
func (h *Heartbeat) beginBackupStartup(ctx context.Context, headers http.Header) func(bool) {
	h.backupStartupOnce.Do(func() { h.backupStartupGate = make(chan struct{}, 1) })
	select {
	case h.backupStartupGate <- struct{}{}:
	case <-ctx.Done():
		return nil
	}
	if h.backupStartupSent || h.supportMode {
		<-h.backupStartupGate
		return func(bool) {}
	}
	headers.Set("X-Breeze-Backup-In-Flight", "[]")
	return func(connected bool) {
		h.backupStartupSent = connected
		<-h.backupStartupGate
	}
}

// doHeartbeatPost sends the heartbeat and validates the response up to and
// including the JSON decode — the authenticated-2xx gate — WITHOUT executing
// any of the response's directives. Side effects (commands, upgrades, token
// and cert rotation, configUpdate) live in processHeartbeatResponse: a backup
// probe must promote the probed URL first, so those directives run against
// the control plane that actually issued them.
func (h *Heartbeat) doHeartbeatPost(baseURL string, payload *HeartbeatPayload) (*HeartbeatResponse, bool) {
	payload.ServerURL = baseURL
	// A backup probe may reuse a payload. Recheck the installed build on every POST.
	caps := &payload.SecurityCapabilities
	caps.AssistPrincipalProtocolVersion = 0
	caps.AssistRevisionsProtocolVersion = 0
	if h.principalTokens != nil && h.principalTokens.capable() {
		caps.AssistPrincipalProtocolVersion = assistPrincipalProtocolCurrent
		caps.AssistRevisionsProtocolVersion = 1
	}
	// Fresh per POST: the backup probe reuses the primary's payload and must
	// carry the episode the primary's failure just started (#8868).
	sentBlock := h.blocks.Report()
	payload.ControlPlaneBlock = sentBlock
	body, err := json.Marshal(payload)
	if err != nil {
		log.Error("failed to marshal heartbeat", "error", err.Error())
		return nil, false
	}

	url := fmt.Sprintf("%s/api/v1/agents/%s/heartbeat", baseURL, h.config.AgentID)
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}
	session := h.heartbeatSession()
	if session != "" {
		headers.Set(websocket.AgentSessionHeader, session)
	}

	finishStartup := h.beginBackupStartup(context.Background(), headers)
	connected := false
	defer func() { finishStartup(connected) }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	host := serverHost(baseURL)
	resp, err := httputil.Do(ctx, h.httpClient(), "POST", url, body, headers, h.retryCfg)
	if err != nil {
		log.Error("failed to send heartbeat", "server", baseURL, "error", err.Error())
		// #8868: the dialer's evidence from this failure first (it carries
		// the filter's Location host), then the error itself (the proxy path
		// bypasses the dialer). Both feed one episode.
		st := ech.Shared().Status(host)
		h.blocks.Observe(host, st)
		h.blocks.ObserveRequestError(host, err)
		h.healthMon.Update("heartbeat", health.Unhealthy, classifiedSendFailure(err, st))
		// #8934: the server answered, it is just overloaded — the loop is
		// alive, and the watchdog must not restart it for that.
		if status, ok := serverOverloadAnswer(err); ok {
			h.noteServerUnavailableLiveness(status)
		}
		// #8868: a network filter is answering for the control plane. The
		// loop is alive and a restart cannot lift the filter (and would drop
		// the dialer's ECH mode), so hold the watchdog's restart: on this
		// failure's own signature, or on another error (an ECH attempt timing
		// out) while the host's plaintext episode is fresh. An untrusted
		// certificate never holds.
		if ech.IsFilterSignature(err) || h.blocks.HoldsRestart(host) {
			h.noteControlPlaneBlockedLiveness()
		}
		return nil, false
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized {
		log.Warn("heartbeat returned 401", "server", baseURL)
		h.healthMon.Update("heartbeat", health.Degraded, "unauthorized")
		if h.authMon != nil {
			h.authMon.RecordAuthFailure()
		}
		h.noteAuthRejectedLiveness()
		// #8318 — with a staged reattach set on disk, a confirm may have
		// committed and retired these credentials: replay it and probe.
		h.noteSourceCredentialsRejected()
		return nil, false
	}

	if resp.StatusCode == http.StatusForbidden {
		// Decommissioned / quarantined / tenant-inactive. It is "running,
		// rejected by the server", which a watchdog restart cannot fix (#2796).
		h.noteAuthRejectedLiveness()
		// #12714: a removed device whose uninstall drain is over gets this
		// refusal on every request, for good, unless it is restored. Count it
		// like a 401 so the shared auth monitor backs the agent off (to one
		// request per 30 minutes) instead of letting it call at full cadence
		// forever; a restore heals on the next backoff-gated retry. Other 403s
		// stay uncounted, as before.
		body, _ := io.ReadAll(io.LimitReader(resp.Body, decommissionedRefusalMaxBody))
		if isDecommissionedRefusal(body) && h.authMon != nil {
			log.Warn("heartbeat refused: device has been decommissioned", "server", baseURL)
			h.authMon.RecordAuthFailure()
		}
	}

	if resp.StatusCode != http.StatusOK {
		log.Warn("heartbeat returned non-OK status", "server", baseURL, "status", resp.StatusCode)
		h.healthMon.Update("heartbeat", health.Degraded, fmt.Sprintf("status %d", resp.StatusCode))
		return nil, false
	}

	h.healthMon.Update("heartbeat", health.Healthy, "")
	if h.authMon != nil {
		h.authMon.RecordSuccess()
	}
	// #8868: a 200 is acceptance. Without ECH it proves the host is reachable
	// directly (clears its episode); a cleared episode this beat carried is
	// now delivered and can go.
	h.blocks.ObserveReached(host, ech.Shared().Status(host).ECHActive)
	h.blocks.MarkDelivered(sentBlock)
	h.clearControlPlaneBlockedLatch()
	// #8318 — this process's credentials are proven current: a staged
	// reattach set the server ended can go, and a reattached identity that
	// has now authenticated no longer needs its staged set.
	h.noteCredentialsCurrent()

	// Update state file with latest heartbeat timestamp so the watchdog
	// can detect stale heartbeats.
	now := time.Now()
	if h.statePath != "" {
		if err := state.UpdateHeartbeat(h.statePath, now); err != nil {
			log.Warn("failed to update state file heartbeat", "error", err.Error())
		}
	}

	// Send state_sync to the watchdog so it has current connectivity info.
	h.sendWatchdogStateSync(now)

	// Heartbeat succeeded — commit (clear) the dropped log counter so it is
	// not re-reported. If the POST had failed, the count would be preserved
	// for the next attempt.
	commitDroppedLogCount()

	var response HeartbeatResponse
	if err := json.NewDecoder(resp.Body).Decode(&response); err != nil {
		log.Error("failed to decode heartbeat response", "error", err.Error())
		return nil, false
	}
	connected = true
	response.agentSession = session
	return &response, true
}

// logManifestTrustExpansionLogger is the log seam for the bounded expansion
// rejection line, so tests can count the lines a long-lived agent would
// actually emit.
var logManifestTrustExpansionLogger = func(err error) {
	log.Error("SECURITY: manifest trust key expansion rejected — the control plane offered a key this agent has never seen. "+
		"Auto-update continues against the already-pinned key; adopting a new key requires re-enrolling this agent",
		"error", err.Error())
}

// logManifestTrustExpansionRejected emits the SECURITY line at most once per
// distinct rejection reason (the reason names the offered key IDs). Cleared on
// a successful pin so a later attempt is reported again.
func (h *Heartbeat) logManifestTrustExpansionRejected(err error) {
	reason := err.Error()
	prev := h.manifestTrustExpansionLogged.Load()
	if prev != nil && *prev == reason {
		return
	}
	if h.manifestTrustExpansionLogged.CompareAndSwap(prev, &reason) {
		logManifestTrustExpansionLogger(err)
	}
}

var logManifestDelegationRejectedLogger = func(err error) {
	log.Error("SECURITY: signed manifest key delegation rejected — the control plane offered an authorisation this agent will not accept. "+
		"The pinned trust set is unchanged and auto-update continues against the already-trusted key",
		"error", err.Error())
}

// logManifestDelegationRejected emits the SECURITY line at most once per
// distinct rejection reason. Cleared on a successful adoption.
func (h *Heartbeat) logManifestDelegationRejected(err error) {
	reason := err.Error()
	prev := h.manifestDelegationRejectionLogged.Load()
	if prev != nil && *prev == reason {
		return
	}
	if h.manifestDelegationRejectionLogged.CompareAndSwap(prev, &reason) {
		logManifestDelegationRejectedLogger(err)
	}
}

// logManifestTrustPinFailureLogger is the log seam for the bounded catch-all
// pin-failure line, matching the two seams above so a test can count the lines
// a long-lived agent would actually emit.
var logManifestTrustPinFailureLogger = func(err error) {
	log.Warn("manifest trust key pin failed (non-rotation)", "error", err.Error())
}

// logManifestTrustPinFailed emits the catch-all pin-failure warning at most once
// per distinct reason. Its two siblings in processHeartbeatResponse already had
// this bound; this branch did not, and it is the one a control plane emitting
// persistently malformed trust material lands in. Cleared on a successful pin.
func (h *Heartbeat) logManifestTrustPinFailed(err error) {
	reason := err.Error()
	prev := h.manifestTrustPinFailureLogged.Load()
	if prev != nil && *prev == reason {
		return
	}
	if h.manifestTrustPinFailureLogged.CompareAndSwap(prev, &reason) {
		logManifestTrustPinFailureLogger(err)
	}
}

// applyManifestKeyDelegations adopts any delivered delegation records.
//
// This is the ONLY path by which a previously unseen manifest signing key
// enters the trust set. config.ApplyManifestKeyDelegation performs every
// check (old key currently trusted, signature verifies with exactly that key,
// new key unseen, epoch strictly greater than the adopted epoch, inside the
// validity window ±5m skew, public key exactly 32 bytes once decoded) and
// leaves agent.yaml byte-for-byte unchanged on any rejection.
//
// Records are applied in ASCENDING EPOCH order so that a chain (key A
// delegates to B, B delegates to C) is applied in the order it was issued.
// Out-of-order application would reject the later link for naming an
// untrusted old key.
//
// A rejection is NOT fatal: the remaining records are still attempted, and
// the already-pinned key continues to work. Key material, signatures and
// manifests are never logged — key IDs and epochs are not secret.
func (h *Heartbeat) applyManifestKeyDelegations(delivered []api.ManifestKeyDelegation) {
	if len(delivered) == 0 {
		return
	}

	records := make([]config.ManifestKeyDelegation, 0, len(delivered))
	for _, d := range delivered {
		epoch, err := d.ParseEpoch()
		if err != nil {
			h.logManifestDelegationRejected(err)
			continue
		}
		records = append(records, config.ManifestKeyDelegation{
			SchemaVersion:   d.SchemaVersion,
			OldKeyID:        d.OldKeyID,
			NewKeyID:        d.NewKeyID,
			NewPublicKeyB64: d.NewPublicKeyB64,
			Epoch:           epoch,
			NotBefore:       d.NotBefore,
			NotAfter:        d.NotAfter,
			SignatureBase64: d.SignatureBase64,
		})
	}

	slices.SortFunc(records, func(a, b config.ManifestKeyDelegation) int {
		return cmp.Compare(a.Epoch, b.Epoch)
	})

	cfgPath := config.ActiveConfigFile()
	adopted := false
	for _, r := range records {
		if err := config.ApplyManifestKeyDelegation(cfgPath, r, time.Now()); err != nil {
			// Routine re-delivery of a record this agent is already in the
			// state of. The server keeps serving an in-window delegation for
			// the whole window so stragglers can adopt, so EVERY agent that
			// has already adopted sees the same record again on its next
			// heartbeat, and every device enrolled after `activate` sees one
			// whose oldKeyId it never had. Logging those as SECURITY would
			// mean one security-level error per agent per rotation across the
			// fleet — the alert would be useless by the time it mattered.
			if errors.Is(err, config.ErrManifestDelegationAlreadyAdopted) {
				log.Debug("manifest key delegation already adopted; nothing to do",
					"newKeyId", r.NewKeyID, "epoch", r.Epoch)
				continue
			}
			h.logManifestDelegationRejected(err)
			continue
		}
		adopted = true
		log.Info("adopted signed manifest key delegation",
			"oldKeyId", r.OldKeyID,
			"newKeyId", r.NewKeyID,
			"epoch", r.Epoch)
	}

	if !adopted {
		return
	}

	// Re-arm the rejection latch and refresh the in-memory trust set so the
	// updater sees the newly-delegated key without waiting for a restart.
	h.manifestDelegationRejectionLogged.Store(nil)
	if reloaded, rerr := config.Reload(); rerr != nil {
		log.Warn("failed to reload config after adopting a manifest key delegation; in-memory pinned set stale until next restart",
			"error", rerr.Error())
	} else if reloaded != nil {
		h.mu.Lock()
		h.config.PinnedManifestPubKeys = reloaded.PinnedManifestPubKeys
		h.config.ManifestDelegationEpoch = reloaded.ManifestDelegationEpoch
		h.mu.Unlock()
	}
}

// processHeartbeatResponse executes the directives carried by a validated
// heartbeat response: configUpdate, manifest trust keys, commands, upgrades,
// cert/token rotation, tunnel policy, and helper settings. Callers must have
// already made the response's origin the current server URL (the regular
// path trivially has; the probe path promotes first) so that command results
// and rotation requests go back to the control plane that issued them.
func (h *Heartbeat) acknowledgeRollbackObservation(id string) {
	if h.rollbackController == nil || id == "" {
		return
	}
	if err := h.rollbackController.Acknowledge(id); err != nil {
		log.Warn("failed to persist rollback observation acknowledgement", "error", err.Error())
	}
}

func (h *Heartbeat) processHeartbeatResponse(response *HeartbeatResponse) {
	// #8318 D-1a: a parked beat enters the parked state before anything this
	// response triggers can call a refused route; a full beat leaves it after
	// the response is applied, so the resumed sends see its configuration.
	if response.Parked {
		h.observeParkedBeat(true)
	} else {
		defer h.observeParkedBeat(false)
	}
	h.reconcileContainment(response.Containment)
	// First: a scope change purges the old MSP's prompt list entries and
	// replaces the identity before anything else in this response can create
	// or replay a prompt (spec §3.6).
	h.applyPromptIdentity(response)
	h.applyPromptHostSettings(response)
	h.applyAssistIdentity(response)
	h.principalTokens.applyAssistRevisions(response.AssistRevisions)
	h.ackNetworkContext(response.NetworkContextReceipt)
	// Bare-metal recovery W04a: only clear the marker once the server has
	// actually acked it — a failed/lost beat must resend it next time.
	if response.RecoveryMarkerAck && h.recoveryMarker() != nil {
		if err := AcknowledgeRecoveryMarker(recoveryMarkerDataDir()); err != nil {
			log.Warn("failed to acknowledge bare-metal recovery marker on disk; will keep resending it", "error", err.Error())
		}
		h.SetRecoveryMarker(nil)
	}
	h.acknowledgeRollbackObservation(response.AcknowledgedRollbackObservationID)
	applyRestartBitLockerAck(response)
	if len(response.ConfigUpdate) > 0 {
		h.applyConfigUpdate(response.ConfigUpdate)
	}
	// PAM policy must close capture/admission and finish verified cleanup before
	// any commands from this same response are submitted to the worker pool.
	// Enabling also precedes command admission so the first v2 apply is not
	// falsely rejected merely because the policy and command arrived together.
	h.applyPAMDecision(response)

	// Pin per-deployment manifest trust keys delivered by the server (#625).
	// TOFU: PinManifestKeys rejects a *changed* pubkey for an already-pinned
	// keyId. This blocks an attacker with API write access (but not the signing
	// key) from rotating in their own key. It does NOT defend against a
	// host-level compromise of the API — the signing key and APP_ENCRYPTION_KEY
	// live there. See docs/deploy/agent-update-trust-bootstrap.md for the
	// threat model.
	if len(response.ManifestTrustKeys) > 0 {
		// Every delivered entry is forwarded as-is, including blank ones:
		// config.PinManifestKeys validates the whole delivery and rejects it
		// atomically. Silently dropping blanks here would make this path more
		// permissive than the enrollment path (which rejects the delivery via
		// config.BootstrapPinnedManifestKeys) and would hide a control plane
		// emitting malformed trust material.
		keys := make([]config.ManifestTrustKey, 0, len(response.ManifestTrustKeys))
		for _, k := range response.ManifestTrustKeys {
			keys = append(keys, config.ManifestTrustKey{KeyID: k.KeyID, PublicKeyB64: k.PublicKeyB64})
		}
		cfgPath := config.ActiveConfigFile()
		if err := config.PinManifestKeys(cfgPath, keys); err != nil {
			if errors.Is(err, config.ErrManifestTrustRotationRejected) {
				h.manifestTrustRotationRejected.Store(true)
				log.Error("SECURITY: manifest trust key rotation rejected — auto-update suspended until rotation resolved or agent restart",
					"error", err.Error())
			} else if errors.Is(err, config.ErrManifestTrustExpansionRejected) {
				// Trust expansion is frozen: the agent accepts exactly one
				// first deployment key and never grows the set afterwards.
				// Unlike a rotation this does not suspend auto-update (the
				// already-pinned key is untouched and still valid), but it
				// is a security-relevant signal, not routine noise.
				//
				// Bounded per distinct reason (the reason names the offered
				// key IDs): a deployment that rotated server-side under the
				// old additive rules will hit this on EVERY heartbeat for the
				// rest of the agent's life, and an unbounded SECURITY line
				// would flood the shipped log stream.
				h.logManifestTrustExpansionRejected(err)
			} else {
				// Bounded per distinct reason, like the two branches above:
				// this is the branch a control plane emitting persistently
				// malformed trust material lands in, and warn is a SHIPPED
				// level by default.
				h.logManifestTrustPinFailed(err)
			}
		} else {
			// Successful pin (idempotent, or a first-key bootstrap) means the
			// conflict — if any — is no longer present. Clear the
			// rotation-rejected gate so auto-update can resume, and re-arm the
			// expansion latch so a later attempt is reported again.
			h.manifestTrustRotationRejected.Store(false)
			h.manifestTrustExpansionLogged.Store(nil)
			h.manifestTrustPinFailureLogged.Store(nil)
			if reloaded, rerr := config.Reload(); rerr != nil {
				log.Warn("failed to reload config after pinning manifest trust keys; in-memory pinned set stale until next restart", "error", rerr.Error())
			} else if reloaded != nil {
				h.mu.Lock()
				h.config.PinnedManifestPubKeys = reloaded.PinnedManifestPubKeys
				h.mu.Unlock()
			}
		}
	}

	// Signed key delegations are applied AFTER the plain trust-key pin above.
	// Ordering matters on a first-ever contact: the pin establishes the one
	// TOFU key, and only then can a delegation naming that key as its old key
	// be verified.
	h.applyManifestKeyDelegations(response.ManifestKeyDelegations)

	// A rollback delivered in this response becomes active only once its
	// command runs, so look for it before anything is scheduled against it.
	rollbackInResponse := false
	for _, cmd := range response.Commands {
		if cmd.Type == tools.CmdAgentRollbackV1 {
			rollbackInResponse = true
			break
		}
	}

	// #8317 — after the pin above, so a deployment key first delivered in this
	// same response already verifies the assertion that relies on it. While a
	// restart for a new identity is pending, this process starts no binary
	// swap or credential write: those would persist the old org/site again
	// and race the restart. Commands from this response still run (the server
	// already claimed them); the restart waits for them, and no later beat is
	// sent until it lands. The server re-signals everything skipped here on
	// the next beat.
	//
	// #8382 — the rollback this response starts owns the next restart; the
	// assertion waits for a later beat (the server re-signs every beat).
	identityAssertion := response.IdentityAssertion
	if rollbackInResponse {
		identityAssertion = nil
	}
	identityRestarting := h.applyIdentityAssertion(identityAssertion)

	rollbackActive := rollbackInResponse || h.rollbackInProgress()

	// #8318 — the signed reattach directive, after the pin above for the same
	// reason as the identity assertion. Not while a restart for an identity
	// or a rollback is pending: the directive comes on every beat. While a
	// reattach is in flight no NEW token rotation starts (see
	// rebindInProgress); the server re-signals it later.
	directiveAccepted := h.handleRebindDirective(response.Rebind, identityRestarting || rollbackActive)
	// A verified directive starts the flow on its own goroutine, so the staged
	// set may not be on disk yet: hold rotation for this beat too. One this
	// agent will not act on (unverifiable, ended, support mode) holds nothing.
	rebindHold := h.rebindInProgress() || directiveAccepted
	// Forget a previous offer's bounded hold when the server withdraws it.
	seedOffer := ""
	if !rollbackActive && !identityRestarting && response.UpgradeTo != "" && response.UpgradeTo != h.agentVersion &&
		mainAgentUpgradeDecision(response.UpgradeTo, h.agentVersion).Allowed && !h.manifestTrustRotationRejected.Load() && h.autoUpdate() {
		seedOffer = response.UpgradeTo
	}
	h.observeSeedOffer(seedOffer)
	// Process any commands via worker pool
	polled := make([]Command, 0, len(response.Commands))
	for _, c := range response.Commands {
		c.session = response.agentSession
		// A worker can run before the upgrade branch below. Give only
		// seed commands the admission decision from this same response.
		if c.needsSeedDrain() {
			c.upgradeOffered = seedOffer != ""
		}
		polled = append(polled, c)
	}
	h.takePolled(polled)

	// Handle upgrade if requested and auto-update is enabled
	if !rollbackActive && !identityRestarting && response.UpgradeTo != "" && response.UpgradeTo != h.agentVersion {
		if decision := mainAgentUpgradeDecision(response.UpgradeTo, h.agentVersion); !decision.Allowed {
			// SECURITY: never auto-downgrade, and never accept a malformed or
			// prerelease-mis-ordered target. A compromised/MITM'd control
			// plane could otherwise force a fleet-wide rollback to an older,
			// still-validly-signed, known-vulnerable build. Deliberate
			// rollback is an operator action via the (default-off)
			// dev_update path.
			log.Error("SECURITY: refusing server-directed auto-update",
				"currentVersion", h.agentVersion,
				"targetVersion", response.UpgradeTo,
				"reason", decision.Reason,
				"hint", "deliberate rollback uses the operator dev_update path")
		} else if h.manifestTrustRotationRejected.Load() {
			log.Error("SECURITY: skipping auto-update — manifest trust rotation rejection unresolved",
				"targetVersion", response.UpgradeTo)
		} else if h.autoUpdate() {
			if h.beginUpgrade(response.UpgradeTo) {
				go h.handleUpgrade(response.UpgradeTo)
			} else if h.upgradeInProgress.Load() {
				log.Debug("upgrade already in progress", "targetVersion", response.UpgradeTo)
			}
		} else {
			log.Info("upgrade available but auto_update is disabled", "targetVersion", response.UpgradeTo)
		}
	}

	// Handle mTLS cert renewal if signaled by server
	if response.RenewCert && !identityRestarting {
		go h.handleCertRenewal()
	}

	// Handle proactive bearer-token rotation before the token becomes stale.
	if identityRestarting || rebindHold {
		// Re-signaled after the restart, or once the reattach is resolved.
	} else if response.RotateToken {
		go h.handleTokenRotation()
	} else if !response.ConfirmTokenRotation && h.maybeStartOwedHelperTokenRotation(time.Now()) {
		// An older agent kept the helper token in agent.yaml. The startup scrub
		// moved it to secrets.yaml; one rotation replaces it as well.
		log.Info("rotating credentials once after moving the helper token out of agent.yaml")
		go h.handleTokenRotation()
	}

	// Issue #2621 — the server is telling us we are running on staged
	// credentials it never promoted (we confirmed late, or crashed before
	// confirming). Finish phase two so the rotation stops depending on the
	// pending window staying open.
	if response.ConfirmTokenRotation && !identityRestarting {
		go h.reconcilePendingRotation()
	}

	// Handle helper upgrade if requested, or its withdrawal (#6927).
	// Nil-checked here, not in applyHelperOffer: a nil *helper.Manager in the
	// interface would not compare equal to nil there.
	if !rollbackActive && !identityRestarting && h.helperMgr != nil {
		applyHelperOffer(h.helperMgr, response.HelperUpgradeTo)
	}

	// Handle watchdog upgrade if requested. The server only sets
	// watchdogUpgradeTo once it has learned (from a watchdog failover heartbeat)
	// that the on-disk watchdog is behind the latest published watchdog
	// component — see apps/api heartbeat.ts. The watchdog historically could not
	// self-update on the hosted (BINARY_SOURCE=github) path (its bundled updater
	// had no watchdog asset-name case, and the component was never registered) —
	// and even fully wired up, the watchdog's own doUpdateWatchdog only runs
	// while it is in FAILOVER (the only state in which it heartbeats and receives
	// WatchdogUpgradeTo), so a HEALTHY watchdog would never self-heal. The
	// reliably-updating agent drives it instead, recovering already-stuck fleets
	// whose watchdog is frozen at install-time version.
	if !rollbackActive && !identityRestarting && response.WatchdogUpgradeTo != "" {
		go h.handleWatchdogUpgrade(response.WatchdogUpgradeTo)
	}

	// Tunnel manager policy flag, helper enabled state and full helper
	// settings; each is skipped when the server retained it (#8258).
	h.applyHelperAndRemoteManagement(response)
}

// IsHelperEnabled returns whether the helper chat is enabled for this device's org.
func (h *Heartbeat) IsHelperEnabled() bool {
	return h.helperEnabled.Load()
}

// handleHelperEnabled updates the helper enabled flag and logs state transitions.
func (h *Heartbeat) handleHelperEnabled(enabled bool) {
	prev := h.helperEnabled.Swap(enabled)
	if prev != enabled {
		if enabled {
			log.Info("helper chat enabled for this device")
		} else {
			log.Info("helper chat disabled for this device")
		}
	}
}

// IsUACInterceptionEnabled reports whether etwlua should post UAC elevation
// events. Default false (opt-in); only an explicit uacInterceptionEnabled=true
// from the server's resolved 'pam' config policy enables it.
func (h *Heartbeat) IsUACInterceptionEnabled() bool {
	return h.uacInterceptionEnabled.Load()
}

// handleUACInterception updates the UAC interception flag from the heartbeat
// response and logs state transitions. nil (field absent) and false are
// identical: both turn capture off AND run the PAM lifetime disable/cleanup
// path, on every such beat (idempotent; a cleanup that failed to verify is
// therefore retried). Capture is opt-in and
// stays off until the server sends an explicit true. Absence never means
// "keep the current state" — only HeartbeatResponse.RetainState expresses
// that, and applyPAMDecision handles it before calling here (#8258).
func (h *Heartbeat) handleUACInterception(enabled *bool) {
	h.pamPolicyDesiredMu.Lock()
	h.pamPolicyEnabled = enabled != nil && *enabled
	h.pamPolicyRevision++
	if !h.pamPolicyEnabled {
		// Both UAC capture and apply-command admission consult this flag.
		// Close them immediately, even while an older enable is provisioning.
		h.uacInterceptionEnabled.Store(false)
	}
	h.pamPolicyDesiredMu.Unlock()
	if !h.pamPolicyMu.TryLock() {
		// The operation holder applies the latest desired policy after its
		// work, before atomically releasing the operation lock.
		return
	}
	defer h.finishPAMPolicyOperation()
	h.applyLatestPAMPolicyLocked()
}

func (h *Heartbeat) applyLatestPAMPolicyLocked() {
	for {
		h.pamPolicyDesiredMu.Lock()
		on := h.pamPolicyEnabled
		h.pamPolicyDesiredMu.Unlock()
		h.handleUACInterceptionLocked(on)
		h.pamPolicyDesiredMu.Lock()
		// Repeated heartbeats with the same desired value need no additional
		// work. Retry only when the effective policy changed during an operation.
		unchanged := h.pamPolicyEnabled == on
		if unchanged {
			h.pamPolicyAppliedRevision = h.pamPolicyRevision
		}
		h.pamPolicyDesiredMu.Unlock()
		if unchanged {
			return
		}
	}
}

// Release atomically with the last desired-state check. A heartbeat either
// records its change before this check (and is applied here), or records it
// after release and can acquire the operation lock itself. Never perform OS
// operations while holding the short desired-state mutex.
func (h *Heartbeat) finishPAMPolicyOperation() {
	for {
		h.pamPolicyDesiredMu.Lock()
		if h.pamPolicyRevision == h.pamPolicyAppliedRevision {
			h.pamPolicyMu.Unlock()
			h.pamPolicyDesiredMu.Unlock()
			return
		}
		h.pamPolicyDesiredMu.Unlock()
		h.applyLatestPAMPolicyLocked()
	}
}

// reconcileAndReapplyPAMPolicy retries verified cleanup without erasing the
// ledger or bypassing pending evidence. Policy updates serialize with the reset.
func (h *Heartbeat) reconcileAndReapplyPAMPolicy(ctx context.Context) []pamlifetime.Result {
	h.pamPolicyMu.Lock()
	defer h.finishPAMPolicyOperation()
	return h.reconcileAndReapplyPAMPolicyLocked(ctx)
}

func (h *Heartbeat) reconcileAndReapplyPAMPolicyLocked(ctx context.Context) []pamlifetime.Result {
	h.uacInterceptionEnabled.Store(false)
	results := h.reconcilePAMLifetimeLocked(ctx)
	h.applyLatestPAMPolicyLocked()
	return results
}

func (h *Heartbeat) handleUACInterceptionLocked(on bool) {
	// Every exit path leaves the lifecycle's PAM hold matching the effective
	// interception state (#8996), including a rejected enable (stays off).
	defer h.syncPAMHelperHold()
	if !on {
		prev := h.uacInterceptionEnabled.Swap(false)
		if h.pamLifetimeManager != nil {
			ctx, cancel := context.WithTimeout(context.Background(), pamLifecycleOperationTimeout)
			err := h.pamLifetimeManager.SetEnabled(ctx, false)
			cancel()
			if err != nil {
				h.pamVerificationAvailable.Store(false)
				log.Error("PAM disable cleanup could not be verified", "error", err.Error())
				return
			}
			h.refreshPamLifetimeAvailability()
		}
		if prev {
			log.Info("UAC interception disabled by configuration policy")
		}
		return
	}
	if !h.pamReconciled.Load() || !h.pamVerificationAvailable.Load() || h.pamLifetimeManager == nil {
		log.Error("refusing to enable UAC interception before PAM reconciliation is verified")
		return
	}
	// Policy is authoritative even when agent.yaml has pam_enabled=false.
	// Provision only after startup reconciliation, before opening admission.
	// EnsureProvisioned also resets the account, so never call it again while
	// elevations may be running. A failed attempt remains retryable next heartbeat.
	if h.supportMode {
		log.Error("refusing to enable UAC interception in support mode")
		return
	}
	if !h.pamAccountProvisioned.Load() {
		provision := h.pamProvisionAccountFn
		if provision == nil {
			provision = func() error {
				if runtime.GOOS != "windows" {
					return nil
				}
				return elevaccount.New().EnsureProvisioned()
			}
		}
		if err := provision(); err != nil {
			log.Error("PAM dormant elevation account provisioning failed", "error", err.Error())
			return
		}
		h.pamAccountProvisioned.Store(true)
	}
	ctx, cancel := context.WithTimeout(context.Background(), pamLifecycleOperationTimeout)
	err := h.pamLifetimeManager.SetEnabled(ctx, true)
	cancel()
	if err != nil {
		h.pamVerificationAvailable.Store(false)
		log.Error("PAM enable rejected", "error", err.Error())
		return
	}
	if !h.refreshPamLifetimeAvailability() {
		log.Error("PAM enable rejected because lifecycle verification remains unavailable")
		return
	}
	h.pamPolicyDesiredMu.Lock()
	if !h.pamPolicyEnabled {
		h.pamPolicyDesiredMu.Unlock()
		return // a newer disable must never publish stale capture/admission
	}
	prev := h.uacInterceptionEnabled.Swap(true)
	h.pamPolicyDesiredMu.Unlock()
	if prev != on {
		log.Info("UAC interception enabled by configuration policy")
	}
}

// handleCertRenewal is called in a goroutine when the server signals
// renewCert: true. Guarded by certRenewing to prevent concurrent renewals
// from successive heartbeats (shared with reconcilePendingMTLSCert, since
// both drive the same pending-certificate state machine).
//
// Security remediation Wave 5 Task 5: if an unconfirmed pending certificate
// is already on disk, this does NOT request a new one — it resumes
// confirming the existing pending row instead. Otherwise it starts a fresh
// two-phase renewal (protocolVersion 2): stage the pending material durably
// BEFORE ever calling /renew-cert/confirm, then confirm, then promote. A
// LEGACY peer server (rolling upgrade) answers with the old single-phase
// shape instead; that path promotes immediately, exactly as this function
// always has.
func (h *Heartbeat) handleCertRenewal() {
	if !h.certRenewing.CompareAndSwap(false, true) {
		log.Info("mTLS cert renewal already in progress, skipping")
		return
	}
	defer h.certRenewing.Store(false)

	if h.hasPendingMTLSCert() {
		log.Info("mTLS cert renewal requested by server but an unconfirmed pending certificate already exists; resuming confirmation instead of issuing a new one")
		h.confirmPendingMTLSCert()
		return
	}

	log.Info("mTLS cert renewal requested by server")
	h.issueAndStageMTLSCert()
}

// maybeSelfInitiateCertRenewal renews the mTLS certificate WITHOUT waiting for
// the server's `renewCert` heartbeat signal, when the active certificate has
// expired or is about to.
//
// FINAL-REVIEW I2: renewal used to be reachable only via that heartbeat
// signal, which made the expired-certificate recovery path — the whole reason
// the proof-of-possession challenge exists — unreachable in `enforce`. The
// chain was circular: the certificate expires, so the edge no longer verifies
// it, so the heartbeat is denied by the binding gate, so the response carrying
// `renewCert: true` never arrives, so the agent never asks to renew. The
// agent sat at 401 forever holding a private key that could have proved its
// identity the entire time. The startup path had the same hole from the other
// side: it called the legacy bearer-only RenewCert with no proof at all.
//
// The renewal endpoints are deliberately exempt from the edge mTLS rule
// (/renew-cert, /renew-cert/challenge — see docs/operations/cloudflare-mtls-setup.md),
// precisely so an agent with a dead certificate can still reach them, and the
// server accepts bearer + recovery proof there. Nothing but the missing
// trigger stood between an expired agent and recovery.
//
// Runs on startup and on every tick, before the auth-dead skip — an agent
// whose heartbeats are being refused is exactly the one that needs this. The
// certRenewing guard (shared with handleCertRenewal and
// reconcilePendingMTLSCert) keeps it from racing a server-signaled renewal,
// and the server's own per-device renewal cooldown bounds the request rate
// even if this fires on every tick.
func (h *Heartbeat) maybeSelfInitiateCertRenewal() {
	h.mu.Lock()
	certPEM := h.config.MtlsCertPEM
	keyPEM := h.config.MtlsKeyPEM
	certExpires := h.config.MtlsCertExpires
	h.mu.Unlock()

	// No certificate material of any kind: this device is bearer-only (never
	// issued one, or mTLS isn't configured server-side). Nothing to renew,
	// and enrollment — not renewal — is what would issue a first certificate.
	// The key alone is enough to proceed: it is what signs the recovery
	// proof, and a startup path that declined to load an expired certificate
	// may have left only the key and the expiry behind.
	if (certPEM == "" && keyPEM == "") || certExpires == "" {
		return
	}

	if !mtls.IsExpired(certExpires) && !mtls.ExpiresWithin(certExpires, selfInitiatedRenewalLeadTime) {
		return
	}
	// #8318 D-1a: hourly, not every tick, while parked (parked_mode.go).
	if !mtls.IsExpired(certExpires) && !h.parkedSelfRenewAllowed(time.Now()) {
		return
	}

	if !h.certRenewing.CompareAndSwap(false, true) {
		return
	}
	defer h.certRenewing.Store(false)

	if h.hasPendingMTLSCert() {
		// Staged material already exists — finish that rather than issuing
		// another certificate (which would supersede it server-side anyway).
		h.confirmPendingMTLSCert()
		return
	}

	if mtls.IsExpired(certExpires) {
		log.Warn("active mTLS certificate has expired; initiating recovery renewal without waiting for a server signal")
	} else {
		log.Info("active mTLS certificate is approaching expiry; initiating renewal without waiting for a server signal",
			"expires", certExpires)
	}
	h.issueAndStageMTLSCert()
}

// reconcilePendingMTLSCert recovers a two-phase mTLS renewal that staged
// pending material durably but never confirmed it — the crash/restart
// window (or a lost confirm response) the design exists to survive. Safe to
// call on every startup and every heartbeat tick: a no-op when nothing is
// pending. Shares the certRenewing guard with handleCertRenewal so a
// startup reconcile, a tick-driven retry, and a fresh server-signaled
// renewal can never run the state machine concurrently.
func (h *Heartbeat) reconcilePendingMTLSCert() {
	if !h.certRenewing.CompareAndSwap(false, true) {
		return
	}
	defer h.certRenewing.Store(false)

	if !h.hasPendingMTLSCert() {
		h.pendingMTLSCertOnDisk.Store(false)
		return
	}

	log.Info("found an unconfirmed pending mTLS certificate on disk; resuming confirmation")
	h.confirmPendingMTLSCert()
}

// hasPendingMTLSCert reports whether a (not necessarily unexpired) pending
// certificate is currently staged in h.config.
func (h *Heartbeat) hasPendingMTLSCert() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.config.PendingMTLSCertificate != "" &&
		h.config.PendingMTLSPrivateKey != "" &&
		h.config.PendingMTLSCertificateID != ""
}

// issueAndStageMTLSCert requests a fresh certificate via the two-phase
// (protocolVersion 2) protocol and, on a capable-server response, durably
// stages it as pending before attempting confirmation. Callers must already
// hold the certRenewing guard.
func (h *Heartbeat) issueAndStageMTLSCert() {
	h.mu.Lock()
	activeCertExpires := h.config.MtlsCertExpires
	activeCertPEM := h.config.MtlsCertPEM
	activeKeyPEM := h.config.MtlsKeyPEM
	deviceID := h.config.DeviceID
	agentID := h.config.AgentID
	h.mu.Unlock()

	token := h.secureToken.Reveal()
	certExpired := mtls.IsExpired(activeCertExpires)

	// FINAL-REVIEW I1: the renewal request must PRESENT the current client
	// certificate. This used to build a bearer-only client, so in `enforce`
	// the server's own rule — an unexpired active row requires a matching
	// certificate assertion (evaluateRenewalAuthorization) — denied 100% of
	// renewals: every agent's certificate would have run to expiry and the
	// whole fleet would have locked itself out. /renew-cert is exempt from
	// the edge mTLS rule (it must stay reachable for recovery), but being
	// allowed through the edge without a certificate is not the same as being
	// authorized by the API, and only the latter was ever tested.
	//
	// An EXPIRED certificate is deliberately NOT presented: the edge would
	// reject the handshake outright, taking the recovery path down with it.
	// That case authenticates with bearer + a recovery proof instead.
	renewClient, presentedCert := newRenewalClient(h.serverURL(), token, agentID, activeCertPEM, activeKeyPEM, certExpired)
	if !certExpired && !presentedCert {
		log.Warn("renewing without presenting the active mTLS certificate; an enforce-mode server will deny this")
	}

	var proof *api.RecoveryProof
	if certExpired && activeKeyPEM != "" {
		proof = h.buildExpiredCertRecoveryProof(renewClient, deviceID, activeKeyPEM)
	}

	renewResp, err := renewClient.RenewCertV2(proof)
	if err != nil {
		log.Error("mTLS cert renewal failed", "error", err.Error())
		return
	}
	if renewResp.Quarantined {
		log.Warn("device quarantined during cert renewal")
		return
	}
	if renewResp.Error != "" {
		log.Error("mTLS cert renewal rejected", "error", renewResp.Error)
		return
	}
	if renewResp.Mtls == nil {
		log.Warn("mTLS cert renewal response missing cert data")
		return
	}

	// Validate the cert/key pair before doing anything else with it.
	if _, verifyErr := mtls.LoadClientCert(renewResp.Mtls.Certificate, renewResp.Mtls.PrivateKey); verifyErr != nil {
		log.Error("renewed cert/key pair is invalid, not saving", "error", verifyErr)
		return
	}

	if renewResp.IsLegacyResponse() {
		// Rolling-upgrade compatibility: a peer server still running the
		// pre-Task-4 route already committed this as the device's final,
		// active certificate — there is no pending row to confirm. Promote
		// immediately, exactly as this function always has.
		h.promoteLegacyCertImmediately(renewResp.Mtls)
		return
	}

	h.stagePendingMTLSCert(renewResp)
}

// newRenewalClient builds the API client used for /renew-cert.
//
// FINAL-REVIEW I1: the renewal request must PRESENT the current client
// certificate whenever there is a usable one. This path used to always build a
// bearer-only client, so under AGENT_MTLS_BINDING_MODE=enforce the server's
// own rule — an unexpired active certificate row requires a matching
// certificate assertion (evaluateRenewalAuthorization) — denied 100% of
// renewals. Every agent's certificate would have run to expiry and the entire
// fleet would have locked itself out. /renew-cert is exempt from the EDGE
// mTLS rule so that recovery stays reachable, but passing the edge without a
// certificate is not the same as being authorized by the API.
//
// An EXPIRED certificate is deliberately NOT presented: the edge rejects the
// handshake outright, which would take the recovery path down with it. That
// case authenticates with bearer + a recovery proof instead.
//
// Returns the client and whether the active certificate is being presented.
func newRenewalClient(serverURL, token, agentID, certPEM, keyPEM string, certExpired bool) (*api.Client, bool) {
	if certExpired || certPEM == "" || keyPEM == "" {
		return api.NewClient(serverURL, token, agentID), false
	}
	tlsCfg, err := mtls.BuildTLSConfig(certPEM, keyPEM)
	if err != nil || tlsCfg == nil {
		if err != nil {
			log.Warn("could not build a TLS config from the active mTLS certificate; requesting renewal bearer-only",
				"error", err.Error())
		}
		return api.NewClient(serverURL, token, agentID), false
	}
	return api.NewClientWithTLS(serverURL, token, agentID, tlsCfg), true
}

// buildExpiredCertRecoveryProof requests a recovery challenge and signs it
// with the OLD (still-configured, already-expired) private key, per Task 4's
// proof-of-possession requirement for renewing past an expired certificate.
// Returns nil (request without a proof) on any failure along the way —
// logged, never fatal — so the server's own binding-mode gate decides
// whether that is acceptable (off/audit) or a denial (enforce).
func (h *Heartbeat) buildExpiredCertRecoveryProof(renewClient *api.Client, deviceID, activeKeyPEM string) *api.RecoveryProof {
	if deviceID == "" {
		// Wave 5 Task 5 known gap: DeviceID (devices.id) is only populated on
		// agents enrolled after this field was added (see config.Config.DeviceID
		// doc comment). Without it the canonical recovery-proof bytes cannot be
		// reproduced, so proceed without a proof — identical to pre-Task-5
		// fail-closed behavior under an enforce-mode binding policy.
		log.Warn("active mTLS certificate has expired but no device id is on file; requesting renewal without a recovery proof")
		return nil
	}

	challengeResp, err := renewClient.RequestRenewalChallenge()
	if err != nil {
		log.Warn("failed to obtain mTLS renewal recovery challenge; requesting renewal without a proof", "error", err.Error())
		return nil
	}
	if challengeResp.Error != "" {
		log.Warn("mTLS renewal recovery challenge unavailable; requesting renewal without a proof", "error", challengeResp.Error)
		return nil
	}

	sig, signErr := mtls.SignRenewalProof(activeKeyPEM, deviceID, challengeResp.ChallengeID, challengeResp.ExpiresUnix)
	if signErr != nil {
		log.Error("failed to sign mTLS renewal recovery proof", "error", signErr.Error())
		return nil
	}

	return &api.RecoveryProof{
		ChallengeID:     challengeResp.ChallengeID,
		ExpiresUnix:     challengeResp.ExpiresUnix,
		SignatureBase64: sig,
	}
}

// promoteLegacyCertImmediately is the pre-Task-5 renewal behavior, used only
// when the peer server's response has no protocolVersion/certificateId
// (rolling-upgrade compatibility): the certificate is already the server's
// final active one, so it is written straight to the active fields.
func (h *Heartbeat) promoteLegacyCertImmediately(m *api.MtlsCertData) {
	cert, err := mtls.LoadClientCert(m.Certificate, m.PrivateKey)
	if err != nil {
		log.Error("renewed mTLS cert/key pair failed to load", "error", err.Error())
		return
	}

	token := h.secureToken.Reveal()
	h.mu.Lock()
	prevCertPEM, prevKeyPEM, prevExpires := h.config.MtlsCertPEM, h.config.MtlsKeyPEM, h.config.MtlsCertExpires
	h.config.MtlsCertPEM = m.Certificate
	h.config.MtlsKeyPEM = m.PrivateKey
	h.config.MtlsCertExpires = m.ExpiresAt
	h.config.AuthToken = token
	err = h.saveConfigLocked()
	h.config.AuthToken = ""
	if errors.Is(err, errRebindOwnsIdentity) {
		h.config.MtlsCertPEM, h.config.MtlsKeyPEM, h.config.MtlsCertExpires = prevCertPEM, prevKeyPEM, prevExpires
	} else if err != nil {
		// Clear expires so the next heartbeat re-triggers renewal.
		h.config.MtlsCertExpires = ""
	}
	h.mu.Unlock()

	if errors.Is(err, errRebindOwnsIdentity) {
		logSkippedStaleSave("a renewed mTLS certificate (legacy server)")
		return
	}
	if err != nil {
		log.Error("failed to save renewed mTLS cert -- renewal will be re-attempted", "error", err.Error())
		return
	}

	h.adoptActiveClientCert(cert)

	log.Info("mTLS certificate renewed (legacy server, immediate promotion)", "expires", m.ExpiresAt)
}

// stagePendingMTLSCert durably persists a freshly-issued pending certificate
// BEFORE any attempt to confirm it — the save-before-confirm ordering
// invariant. A failed save rolls the in-memory staging back and leaves the
// OLD active certificate untouched; the server's own pending row simply
// expires and is revoked by its 5-minute sweep. A successful save proceeds
// straight to confirmation.
func (h *Heartbeat) stagePendingMTLSCert(renewResp *api.RenewCertV2Response) {
	activationExpiresAt, err := mtls.ParseExpiryTime(renewResp.ActivationExpiresAt)
	if err != nil {
		log.Error("mTLS renewal response has an unparseable activationExpiresAt; discarding renewal",
			"value", renewResp.ActivationExpiresAt, "error", err.Error())
		return
	}

	token := h.secureToken.Reveal()
	h.mu.Lock()
	h.config.PendingMTLSCertificate = renewResp.Mtls.Certificate
	h.config.PendingMTLSPrivateKey = renewResp.Mtls.PrivateKey
	h.config.PendingMTLSCertificateID = renewResp.CertificateID
	h.config.PendingMTLSExpiresAt = activationExpiresAt
	h.config.AuthToken = token
	saveErr := h.saveConfigLocked()
	h.config.AuthToken = ""
	if saveErr != nil {
		h.config.PendingMTLSCertificate = ""
		h.config.PendingMTLSPrivateKey = ""
		h.config.PendingMTLSCertificateID = ""
		h.config.PendingMTLSExpiresAt = time.Time{}
	}
	h.mu.Unlock()

	if errors.Is(saveErr, errRebindOwnsIdentity) {
		logSkippedStaleSave("a pending mTLS certificate")
		return
	}
	if saveErr != nil {
		log.Error("mTLS renewal aborted — pending certificate could not be durably persisted; continuing on the existing certificate",
			"error", saveErr.Error())
		return
	}

	h.pendingMTLSCertOnDisk.Store(true)
	log.Info("pending mTLS certificate durably staged; confirming", "certificateId", renewResp.CertificateID)
	h.confirmPendingMTLSCert()
}

// confirmPendingMTLSCert attempts to confirm — and, on success, promote —
// the pending mTLS certificate currently staged in h.config. Safe to call
// whether the pending material was just staged in this same call chain or
// recovered from disk after a restart; callers must already hold the
// certRenewing guard.
func (h *Heartbeat) confirmPendingMTLSCert() {
	h.mu.Lock()
	pendingCert := h.config.PendingMTLSCertificate
	pendingKey := h.config.PendingMTLSPrivateKey
	pendingCertID := h.config.PendingMTLSCertificateID
	pendingExpiresAt := h.config.PendingMTLSExpiresAt
	agentID := h.config.AgentID
	h.mu.Unlock()

	if pendingCert == "" || pendingKey == "" || pendingCertID == "" {
		h.pendingMTLSCertOnDisk.Store(false)
		return
	}

	// Ordering invariant: an activation window that has already elapsed can
	// never be confirmed — the server's own sweep independently revokes it.
	// Discard locally and keep using the current active certificate.
	//
	// FINAL-REVIEW I10: compared against the LOCAL clock with a skew
	// allowance. activationExpiresAt is a server timestamp; a raw local
	// compare meant an agent whose clock ran fast (a stopped-VM resume, a
	// bad NTP peer, a dead CMOS battery) discarded every pending certificate
	// the instant it arrived and could never complete a renewal, with nothing
	// in the logs pointing at the clock. The server is the authority on the
	// window anyway — it answers 410 when the window has genuinely closed —
	// so this local check only needs to avoid pointless round-trips, and can
	// afford to be generous.
	if !pendingExpiresAt.IsZero() && time.Now().Add(-pendingActivationClockSkew).After(pendingExpiresAt) {
		log.Warn("pending mTLS certificate's activation window expired before it could be confirmed; discarding and keeping the current certificate",
			"certificateId", pendingCertID)
		h.clearPendingMTLSCert()
		return
	}

	h.pendingMTLSCertOnDisk.Store(true)

	tlsCfg, err := mtls.BuildTLSConfig(pendingCert, pendingKey)
	if err != nil {
		log.Error("failed to build TLS config from pending mTLS certificate", "error", err.Error())
		return
	}

	// Confirmation MUST run over a one-off client built from the PENDING
	// material — the server authenticates the new identity via the edge's
	// certificate assertion on this connection, not the bearer token alone.
	token := h.secureToken.Reveal()
	confirmClient := api.NewClientWithTLS(h.serverURL(), token, agentID, tlsCfg)

	resp, err := confirmClient.ConfirmCertRenewal(pendingCertID)
	if err != nil {
		var httpErr *api.ErrHTTPStatus
		if errors.As(err, &httpErr) {
			switch httpErr.StatusCode {
			case http.StatusConflict:
				// FINAL-REVIEW C4 — the identity-loss bug. A 409 means the
				// row is no longer pending_activation. The dominant cause by
				// far is that a PREVIOUS confirm succeeded and its response
				// was lost in flight: the server already activated this
				// certificate and considers it the device's identity. Treating
				// that as a generic failure (what this code used to do) meant
				// the agent retried until activation_expires_at elapsed and
				// then clearPendingMTLSCert DELETED the only copy of the cert
				// the server is now authenticating it by — permanent identity
				// loss from a single dropped response.
				//
				// A current server never sends 409 for that case at all (it
				// re-confirms idempotently, see routes/agents/mtls.ts), and
				// when it does send one it includes the row `state` so the
				// two outcomes are distinguishable. Adopt on "active" or on
				// an absent state (older server, and the safe direction:
				// keeping material the server has activated can be corrected
				// by another renewal, discarding it cannot be corrected at
				// all); discard only on an explicitly terminal state.
				if state := parseConfirmConflictState(httpErr.Body); isTerminalCertState(state) {
					log.Warn("server reports the pending mTLS certificate is terminally unusable; discarding and keeping the current certificate",
						"certificateId", pendingCertID, "state", state)
					h.clearPendingMTLSCert()
					return
				} else {
					log.Info("mTLS certificate confirmation returned conflict — the server has already activated this certificate; adopting it locally",
						"certificateId", pendingCertID, "state", state)
					h.promotePendingMTLSCert(pendingCert, pendingKey)
					return
				}
			case http.StatusGone:
				// 410: the activation window elapsed server-side and the row
				// was never activated. The server's own sweep revokes it, so
				// this material is genuinely dead — discard it explicitly
				// rather than waiting for the local expiry check to notice.
				log.Warn("pending mTLS certificate's activation window expired server-side; discarding and keeping the current certificate",
					"certificateId", pendingCertID)
				h.clearPendingMTLSCert()
				return
			case http.StatusNotFound:
				// The row does not exist (or belongs to another device):
				// nothing to confirm, ever. Retrying cannot help.
				log.Warn("server does not recognize the pending mTLS certificate; discarding and keeping the current certificate",
					"certificateId", pendingCertID)
				h.clearPendingMTLSCert()
				return
			}
		}
		// Transport failure or any other status: do NOT promote. The old
		// active certificate is untouched; the pending material stays on disk
		// and the next tick/heartbeat retries.
		log.Warn("mTLS certificate confirmation failed; retaining current certificate and will retry",
			"certificateId", pendingCertID, "error", err.Error())
		return
	}
	if !resp.Success {
		log.Warn("mTLS certificate confirmation rejected by server; retaining current certificate",
			"certificateId", pendingCertID, "error", resp.Error)
		return
	}
	if resp.AlreadyActive {
		log.Info("server confirmed this mTLS certificate was already active (idempotent re-confirm); adopting it locally",
			"certificateId", pendingCertID)
	}

	h.promotePendingMTLSCert(pendingCert, pendingKey)
}

// parseConfirmConflictState extracts the certificate row state from a 409
// /renew-cert/confirm body. Returns "" when the body is absent, unparseable,
// or produced by a server that predates the `state` field.
func parseConfirmConflictState(body string) string {
	var parsed api.ConfirmConflictBody
	if err := json.Unmarshal([]byte(body), &parsed); err != nil {
		return ""
	}
	return parsed.State
}

// isTerminalCertState reports whether a server-reported certificate state
// means the pending material can never become this device's identity. Only an
// EXPLICIT terminal state qualifies: an unknown/absent state must fall through
// to adoption, because discarding material the server has already activated is
// unrecoverable while adopting material the server later revokes is not.
func isTerminalCertState(state string) bool {
	return state == "revoked" || state == "pending_revocation"
}

// promotePendingMTLSCert collapses a server-confirmed pending certificate
// into the active fields and clears the pending fields, in a single atomic
// SaveTo write. Called only after ConfirmCertRenewal has already succeeded.
func (h *Heartbeat) promotePendingMTLSCert(certPEM, keyPEM string) {
	expiresStr := ""
	if notAfter, err := mtls.CertificateNotAfter(certPEM); err != nil {
		log.Warn("could not parse promoted mTLS certificate's own expiry; MtlsCertExpires will be stale until the next renewal check",
			"error", err.Error())
	} else {
		expiresStr = notAfter.UTC().Format(time.RFC3339)
	}

	cert, err := mtls.LoadClientCert(certPEM, keyPEM)
	if err != nil {
		log.Error("promoted mTLS cert/key pair failed to load; NOT promoting, keeping current certificate", "error", err.Error())
		return
	}

	token := h.secureToken.Reveal()
	h.mu.Lock()
	// FINAL-REVIEW C4 (inert retry): snapshot every field this write mutates
	// so a failed SaveTo can restore ALL of them. The previous version zeroed
	// the in-memory pending fields BEFORE SaveTo and left them zeroed when the
	// save failed. hasPendingMTLSCert reads those same in-memory fields, so
	// the "will retry" path it logged was inert: reconcilePendingMTLSCert saw
	// no pending certificate and returned immediately, while the disk still
	// held the un-promoted pending state. In-memory and on-disk state now
	// stay identical through a failure, so a resume — this tick's retry or a
	// restart reading the file — genuinely finds the pending material.
	prevCertPEM := h.config.MtlsCertPEM
	prevKeyPEM := h.config.MtlsKeyPEM
	prevExpires := h.config.MtlsCertExpires
	prevPendingCert := h.config.PendingMTLSCertificate
	prevPendingKey := h.config.PendingMTLSPrivateKey
	prevPendingCertID := h.config.PendingMTLSCertificateID
	prevPendingExpiresAt := h.config.PendingMTLSExpiresAt

	h.config.MtlsCertPEM = certPEM
	h.config.MtlsKeyPEM = keyPEM
	if expiresStr != "" {
		h.config.MtlsCertExpires = expiresStr
	}
	h.config.PendingMTLSCertificate = ""
	h.config.PendingMTLSPrivateKey = ""
	h.config.PendingMTLSCertificateID = ""
	h.config.PendingMTLSExpiresAt = time.Time{}
	h.config.AuthToken = token
	saveErr := h.saveConfigLocked()
	h.config.AuthToken = ""
	if saveErr != nil {
		h.config.MtlsCertPEM = prevCertPEM
		h.config.MtlsKeyPEM = prevKeyPEM
		h.config.MtlsCertExpires = prevExpires
		h.config.PendingMTLSCertificate = prevPendingCert
		h.config.PendingMTLSPrivateKey = prevPendingKey
		h.config.PendingMTLSCertificateID = prevPendingCertID
		h.config.PendingMTLSExpiresAt = prevPendingExpiresAt
	}
	h.mu.Unlock()

	if errors.Is(saveErr, errRebindOwnsIdentity) {
		logSkippedStaleSave("a confirmed mTLS certificate")
		return
	}
	if saveErr != nil {
		// The server has ALREADY confirmed/promoted this certificate — only
		// our local disk write failed. Both in-memory and on-disk state have
		// been left holding the pending material, so hasPendingMTLSCert is
		// true and the retry loop (and a restart) will actually resume. The
		// server's confirm is idempotent for an already-active row, so the
		// retry completes rather than 409-looping.
		log.Error("mTLS certificate confirmed by server but promoting it locally failed; will retry", "error", saveErr.Error())
		h.pendingMTLSCertOnDisk.Store(true)
		return
	}

	h.pendingMTLSCertOnDisk.Store(false)
	h.adoptActiveClientCert(cert)
	log.Info("mTLS certificate renewed and confirmed", "expires", expiresStr)
}

// clearPendingMTLSCert discards a pending certificate that can never be
// confirmed (its activation window elapsed). The current active certificate
// is left untouched — this can never make the agent worse off than before
// the renewal attempt.
func (h *Heartbeat) clearPendingMTLSCert() {
	token := h.secureToken.Reveal()
	h.mu.Lock()
	// FINAL-REVIEW C4 (same defect class as promotePendingMTLSCert): restore
	// the in-memory pending fields when SaveTo fails. Zeroing them and leaving
	// them zeroed made hasPendingMTLSCert report "nothing pending" while the
	// disk still held the row, so the "will retry on the next tick" path was
	// inert and the stale pending state survived on disk indefinitely.
	prevPendingCert := h.config.PendingMTLSCertificate
	prevPendingKey := h.config.PendingMTLSPrivateKey
	prevPendingCertID := h.config.PendingMTLSCertificateID
	prevPendingExpiresAt := h.config.PendingMTLSExpiresAt

	h.config.PendingMTLSCertificate = ""
	h.config.PendingMTLSPrivateKey = ""
	h.config.PendingMTLSCertificateID = ""
	h.config.PendingMTLSExpiresAt = time.Time{}
	h.config.AuthToken = token
	err := h.saveConfigLocked()
	h.config.AuthToken = ""
	if err != nil {
		h.config.PendingMTLSCertificate = prevPendingCert
		h.config.PendingMTLSPrivateKey = prevPendingKey
		h.config.PendingMTLSCertificateID = prevPendingCertID
		h.config.PendingMTLSExpiresAt = prevPendingExpiresAt
	}
	h.mu.Unlock()

	if errors.Is(err, errRebindOwnsIdentity) {
		logSkippedStaleSave("a discarded pending mTLS certificate")
		return
	}
	if err != nil {
		log.Error("failed to clear expired pending mTLS certificate from disk; will retry on the next tick", "error", err.Error())
		h.pendingMTLSCertOnDisk.Store(true)
		return
	}
	h.pendingMTLSCertOnDisk.Store(false)
}

func (h *Heartbeat) handleTokenRotation() {
	if !h.tokenRotating.CompareAndSwap(false, true) {
		return
	}
	defer h.tokenRotating.Store(false)

	if h.secureToken == nil || h.secureToken.IsZeroed() {
		log.Error("token rotation requested but no active auth token is available")
		return
	}

	log.Info("agent token rotation requested by server")

	currentToken := h.secureToken.Reveal()
	rotateClient := api.NewClient(h.serverURL(), currentToken, h.config.AgentID)
	rotateResp, err := rotateClient.RotateToken()
	if err != nil {
		log.Error("agent token rotation failed", "error", err.Error())
		return
	}

	if rotateResp.AuthToken == "" {
		log.Error("agent token rotation response missing auth token")
		return
	}
	if rotateResp.WatchdogAuthToken == "" {
		log.Error("agent token rotation response missing watchdog auth token")
		return
	}
	if rotateResp.HelperAuthToken == "" {
		log.Error("agent token rotation response missing helper auth token")
		return
	}

	// Issue #2621 — PERSIST BEFORE COMMIT.
	//
	// The old sequence swapped credentials in memory and only then tried to save,
	// treating a save failure as a log line. Because the server had already
	// committed the new hashes, that log line was the last warning before the
	// device was stranded: the next restart loaded stale credentials and every
	// request 401'd once the grace window closed.
	//
	// Now the server has merely STAGED these credentials — the agent's existing
	// ones are still current server-side. So a failure anywhere below is
	// recoverable: we abort, keep using credentials we know are both durable and
	// valid, and the staged set expires harmlessly.
	if err := config.StagePendingCredentials(
		rotateResp.AuthToken,
		rotateResp.WatchdogAuthToken,
		rotateResp.HelperAuthToken,
	); err != nil {
		// Deliberately NOT swapping the in-memory credentials here. Continuing on
		// unpersisted credentials is exactly the divergence that caused #2621.
		log.Error("agent token rotation aborted — new credentials could not be durably persisted; continuing on the existing durable credentials",
			"error", err.Error())
		return
	}
	h.pendingRotationOnDisk.Store(true)

	// A pre-#2621 server has ALREADY committed these hashes as current — its
	// response carries no confirmationRequired and it has no confirm endpoint.
	// Treating that as a two-phase rotation would be fatal: the confirm would
	// 404, we would never promote locally, and the agent would sit on a
	// credential the server has already demoted — permanently stranded once the
	// grace window closed. So against an old server, promote immediately; the
	// durable write above already happened, which is still strictly better
	// ordering than the code this replaces.
	if !rotateResp.ConfirmationRequired {
		log.Info("server committed the rotation without a confirmation phase (pre-#2621 server); promoting locally")
		h.applyRotatedCredentials(rotateResp.AuthToken, rotateResp.WatchdogAuthToken, rotateResp.HelperAuthToken)
		return
	}

	// The staged set is on disk and verified by readback. Only now is it safe to
	// ask the server to promote it, authenticating WITH the new token — that is
	// the proof of durable possession the server requires.
	if confirmed, terminal := h.confirmTokenRotation(rotateResp.AuthToken); !confirmed {
		// Confirmation failed. Both credential sets are on disk and both are
		// accepted by the server while the staged set lives, so the agent keeps
		// working either way. Startup reconciliation and the heartbeat
		// confirmTokenRotation flag will retry the promotion — unless the server
		// told us the staged set is dead, in which case it has just been
		// discarded and saying "will retry" would be a lie.
		if terminal {
			log.Warn("rotation could not be confirmed and the staged credentials were discarded; agent remains authenticated on its current credentials")
		} else {
			log.Warn("rotation credentials persisted but confirmation failed; will retry — agent remains authenticated on its current credentials")
		}
		return
	}

	h.applyRotatedCredentials(rotateResp.AuthToken, rotateResp.WatchdogAuthToken, rotateResp.HelperAuthToken)
	log.Info("agent token rotated", "rotatedAt", rotateResp.RotatedAt)
}

// confirmTokenRotation runs phase two: it tells the server the staged
// credentials are durably held, which promotes them to current. Returns true
// only on a confirmed promotion.
//
// A failure here is safe by construction — the server keeps the agent's
// previous credentials current until it succeeds — so the caller can simply
// retry later rather than unwinding anything.
func (h *Heartbeat) confirmTokenRotation(newAuthToken string) (confirmed bool, terminal bool) {
	confirmClient := api.NewClient(h.serverURL(), newAuthToken, h.config.AgentID)
	resp, err := confirmClient.ConfirmTokenRotation()
	if err != nil {
		discard := api.IsRotationTerminal(err)
		if !discard && errors.Is(err, api.ErrStagedTokenRejected) {
			// Issue #2773 — a bare 401 does not by itself say the staged set is
			// dead (see api.ErrStagedTokenRejected). Discard only once the
			// current credential is proven to be the server's current one;
			// otherwise the staged copy may be the only credential the server
			// will accept once this device or its tenant is reinstated.
			if !h.currentCredentialProvenCurrent(newAuthToken) {
				log.Warn("staged token was rejected but the current credential could not be proven current; keeping the staged set and retrying",
					"reason", err.Error())
				return false, false
			}
			discard = true
		}
		if discard {
			// The staged set can never be promoted now — it expired, or the server
			// told us (#2894) that it is neither the staged nor the current
			// credential. Drop it so the per-tick retry and startup reconciliation
			// stop asking; the durable current credentials are untouched and still
			// valid. Every other failure — including a conflict the server marked
			// retryable — leaves the staged set on disk to try again.
			log.Warn("pending token rotation can no longer be promoted (expired, superseded or revoked); discarding staged credentials",
				"reason", err.Error())
			if clearErr := config.ClearPendingCredentials(); clearErr != nil {
				// The staged set is still on disk, so leave the per-tick retry armed
				// and let it re-attempt the clear. Report terminal=false so the
				// caller does not log "discarded" about credentials that are still
				// sitting in secrets.yaml — this log line is the only forensic
				// record of the one irreversible action in this flow.
				log.Error("failed to clear unusable staged credentials", "error", clearErr.Error())
				return false, false
			}
			h.pendingRotationOnDisk.Store(false)
			return false, true
		}
		log.Error("agent token rotation confirmation failed", "error", err.Error())
		return false, false
	}

	return resp.Confirmed, false
}

// currentCredentialProvenCurrent reports whether the agent's in-memory current
// token is provably the server's CURRENT agent credential — the precondition
// for discarding a staged set the confirm route answered with a bare 401
// (#2773).
//
// It asks the confirm route itself, authenticated with the current token. That
// route mutates nothing for a token that is already current, and its answers
// are precise:
//   - 200 (`alreadyCurrent`, or the token was the live staged hash and has
//     just been promoted) — current.
//   - 409 `pending_token_required` — current, with some other set staged.
//   - anything else — NOT proven: a 401 (suspended device, inactive tenant,
//     or a token that is no longer accepted at all), `rotation_unresolvable`
//     (it authenticates only as the superseded previous credential, so the
//     server's current one is something else — possibly the staged token), or
//     a transport/5xx failure.
func (h *Heartbeat) currentCredentialProvenCurrent(stagedToken string) bool {
	if h.secureToken == nil || h.secureToken.IsZeroed() {
		return false
	}
	current := h.secureToken.Reveal()
	// After a confirmed promotion whose local write failed, memory already runs
	// on the staged token. Probing with the token that was just rejected would
	// prove nothing.
	if current == "" || current == stagedToken {
		return false
	}
	_, err := api.NewClient(h.serverURL(), current, h.config.AgentID).ConfirmTokenRotation()
	if err == nil {
		return true
	}
	if errors.Is(err, api.ErrPendingTokenRequired) {
		return true
	}
	log.Warn("could not prove the current credential is the server's current one", "reason", err.Error())
	return false
}

// applyRotatedCredentials collapses a confirmed rotation into the agent's
// durable current credentials and refreshes every in-memory consumer.
//
// Called only after the server has confirmed the promotion, so writing these as
// current can no longer diverge from the server's view.
func (h *Heartbeat) applyRotatedCredentials(authToken, watchdogAuthToken, helperAuthToken string) {
	if err := config.PromotePendingCredentials(authToken, watchdogAuthToken, helperAuthToken); err != nil {
		// The server has promoted, and the tokens remain on disk under their
		// pending_* keys, which startup reconciliation reads back. The agent is
		// not stranded, but this file is now in a shape that needs attention.
		log.Error("rotation confirmed by server but promoting staged credentials on disk failed; staged copy is still on disk and the per-tick retry will recover it",
			"error", err.Error())
		// Leave pendingRotationOnDisk set so the retry keeps trying; the server
		// has already promoted, so the reconcile will take the alreadyCurrent
		// path and finish the local write.
	} else {
		h.pendingRotationOnDisk.Store(false)
	}

	h.mu.Lock()
	h.secureToken.Replace(authToken)
	// Keep the in-memory config in step with disk. SaveTo rebuilds secrets.yaml
	// from this struct, so leaving these stale would let an unrelated save (the
	// cert-renewal path calls config.Save) write PRE-rotation watchdog/helper
	// tokens back over the promoted ones. AuthToken stays cleared — secureToken
	// is the authority for it and the struct copy is zeroed after startup.
	h.config.WatchdogAuthToken = watchdogAuthToken
	h.config.HelperAuthToken = helperAuthToken
	h.mu.Unlock()

	// The credentials are known-good — the server just confirmed the promotion.
	// Clearing the auth monitor here matters because this is the ONE repair path
	// that runs while auth-dead: the per-tick reconcile above deliberately sits
	// in front of the ShouldSkip() gate, so an agent that 401'd its way into
	// backoff can fix its token and would otherwise still have to serve out the
	// remaining window before it was allowed to prove it. Without this the wait
	// is bounded only by maxBackoff, which is now 30 minutes rather than 30s.
	if h.authMon != nil {
		h.authMon.RecordSuccess()
	}

	// Notify the watchdog of its role-scoped token so it can use it for failover heartbeats.
	h.sendWatchdogTokenUpdate(watchdogAuthToken)

	// Retain and push the rotated helper token to any connected assist sessions.
	h.setHelperToken(helperAuthToken)
	h.sendHelperTokenUpdate(helperAuthToken)

	if h.wsClient != nil {
		h.wsClient.ForceReconnect()
	}
}

// reconcilePendingRotation recovers a rotation that was interrupted between the
// durable disk write and the server confirmation — the crash window the
// two-phase design is built to survive.
//
// Both credential sets are on disk at that point and the server accepts either
// while the staged set is live, so the agent is never locked out; this just
// finishes the handshake. Safe to call on every startup: it is a no-op when
// there is nothing staged.
func (h *Heartbeat) reconcilePendingRotation() {
	// Share the rotation mutex with handleTokenRotation: a startup reconcile, a
	// heartbeat-triggered reconcile and a fresh rotation can all fire at once,
	// and two concurrent confirms would race the server's compare-and-swap.
	if !h.tokenRotating.CompareAndSwap(false, true) {
		return
	}
	defer h.tokenRotating.Store(false)

	persisted, err := config.ReadPersistedCredentials()
	if err != nil {
		log.Warn("could not read persisted credentials for rotation reconciliation", "error", err.Error())
		return
	}

	if persisted.PendingAuthToken == "" {
		h.pendingRotationOnDisk.Store(false)
		return
	}
	if persisted.PendingWatchdogAuthToken == "" || persisted.PendingHelperAuthToken == "" {
		// An incomplete staged set can never be promoted — the server only ever
		// stages all three together. Drop it rather than confirm a partial set.
		log.Warn("discarding incomplete staged credential set")
		if clearErr := config.ClearPendingCredentials(); clearErr != nil {
			log.Error("failed to clear incomplete staged credentials", "error", clearErr.Error())
		} else {
			h.pendingRotationOnDisk.Store(false)
		}
		return
	}

	// Keep the per-tick retry armed until this rotation actually resolves.
	h.pendingRotationOnDisk.Store(true)

	log.Info("found an unconfirmed credential rotation on disk; resuming confirmation")

	if confirmed, _ := h.confirmTokenRotation(persisted.PendingAuthToken); !confirmed {
		// Either the staged set was just discarded (terminal) or the failure is
		// retryable and it is still on disk for the next tick. confirmTokenRotation
		// has already logged which.
		return
	}

	h.applyRotatedCredentials(
		persisted.PendingAuthToken,
		persisted.PendingWatchdogAuthToken,
		persisted.PendingHelperAuthToken,
	)
	log.Info("resumed credential rotation confirmed and promoted")
}

// skipTickIfAuthDead reports whether this heartbeat tick should be skipped
// because the auth monitor is in an auth-dead backoff window. A skipped tick
// still refreshes the auth-rejected liveness marker: the loop is alive, it is
// just not allowed to talk to the server yet (#2796).
func (h *Heartbeat) skipTickIfAuthDead() bool {
	if h.authMon == nil || !h.authMon.ShouldSkip() {
		return false
	}
	log.Debug("skipping heartbeat tick, auth-dead",
		"backoff", h.authMon.BackoffDuration())
	h.noteAuthRejectedLiveness()
	return true
}

// noteAuthRejectedLiveness tells the watchdog that this agent is running its
// heartbeat loop but the server is rejecting its credentials (#2796).
// LastHeartbeat only advances on HTTP 200, so without this a live agent that
// is correctly backing off reads as wedged: the watchdog restarts it every
// ~10 minutes, each restart resets its in-memory backoff, and once the
// restart budget is gone the watchdog parks in FAILOVER and polls the server
// itself. Written to agent.state AND sent over IPC — the file alone is not
// reliable on AV/EDR-locked hosts (#2763).
func (h *Heartbeat) noteAuthRejectedLiveness() {
	now := time.Now()
	if h.statePath != "" {
		if err := state.UpdateAuthRejected(h.statePath, now); err != nil {
			log.Warn("failed to update state file auth-rejected marker", "error", err.Error())
		}
	}
	if h.sessionBroker == nil {
		return
	}
	sess := h.sessionBroker.PreferredSessionWithScope("watchdog")
	if sess == nil {
		return
	}
	// LastHeartbeat stays empty: this must never read as a successful
	// heartbeat, to this watchdog or to one that predates AuthRejectedAt.
	if err := sess.SendNotify("", ipc.TypeStateSync, ipc.StateSync{
		AgentVersion:     h.agentVersion,
		Connected:        false,
		AuthRejectedAt:   now.Format(time.RFC3339),
		ActiveBackupRuns: h.sessionBroker.ActiveBackupRunCount(),
	}); err != nil {
		// On an AV/EDR-locked host this IPC send is the only liveness
		// channel left, so a failure here must leave a trace.
		log.Warn("failed to send auth-rejected state_sync to watchdog", "error", err.Error())
	}
}

// sendWatchdogStateSync sends a state_sync IPC message to the watchdog
// so it knows the agent's current connectivity and version.
func (h *Heartbeat) sendWatchdogStateSync(lastHeartbeat time.Time) {
	if h.sessionBroker == nil {
		return
	}
	sess := h.sessionBroker.PreferredSessionWithScope("watchdog")
	if sess == nil {
		return
	}
	_ = sess.SendNotify("", ipc.TypeStateSync, ipc.StateSync{
		AgentVersion:  h.agentVersion,
		ConfigHash:    "", // TODO: populate when config hashing is implemented
		Connected:     true,
		LastHeartbeat: lastHeartbeat.Format(time.RFC3339),
		// ActiveBackupRuns lets the watchdog's CheckIPC veto an IPC-failure
		// escalation while a backup is genuinely in flight (D3) instead of
		// killing the backup helper on a transient probe hiccup.
		ActiveBackupRuns: h.sessionBroker.ActiveBackupRunCount(),
	})
}

// sendWatchdogTokenUpdate notifies the watchdog that the agent token was rotated
// so it can update its own copy for failover heartbeats.
func (h *Heartbeat) sendWatchdogTokenUpdate(newToken string) {
	if h.sessionBroker == nil {
		return
	}
	sess := h.sessionBroker.PreferredSessionWithScope("watchdog")
	if sess == nil {
		return
	}
	_ = sess.SendNotify("", ipc.TypeTokenUpdate, ipc.TokenUpdate{
		Token: newToken,
	})
}

func (h *Heartbeat) setHelperToken(token string) {
	h.helperTokenMu.Lock()
	h.helperToken = token
	h.helperTokenMu.Unlock()
}

func (h *Heartbeat) currentHelperToken() string {
	h.helperTokenMu.RLock()
	defer h.helperTokenMu.RUnlock()
	return h.helperToken
}

// shouldPushHelperToken reports whether a session with the given scopes should
// receive the helper token. Only assist-scope sessions qualify; this guards
// against ever sending the helper token to the watchdog or a user helper.
func shouldPushHelperToken(scopes []string) bool {
	for _, s := range scopes {
		if s == ipc.ScopeAssist {
			return true
		}
	}
	return false
}

// pushHelperToken delivers the helper token to a single eligible session and
// recovers from a delivery failure. A missed push after rotation otherwise
// leaves the Helper 401ing against the API with a stale/invalid token, with no
// re-push until it happens to reconnect on its own. On a SendNotify error we
// therefore close the session: closing tears down the connection so the client
// reconnects and re-runs handleHelperSessionAuthenticated, which re-pushes the
// current token. Closing from this goroutine is safe — Session.Close() only
// touches the session's own conn/done (not the broker mutex); the broker's
// RecvLoop unblocks on the closed conn and runs removeSession (which acquires
// b.mu and fires onSessionClosed) for us. Callers must NOT hold b.mu here.
func (h *Heartbeat) pushHelperToken(session *sessionbroker.Session, token string) {
	// ExpiresAt omitted: RotateTokenResponse carries no expiry for the helper token.
	if err := session.SendNotify("", ipc.TypeHelperTokenUpdate, ipc.HelperTokenUpdate{Token: token}); err != nil {
		log.Error("failed to push helper token; closing assist session for reconnect+re-push",
			"sessionId", session.SessionID, "error", err.Error())
		if closeErr := session.Close(); closeErr != nil {
			log.Error("failed to close assist session after token push failure",
				"sessionId", session.SessionID, "error", closeErr.Error())
		}
	}
}

// handleHelperSessionAuthenticated is wired as the broker's
// SessionAuthenticatedHandler. It pushes the current helper token to a freshly
// authenticated assist session.
func (h *Heartbeat) handleHelperSessionAuthenticated(session *sessionbroker.Session) {
	// Endpoint messaging (#8293): resend still-open cards to a (re)started
	// Assist helper. Independent of the token push below.
	h.replayEndpointMessages(session)
	h.announceRestoredRestart()
	// Per-person credential (#13240 W04): its own eligibility and console
	// rules live in principal_tokens.go and OwnerKeyForSession.
	if h.principalTokens != nil {
		h.principalTokens.sessionAuthenticated(session)
	}
	if session == nil || !shouldPushHelperToken(session.AllowedScopes) {
		return
	}
	// #1009: never deliver the device helper token to an assist helper outside
	// the active console session — on a multi-user host that would hand a
	// co-logged-in user org-scoped fleet access. Inert on single-user/non-Windows.
	if h.sessionBroker != nil && !h.sessionBroker.SessionInConsoleSession(session) {
		log.Warn("withholding helper token from non-console assist session",
			"sessionId", session.SessionID, "winSessionId", session.WinSessionID)
		return
	}
	token := h.currentHelperToken()
	if token == "" {
		return
	}
	h.pushHelperToken(session, token)
}

// sendHelperTokenUpdate pushes a (possibly rotated) helper token to all
// connected assist sessions. Recipient eligibility is routed through the single
// authoritative shouldPushHelperToken predicate (the same one used at connect
// time) rather than SessionsWithScope's HasScope alone, whose wildcard match
// would also select a hypothetical "*"-scoped session.
func (h *Heartbeat) sendHelperTokenUpdate(newToken string) {
	if h.sessionBroker == nil || newToken == "" {
		return
	}
	for _, sess := range h.sessionBroker.SessionsWithScope(ipc.ScopeAssist) {
		if !shouldPushHelperToken(sess.AllowedScopes) {
			continue
		}
		// #1009: only the console-session assist helper may receive the token.
		if !h.sessionBroker.SessionInConsoleSession(sess) {
			log.Warn("withholding rotated helper token from non-console assist session",
				"sessionId", sess.SessionID, "winSessionId", sess.WinSessionID)
			continue
		}
		h.pushHelperToken(sess, newToken)
	}
}

func (h *Heartbeat) processCommand(cmd Command) {
	result := h.runTrackedCommand(cmd)

	if result.Status == "duplicate" {
		return
	}
	// #11154: another process reports this result. The journal entry is left
	// in place on purpose (no End): if that process fails and this agent comes
	// back, the restart reports the command failed.
	if result.Status == tools.StatusResultHandedOff {
		log.Info("command result handed to another process; not submitting it", logging.KeyCommandID, cmd.ID)
		return
	}

	wsResult := wsResultOf(cmd, result)
	h.deliverPolled(cmd, result, wsResult, h.storeResult(cmd, wsResult, true))
	// End respects a Pin from a failed outbox write, so a result that could
	// be neither delivered nor persisted leaves its entry for the next start
	// to report.
	h.commandJournal.End(cmd.ID)
	h.commandEnded(cmd.ID)
}

// deliverPolled submits the result of a command from a heartbeat response over
// REST, and falls back to the websocket or the outbox. wsResult is the same
// result as the websocket takes it, and receipt says how it was stored.
func (h *Heartbeat) deliverPolled(cmd Command, result tools.CommandResult, wsResult websocket.CommandResult, receipt resultReceipt) {
	var submitErr *resultSubmitError
	err := h.submitCommandResult(cmd.ID, result)
	switch {
	case err == nil:
		h.onResultAcceptedOverREST(cmd.ID, receipt)
	case errors.As(err, &submitErr) && submitErr.unknownCommand:
		// Every command from a heartbeat response has a server row, so this
		// one is gone. No other route will find it either.
		if h.resultOutbox != nil && h.resultOutbox.DropUnknown(cmd.ID, receipt.gen) {
			h.commandJournal.Settled(cmd.ID)
		}
		h.commandJournal.Acked(cmd.ID)
	default:
		// submitCommandResult already retried; the result is undeliverable
		// over REST for now. Logging alone dropped it and left the row in
		// `sent` until the reaper (#8296) — hand it to the websocket, or to
		// the outbox the next connect replays.
		log.Error("failed to submit command result; falling back to websocket/outbox",
			logging.KeyCommandID, cmd.ID, "error", err.Error())
		h.deliverResultOrOutbox(wsResult)
	}
}

// deliverResultOrOutbox queues result on the live websocket if there is one,
// and otherwise persists it to the outbox for the next connect's replay.
func (h *Heartbeat) deliverResultOrOutbox(result websocket.CommandResult) {
	result.Type = "command_result"
	if h.wsClient != nil {
		err := h.wsClient.SendResult(result)
		if err == nil {
			return
		}
		log.Warn("websocket refused a REST-undeliverable result; persisting it to the outbox",
			"commandId", result.CommandID, "error", err.Error())
	}
	h.preserveUndeliveredResult(result)
}

// resultSubmitError is a definitive non-2xx answer to a REST result submit.
type resultSubmitError struct {
	StatusCode int
	// unknownCommand: the API itself answered that the command does not
	// exist. A bare 404 is not that answer: a reverse proxy gives one while no
	// API process is behind it, and the result must survive that.
	unknownCommand bool
}

// commandNotFoundError is the body of the API's 404 for a command id it has no
// row for. The API side pins it in commandResultReplay.integration.test.ts.
const commandNotFoundError = "Command not found"

func (e *resultSubmitError) Error() string {
	return fmt.Sprintf("submit result failed with status %d", e.StatusCode)
}

func (h *Heartbeat) submitCommandResult(commandID string, result tools.CommandResult) error {
	body, err := json.Marshal(result)
	if err != nil {
		return fmt.Errorf("failed to marshal result: %w", err)
	}

	url := fmt.Sprintf("%s/api/v1/agents/%s/commands/%s/result", h.serverURL(), h.config.AgentID, commandID)
	headers := http.Header{
		"Content-Type":  {"application/json"},
		"Authorization": {h.authHeader()},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	resp, err := httputil.Do(ctx, h.httpClient(), "POST", url, body, headers, h.retryCfg)
	if err != nil {
		return fmt.Errorf("failed to send request: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		submitErr := &resultSubmitError{StatusCode: resp.StatusCode}
		if resp.StatusCode == http.StatusNotFound {
			var body struct {
				Error string `json:"error"`
			}
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			submitErr.unknownCommand = json.Unmarshal(raw, &body) == nil && body.Error == commandNotFoundError
		}
		return submitErr
	}

	log.Info("command completed", logging.KeyCommandID, commandID, "status", result.Status)
	return nil
}

// toWSCommandResult maps an internal tools.CommandResult onto the WebSocket
// wire result, carrying stdout, stderr and the exit code through to the
// server (#2474). The stdout->Result reparse is load-bearing: server handlers
// for discovery, backup, snmp and monitor read the structured `result` field,
// not stdout. Result is set ONLY when stdout parses as JSON — raw text rides
// exclusively in Stdout. Duplicating it into Result would double the payload
// and, for stdout near the executor's 1MB cap, trip the server's 1MB refine
// on `result` and get the whole command_result rejected.
func toWSCommandResult(commandID string, result tools.CommandResult) websocket.CommandResult {
	wsResult := websocket.CommandResult{
		CommandID: commandID,
		Status:    result.Status,
		ExitCode:  result.ExitCode,
		Stdout:    result.Stdout,
		Stderr:    result.Stderr,
		Error:     result.Error,
		// #4026: the typed refusal code must survive too, or the server only
		// ever sees it on the HTTP fallback and keeps classifying by prose.
		ErrorCode: result.ErrorCode,
		// #3525: the cancellation marker must survive this conversion — the
		// WebSocket leg is the primary result channel, and the marker is the
		// only proof that closes a `cancelling` execution as `cancelled`.
		Cancelled:            result.Cancelled,
		CancelledByCommandID: result.CancelledByCommandID,
		// #4609: carried verbatim. Never folded into Result -- see the field
		// comment on tools.CommandResult.RestorePoint.
		RestorePoint: result.RestorePoint,
	}

	// An explicitly-set Result wins. The stdout reparse below stays for the
	// handlers that depend on it (discovery, backup, snmp, monitor read
	// `result`, not stdout) but must never clobber a handler that built a
	// structured payload on purpose — #2698's customFieldWrites envelope is the
	// first such payload on the script path. The Error-suppresses-reparse
	// behavior is unchanged: an errored command's raw stdout must not be
	// mistaken for a successful structured result.
	if result.Result != nil {
		wsResult.Result = result.Result
	} else if result.Error == "" && result.Stdout != "" {
		var jsonResult any
		if err := json.Unmarshal([]byte(result.Stdout), &jsonResult); err == nil {
			wsResult.Result = jsonResult
		}
	}

	return wsResult
}

// HandleCommand processes a command from WebSocket and returns a result
func (h *Heartbeat) HandleCommand(wsCmd websocket.Command) websocket.CommandResult {
	cmd := Command{
		ID:           wsCmd.ID,
		Type:         wsCmd.Type,
		Payload:      wsCmd.Payload,
		RedeliveryOf: wsCmd.RedeliveryOf,
		session:      wsCmd.AgentSession,
		reconcile:    wsCmd.Reconcile,
	}

	if !h.accepting.Load() {
		return h.refuseWhileStopping(cmd, shuttingDownError)
	}
	// #8382 — about to restart for a new identity: refuse new work the
	// restart would cut off, as a shutting-down agent does. Commands that
	// stop work or feed a session already open still run.
	if h.identityIntakePaused() && !admittedDuringIdentityRestart(wsCmd.Type) {
		log.Debug("refusing command, restarting to apply a server-assigned identity",
			logging.KeyCommandID, wsCmd.ID, "type", wsCmd.Type)
		return h.refuseWhileStopping(cmd, identityRestartRefusal)
	}

	cmd.turn = h.takeTurn(cmd)
	defer cmd.turn.leave()
	switch h.admit(&cmd) {
	case ignored:
		return duplicateResult(cmd)
	case duplicate:
		return h.duplicateAnswer(cmd)
	case notRecorded:
		// Not stored first: the disk has just failed, or does not answer.
		refusal := notRun(acceptanceNotRecordedError)
		if !isWSDirectOnlyCommand(cmd.Type) {
			h.twins.Go(func() { h.submitTwin(cmd, refusal, resultReceipt{}) })
		}
		return wsResultOf(cmd, refusal)
	}

	result, fate := h.executeCommandViaPoolReportingDelivery(cmd)
	// #11154: another process reports a handed-off result. No hand-off is
	// armed, so the journal entry survives, and nothing is submitted here; the
	// websocket client drops the marker it is returned.
	handedOff := result.Status == tools.StatusResultHandedOff
	if fate == fateRan && result.Status != "duplicate" && !handedOff {
		// This delivery ran the command, so its hand-off (the websocket
		// client's OnResultHandedOff, right after this returns) is the one
		// that clears the journal entry (#8296).
		h.commandJournal.ExpectHandOff(cmd)
	}

	wsResult := wsResultOf(cmd, result)
	var receipt resultReceipt
	switch {
	case result.Status == "duplicate" || handedOff:
	case fate == fateRan:
		receipt = h.storeResult(cmd, wsResult, true)
	case fate == fateUnfinished:
		// Sent, but not stored: the record of the command is the better one for a
		// restart.
	default:
		var earlier bool
		wsResult, receipt, earlier = h.refusalOrStored(cmd, wsResult)
		h.commandRefused(cmd.ID, result.Error)
		if earlier {
			// The delivery that produced it submits it over REST.
			return wsResult
		}
	}

	if result.Status != "duplicate" && !handedOff && !isEphemeralCommand(cmd.Type) && !isWSDirectOnlyCommand(cmd.Type) {
		h.twins.Go(func() { h.submitTwin(cmd, result, receipt) })
	}

	return wsResult
}

// submitTwin sends over REST a result that also goes over the websocket. Start it
// with h.twins.Go, so that a test can wait for it.
func (h *Heartbeat) submitTwin(cmd Command, result tools.CommandResult, receipt resultReceipt) {
	if err := h.submitCommandResult(cmd.ID, result); err != nil {
		// The stored copy stays, on a 404 too: some commands sent
		// over the websocket (discovery, some backups) have no
		// command row for REST to find, and only the websocket's
		// acknowledgement says their result was taken.
		log.Error("failed to submit command result", logging.KeyCommandID, cmd.ID, "error", err.Error())
		return
	}
	h.onResultAcceptedOverREST(cmd.ID, receipt)
}

// refuseWhileStopping answers a command that arrives when the agent takes no
// new work. A second delivery of a command it has taken on already is not
// refused: that would end the command on the server before its own result gets
// there. For a vendor run (#14818) that result can come from the next agent
// start.
func (h *Heartbeat) refuseWhileStopping(cmd Command, reason string) websocket.CommandResult {
	if h.reportsOwnResultLater(cmd) {
		return websocket.CommandResult{CommandID: cmd.ID, Status: tools.StatusResultHandedOff}
	}
	if journalable(cmd) {
		switch h.commandJournal.Preview(cmd) {
		case cmdstore.DuplicateRunning, cmdstore.ReplayResult, cmdstore.DuplicateDone:
			return h.duplicateAnswer(cmd)
		case cmdstore.IgnoreDisowned:
			h.ignore(cmd, "")
			return duplicateResult(cmd)
		case cmdstore.RunRedelivery:
			// Taken on and refused, not left bound: the next process would run a
			// second copy.
			if _, err := h.commandJournal.Intake(cmd, nil, func() time.Duration { return storeCallWait }, func(decision cmdstore.IntakeDecision) {
				if decision == cmdstore.Run || decision == cmdstore.RunRedelivery {
					h.adopt(cmd)
				}
			}); err != nil {
				log.Warn("could not record that a re-send was refused; a second copy could run after a restart",
					logging.KeyCommandID, cmd.ID, "error", err.Error())
			}
		}
		// From here on no other delivery of it runs either.
		switch h.handled.take(cmd, handledCommand{}) {
		case takenBefore:
			return h.duplicateAnswer(cmd)
		case takenBack:
			h.ignore(cmd, "")
			return duplicateResult(cmd)
		}
		defer h.commandRefused(cmd.ID, reason)
		log.Warn("refusing a command", logging.KeyCommandID, cmd.ID, "type", cmd.Type, "reason", reason)
	}
	answer, _, _ := h.refusalOrStored(cmd, wsResultOf(cmd, notRun(reason)))
	return answer
}

// commandFate says what the result of a command given to a pool stands for.
type commandFate int

const (
	// fateRan: it is the command's own.
	fateRan commandFate = iota
	// fateNeverRan: it is a refusal. The command has not started and never will.
	fateNeverRan
	// fateUnfinished: the agent stops while the command runs.
	fateUnfinished
)

func (h *Heartbeat) executeCommandViaPool(cmd Command) tools.CommandResult {
	result, _ := h.executeCommandViaPoolReportingDelivery(cmd)
	return result
}

// executeCommandViaPoolReportingDelivery is executeCommandViaPool that also
// reports whether the returned result is the one executeCommand produced or a
// synthetic stand-in: pool full, or shutdown overtaking the command. HandleCommand
// needs the distinction for the in-flight journal (#8296) and the command store:
// only a command that is over may have its record closed.
func (h *Heartbeat) executeCommandViaPoolReportingDelivery(cmd Command) (tools.CommandResult, commandFate) {
	// #3525: lifecycle commands BYPASS the worker pool. MaxConcurrentCommands
	// clamps to a floor of 1 (config/validate.go), so a cancel submitted to the
	// pool queues behind the very script it must stop — and once the queue is
	// full Submit rejects it outright with "command rejected, worker pool full".
	// These handlers never spawn long work of their own (a cancel waits at most
	// grace + backstop), so running them off-pool cannot exhaust the host.
	//
	// The caller is already a per-command goroutine: script_cancel is not an
	// ordered command, so websocket dispatchCommand gives it its own goroutine,
	// and the heartbeat poll path spawns one explicitly.
	if isLifecycleCommand(cmd.Type) {
		return h.runTrackedCommand(cmd), fateRan
	}

	// #15000: neither do the commands of a desktop's input or a tunnel's bytes,
	// nor those that end one. The websocket client runs each such stream in a
	// bounded lane of its own (websocket/stream_lanes.go).
	if isStreamLaneCommand(cmd.Type) {
		return h.runStreamLaneCommand(cmd), fateRan
	}

	// Before the pool: a verification's wait in its lane comes out of its
	// budget (#11813).
	cmd = h.stampVerificationReceipt(cmd)
	pool := h.commandPoolFor(cmd.Type)
	if pool == nil {
		cmd.turn.leave()
		return h.executeCommand(cmd), fateRan
	}

	resultCh := make(chan tools.CommandResult, 1)
	// claimed goes to whichever comes first: a worker starting the command, or
	// a stop reporting that it never ran.
	var claimed atomic.Bool
	taken := pool.Submit(func() {
		if claimed.Swap(true) {
			return
		}
		resultCh <- h.runTrackedCommand(cmd)
	})
	cmd.turn.leave()
	if !taken {
		return notRun(poolFullError), fateNeverRan
	}

	// Watchdog: log-only, deliberately NOT a timeout. Some handlers are
	// long-running by design (run_script up to 1h, software installs, patch
	// loops), so failing the command here would race legitimate work. The log
	// flags workers wedged on an unbounded blocking call — each one pins its
	// decoded command payload (up to the 64MB websocket read limit,
	// maxMessageSize in internal/websocket) for the process lifetime and
	// permanently shrinks the pool (issue #2387). Ephemeral commands
	// (terminal/tunnel/desktop data) should complete in milliseconds, so they
	// get a much shorter tier (issue #2400) — still log-only.
	warnAfter := h.commandWarnAfterFor(cmd)
	started := time.Now()
	watchdog := time.NewTimer(warnAfter)
	defer watchdog.Stop()

	for {
		select {
		case result := <-resultCh:
			return result, fateRan
		case <-watchdog.C:
			log.Warn("command still in flight after watchdog interval — handler may be wedged and retaining its payload",
				logging.KeyCommandID, cmd.ID,
				"type", cmd.Type,
				"elapsed", time.Since(started).Round(time.Second).String(),
				"warnAfter", warnAfter.String(),
			)
			watchdog.Reset(warnAfter)
		case <-h.stopChan:
			return h.overtakenByStop(cmd, &claimed, resultCh, shuttingDownError)
		case <-pool.Context().Done():
			return h.overtakenByStop(cmd, &claimed, resultCh, "command execution interrupted during shutdown")
		}
	}
}

// overtakenByStop is the answer to a command that is not over when the agent
// stops. If no worker has started it, none will now.
func (h *Heartbeat) overtakenByStop(cmd Command, claimed *atomic.Bool, resultCh <-chan tools.CommandResult, reason string) (tools.CommandResult, commandFate) {
	select {
	case result := <-resultCh:
		return result, fateRan // it was just in time
	default:
	}
	started := claimed.Swap(true)
	if h.keepResultAtStop(cmd, started, resultCh) {
		return tools.CommandResult{Status: tools.StatusResultHandedOff}, fateUnfinished
	}
	if started {
		return notRun(reason), fateUnfinished
	}
	return notRun(reason), fateNeverRan
}

// keepResultAtStop reports whether cmd, still unfinished as the agent stops,
// must send nothing now: its type's work goes on outside the agent
// (deferredResults), and its own result follows (#14818). The stand-in failure
// would close the run on the server, and the copy in the outbox would make the
// next start's Recover drop the journal entry the real result needs.
//
// The journal entry stays for the next start. Should the command still finish
// in this process, its result goes to the outbox instead.
//
// It is false for a command no worker has started, unless another delivery of
// the same id is the one running.
func (h *Heartbeat) keepResultAtStop(cmd Command, started bool, resultCh <-chan tools.CommandResult) bool {
	if _, ok := deferredResults[cmd.Type]; !ok {
		return false
	}
	if !started {
		return h.reportsOwnResultLater(cmd)
	}
	if h.commandJournal.Running(cmd.ID) {
		log.Info("agent stopping while a command's work continues outside it; its result follows when that work ends",
			logging.KeyCommandID, cmd.ID, "type", cmd.Type)
	} else {
		log.Warn("agent stopping while a command's work continues outside it, with no journal entry; unless it ends before the agent does, only the server's timeout closes it",
			logging.KeyCommandID, cmd.ID, "type", cmd.Type)
	}
	go func() {
		result := <-resultCh
		if result.Status == "duplicate" || result.Status == tools.StatusResultHandedOff {
			return
		}
		late := toWSCommandResult(cmd.ID, result)
		late.Type = "command_result"
		h.preserveUndeliveredResult(late)
		h.commandJournal.End(cmd.ID)
		h.commandEnded(cmd.ID)
	}()
	return true
}

// reportsOwnResultLater reports whether this process is running cmd and its
// type's result may only come from the work itself.
func (h *Heartbeat) reportsOwnResultLater(cmd Command) bool {
	_, ok := deferredResults[cmd.Type]
	return ok && h.commandJournal.Running(cmd.ID)
}

// defaultCommandInFlightWarnAfter is how long a pool-dispatched command may
// run before the dispatch loop logs a wedged-worker warning (and again each
// further interval). Generous on purpose: the longest legitimate handlers
// (scripts capped at executor.MaxTimeout = 1h, patch installs) must not trip
// it in normal operation.
const defaultCommandInFlightWarnAfter = 2 * time.Hour

// defaultEphemeralCommandInFlightWarnAfter is the short watchdog tier for
// ephemeral commands (isEphemeralCommand: terminal_data, tunnel_data, desktop
// input, http_request, ...). Those handlers hand off to an interactive session
// and return in milliseconds, or make one bounded round trip (http_request,
// capped by httpProxyTimeout), so one stuck for a minute is a wedged path —
// worth flagging long before the 2h tier would (issue #2400). Log-only,
// exactly like the default tier: it never fails or kills the command.
const defaultEphemeralCommandInFlightWarnAfter = 60 * time.Second

// commandWarnAfter returns the in-flight watchdog tier for a command type:
// the short ephemeral tier for interactive-session data commands, the
// generous default for everything else. Test overrides on the Heartbeat take
// precedence within their tier.
func (h *Heartbeat) commandWarnAfter(cmdType string) time.Duration {
	if isEphemeralCommand(cmdType) {
		if h.ephemeralCommandInFlightWarnAfter > 0 {
			return h.ephemeralCommandInFlightWarnAfter
		}
		return defaultEphemeralCommandInFlightWarnAfter
	}
	if h.commandInFlightWarnAfter > 0 {
		return h.commandInFlightWarnAfter
	}
	return defaultCommandInFlightWarnAfter
}

// commandWarnAfterFor is commandWarnAfter for a whole command. A
// backup_verify / backup_test_restore waits on the helper for its own
// forward timeout, which scales with the snapshot up to
// backupipc.VerifyMaxCommandTimeout, so it only counts as wedged once that
// wait is over (never earlier than the default tier). A test override still
// takes precedence.
func (h *Heartbeat) commandWarnAfterFor(cmd Command) time.Duration {
	warnAfter := h.commandWarnAfter(cmd.Type)
	if h.commandInFlightWarnAfter > 0 || !isBackupVerificationCommand(cmd.Type) {
		return warnAfter
	}
	if forward := backupVerificationForwardTimeout(cmd.Payload); forward > warnAfter {
		return forward
	}
	return warnAfter
}

// inFlightCommand is one pool-dispatched command currently executing, as
// tracked for the heartbeat wedge gauges (issue #2400).
type inFlightCommand struct {
	started   time.Time
	warnAfter time.Duration
}

// runTrackedCommand executes cmd on the calling goroutine (a pool worker),
// recording it in the in-flight wedge gauges for exactly the duration of its
// execution. Both command-delivery channels go through here — the WebSocket
// dispatch loop (executeCommandViaPool) and the heartbeat-response poll path
// (processCommand) — so the gauges see every pool worker a command occupies,
// and tracking starts when a worker picks the command up, not when it is
// queued behind a backlog.
func (h *Heartbeat) runTrackedCommand(cmd Command) tools.CommandResult {
	key := h.trackInFlight(time.Now(), h.commandWarnAfterFor(cmd))
	defer h.untrackInFlight(key)
	return h.executeCommand(cmd)
}

// trackInFlight records a command dispatch and returns the key to pass to
// untrackInFlight when the dispatch loop exits.
func (h *Heartbeat) trackInFlight(started time.Time, warnAfter time.Duration) uint64 {
	key := h.inFlightSeq.Add(1)
	h.inFlightMu.Lock()
	defer h.inFlightMu.Unlock()
	if h.inFlightCommands == nil {
		h.inFlightCommands = make(map[uint64]inFlightCommand)
	}
	h.inFlightCommands[key] = inFlightCommand{started: started, warnAfter: warnAfter}
	return key
}

func (h *Heartbeat) untrackInFlight(key uint64) {
	h.inFlightMu.Lock()
	defer h.inFlightMu.Unlock()
	delete(h.inFlightCommands, key)
}

// collectAgentRuntime builds the heartbeat's agentRuntime gauge object: the
// Go runtime memory stats (#2389) plus the worker-pool wedge gauges (#2400).
// Extracted from sendHeartbeat so the gauge wiring itself is testable — if
// this stops being called with live tracker data, the gauges silently report
// a permanently-plausible 0/0.
func (h *Heartbeat) collectAgentRuntime(now time.Time) *collectors.RuntimeStats {
	rt := collectors.CollectRuntimeStats()
	rt.CommandsInFlight, rt.CommandsOverdue = h.inFlightCommandStats(now)
	return rt
}

// inFlightCommandStats returns how many pool-dispatched commands are
// currently executing and how many of those are overdue — running longer
// than their watchdog tier. Reported on every heartbeat via the agentRuntime
// gauges so wedged workers are visible fleet-wide (issue #2400).
func (h *Heartbeat) inFlightCommandStats(now time.Time) (inFlight, overdue int) {
	h.inFlightMu.Lock()
	defer h.inFlightMu.Unlock()
	inFlight = len(h.inFlightCommands)
	for _, c := range h.inFlightCommands {
		if now.Sub(c.started) > c.warnAfter {
			overdue++
		}
	}
	return inFlight, overdue
}

// isLifecycleCommand reports whether a command manages OTHER in-flight
// commands and therefore must never be scheduled behind them (#3525). A cancel
// queued behind the script it is meant to stop can only ever fire after that
// script has already finished on its own.
func isLifecycleCommand(cmdType string) bool {
	switch cmdType {
	case tools.CmdScriptCancel, tools.CmdScriptListRunning, tools.CmdNetworkDiagnosticCancel:
		return true
	}
	return false
}

// isStreamLaneCommand reports whether a command belongs to a stream that has a
// lane in the websocket client, or ends one. On the pool, which can be a single
// worker, a stuck stream would hold up terminals and other streams, and a stop
// would queue behind what it must stop.
func isStreamLaneCommand(cmdType string) bool {
	switch cmdType {
	case tools.CmdDesktopInput, tools.CmdDesktopStreamStop, tools.CmdStopDesktop,
		tools.CmdTunnelData, tools.CmdTunnelClose:
		return true
	}
	return false
}

// runStreamLaneCommand runs cmd on the caller's goroutine, with the pool path's
// log line for a handler that may be wedged.
func (h *Heartbeat) runStreamLaneCommand(cmd Command) tools.CommandResult {
	warnAfter := h.commandWarnAfterFor(cmd)
	started := time.Now()
	done := make(chan struct{})
	defer close(done)
	watchdog := time.AfterFunc(warnAfter, func() {
		for {
			select {
			case <-done:
				return
			default:
			}
			log.Warn("command still in flight after watchdog interval — handler may be wedged and retaining its payload",
				logging.KeyCommandID, cmd.ID,
				"type", cmd.Type,
				"elapsed", time.Since(started).Round(time.Second).String(),
				"warnAfter", warnAfter.String(),
			)
			select {
			case <-done:
				return
			case <-time.After(warnAfter):
			}
		}
	})
	defer watchdog.Stop()
	return h.runTrackedCommand(cmd)
}

// isWSDirectOnlyCommand reports whether a command type is ONLY ever
// dispatched WS-direct, i.e. the server never creates a device_commands row
// for it. HandleCommand's HTTP result submission targets
// /api/v1/agents/{id}/commands/{id}/result, which looks the command up in
// device_commands and 404s when there is no row — so for these types the POST
// is guaranteed-doomed log noise on every single dispatch (#5414). The WS
// reply from HandleCommand (plus, for backup, the unsolicited terminal
// backup_result frame and its outbox) is already the authoritative delivery
// channel; nothing server-side reads the HTTP ack for them.
//
// The server exempts WS-direct commands from the 404 by testing whether the
// command id is a non-UUID (routes/agents/commands.ts). backup_run defeats
// that heuristic because its id IS a UUID — jobs/backupWorker.ts reuses the
// backup_jobs row id as the command id.
//
// Membership is per-COMMAND-TYPE and deliberately narrow: it is not "backup
// commands". mssql_backup and hyperv_backup ride this same rowless path from
// backupWorker.ts, but routes/backup/mssql.ts and hyperv.ts ALSO dispatch
// them through executeCommand -> commandQueue, which does insert a
// device_commands row that the HTTP result legitimately acks. Suppressing
// their submission would break that path, so they stay out. backup_run has
// exactly one dispatch site (backupWorker.ts) and never gets a row.
func isWSDirectOnlyCommand(cmdType string) bool {
	return cmdType == tools.CmdBackupRun
}

// isEphemeralCommand reports whether a command is a per-request frame bound to
// a session or tunnel, whose result travels only on the WebSocket:
// HandleCommand sends no REST result for it, it gets the short watchdog tier,
// and it is never journaled.
//
// http_request (#11464) is one Network Proxy request, one per asset a proxied
// device web UI loads. The server's in-memory awaiter (agentCommandAwait)
// takes its result from the WebSocket reply; there is no device_commands row
// (id http-req-<tunnelId>-<uuid>) and the REST result route answers it as a
// no-op, so POSTing it only spent the agent's general rate budget and got its
// heartbeats refused during an asset-heavy page load.
func isEphemeralCommand(cmdType string) bool {
	switch cmdType {
	case tools.CmdTerminalStart, tools.CmdTerminalData, tools.CmdTerminalResize, tools.CmdTerminalStop,
		tools.CmdStartDesktop, tools.CmdStopDesktop,
		tools.CmdDesktopStreamStart, tools.CmdDesktopStreamStop, tools.CmdDesktopInput, tools.CmdDesktopConfig,
		tools.CmdTunnelOpen, tools.CmdTunnelData, tools.CmdTunnelClose,
		tools.CmdHttpRequest:
		return true
	}
	return false
}

// markCommandSeen returns true if this is the first time seeing the command ID.
// It also evicts entries older than 2 minutes to prevent unbounded growth.
func (h *Heartbeat) markCommandSeen(id string) bool {
	h.seenCommandsMu.Lock()
	defer h.seenCommandsMu.Unlock()

	if h.seenCommands == nil {
		h.seenCommands = make(map[string]time.Time)
	}

	if _, seen := h.seenCommands[id]; seen {
		return false
	}

	h.seenCommands[id] = time.Now()

	// Always evict stale entries to prevent unbounded growth.
	// Previously only ran when >100 entries, but the map should stay small.
	if len(h.seenCommands) > 50 {
		cutoff := time.Now().Add(-2 * time.Minute)
		for k, t := range h.seenCommands {
			if t.Before(cutoff) {
				delete(h.seenCommands, k)
			}
		}
	}

	return true
}

// logPerPiece writes a line about a command. For tunnel_data, one command per
// piece of a byte stream, it does so once per tunnel every 10 seconds.
func logPerPiece(cmd Command, write func(msg string, args ...any), msg string) {
	if cmd.Type != tools.CmdTunnelData {
		write(msg)
		return
	}
	tunnelID, _ := cmd.Payload["tunnelId"].(string)
	if ok, held := tunnelLogs.Allow(msg + ":" + tunnelID); ok {
		write(msg, "tunnelId", tunnelID, "moreSinceLastReport", held)
	}
}

// executeCommand runs a command and returns the result.
// Command dispatch is handled via the handler registry in handlers*.go.
func (h *Heartbeat) executeCommand(cmd Command) tools.CommandResult {
	cmdLog := logging.WithCommand(log, cmd.ID, cmd.Type)

	// Deduplicate: skip if we've already seen this command ID
	// (can arrive via both WebSocket and heartbeat response). A command the
	// server tracks went through admit before this, which has settled it.
	//
	// EXCEPTION (#434): start_desktop and stop_desktop are idempotent
	// state-setting commands that the viewer may legitimately re-invoke with
	// the same commandId. The commandId is derived from the viewer's
	// desktop-ws session UUID, which does NOT change across reconnect
	// attempts. When the remote user logs out, the helper process dies, the
	// agent tears down the WebRTC session, and the viewer retries the same
	// start_desktop offer to attach to the new loginwindow helper. If that
	// retry is dedup'd, the handoff silently fails and the viewer countdown
	// expires into "session ended". SessionManager.StartSession enforces
	// single-active-session and tears down any existing session before
	// creating the new one, so re-invocation is safe.
	dedupable := cmd.Type != tools.CmdStartDesktop &&
		cmd.Type != tools.CmdStopDesktop &&
		cmd.Type != tools.CmdDesktopStreamStop

	if dedupable && !cmd.admitted && !h.markCommandSeen(cmd.ID) {
		logPerPiece(cmd, cmdLog.Debug, "skipping duplicate command")
		return tools.CommandResult{
			Status: "duplicate",
		}
	}

	logPerPiece(cmd, cmdLog.Info, "processing command")

	// Past dedupe, so this is the one execution of cmd.ID. Ended by the
	// caller once the result is handed off (onWSResultHandedOff on the
	// websocket path, processCommand on the REST path) — not here, because a
	// result produced but not yet queued or outboxed is still losable (#8296).
	h.commandJournal.Begin(cmd)

	// Audit: command received
	if h.auditLog != nil {
		h.auditLog.Log(audit.EventCommandReceived, cmd.ID, map[string]any{
			"type": cmd.Type,
		})
	}

	// Privilege check (warn-only for now)
	if privilege.RequiresElevation(cmd.Type) && !privilege.IsRunningAsRoot() {
		cmdLog.Warn("command requires elevated privileges but agent is not running as root")
	}

	// Dispatch via handler registry
	result, handled := h.dispatchCommand(cmd)
	if !handled {
		result = tools.CommandResult{
			Status: "failed",
			Error:  fmt.Sprintf("unknown command type: %s", cmd.Type),
		}
	}

	// Audit: command executed
	if h.auditLog != nil {
		h.auditLog.Log(audit.EventCommandExecuted, cmd.ID, map[string]any{
			"type":       cmd.Type,
			"status":     result.Status,
			"durationMs": result.DurationMs,
		})
	}

	return result
}

type patchCommandRef struct {
	ID         string
	Source     string
	ExternalID string
	PackageID  string
	Title      string
	// Category is the catalog category the server sends alongside a stamped
	// restore-point block (#4609 W07); "" when absent. Only the
	// definitions-update checkpoint skip reads it.
	Category string
	// Verified-install inputs (#14130, contract C1). Read only on the
	// verified path, which needs outcomeVerification >= 1 on the command.
	ExpectedVersion  string
	HeldVersions     []string
	RestoreOnMissing bool
}

// patchBeforeInstallFunc runs immediately before one patch is installed — see
// patching.BeforeInstallFunc — with the ref it is installing and the
// provider's own category for it ("" when the provider reports none).
type patchBeforeInstallFunc func(ref patchCommandRef, providerCategory string)

func (h *Heartbeat) executePatchInstallCommand(payload map[string]any, rollback bool) tools.CommandResult {
	return h.executePatchInstall("", payload, rollback, nil)
}

// executePatchInstall is executePatchInstallCommand with the command id (which
// keys verified-install snapshots) and an optional before-install hook
// (install only; rollback never calls it).
func (h *Heartbeat) executePatchInstall(commandID string, payload map[string]any, rollback bool, before patchBeforeInstallFunc) tools.CommandResult {
	start := time.Now()
	if h.patchMgr == nil || len(h.patchMgr.ProviderIDs()) == 0 {
		return tools.NewErrorResult(fmt.Errorf("no patch providers available"), time.Since(start).Milliseconds())
	}

	refs := h.patchRefsFromPayload(payload)
	if len(refs) == 0 {
		return tools.NewErrorResult(fmt.Errorf("no patches provided"), time.Since(start).Milliseconds())
	}

	results := make([]map[string]any, 0, len(refs))
	successCount := 0
	skippedCount := 0
	failedCount := 0
	rebootRequired := false

	for _, ref := range refs {
		installID, resolveErr := h.resolvePatchInstallID(ref)
		if resolveErr != nil {
			failedCount++
			result := patchCommandResultFields(ref, "")
			result["status"] = "failed"
			result["error"] = resolveErr.Error()
			results = append(results, result)
			continue
		}

		if rollback {
			if err := h.patchMgr.Uninstall(installID); err != nil {
				failedCount++
				result := patchCommandResultFields(ref, installID)
				result["status"] = "failed"
				result["error"] = err.Error()
				results = append(results, result)
				continue
			}
			successCount++
			result := patchCommandResultFields(ref, installID)
			result["status"] = "rolled_back"
			results = append(results, result)
			continue
		}

		var hook patching.BeforeInstallFunc
		if before != nil {
			ref := ref
			hook = func(providerCategory string) { before(ref, providerCategory) }
		}

		if verifier, localID, ok := h.verifiedInstallerFor(payload, installID); ok {
			// #14130: read before and after, classify, restore once on
			// missing. Only with outcomeVerification >= 1 from the server.
			req := patching.VerifiedInstallRequest{
				CommandID:        commandID,
				PackageID:        localID,
				ExpectedVersion:  ref.ExpectedVersion,
				HeldVersions:     ref.HeldVersions,
				RestoreOnMissing: ref.RestoreOnMissing,
				PatchRef:         map[string]string{"id": ref.ID, "source": ref.Source, "externalId": ref.ExternalID, "title": ref.Title},
			}
			if hook != nil {
				req.BeforeInstall = func() { hook("") }
			}
			vr := verifier.InstallVerified(req)
			result := patchCommandResultFields(ref, installID)
			switch {
			case vr.Err != nil:
				failedCount++
				result["status"] = "failed"
				result["error"] = vr.Err.Error()
			case vr.Skipped:
				skippedCount++
				result["status"] = "skipped"
				result["skipReason"] = vr.SkipReason
				result["rebootRequired"] = false
				result["message"] = vr.Message
			default:
				successCount++
				rebootRequired = rebootRequired || vr.RebootRequired
				result["status"] = "installed"
				result["rebootRequired"] = vr.RebootRequired
				result["message"] = vr.Message
			}
			addVerifiedOutcomeFields(result, vr)
			results = append(results, result)
			continue
		}

		installResult, err := h.patchMgr.InstallWithHook(installID, hook)
		if err != nil {
			failedCount++
			result := patchCommandResultFields(ref, installID)
			result["status"] = "failed"
			result["error"] = err.Error()
			results = append(results, result)
			continue
		}

		if installResult.Skipped {
			// Nothing to do — already current / no longer offered (#6910).
			// Visible in results[] with its reason, but neither an install
			// nor a failure, so it cannot fail the job or raise an alert.
			skippedCount++
			result := patchCommandResultFields(ref, installID)
			result["status"] = "skipped"
			result["skipReason"] = installResult.SkipReason
			result["rebootRequired"] = false
			result["message"] = installResult.Message
			results = append(results, result)
			continue
		}

		successCount++
		rebootRequired = rebootRequired || installResult.RebootRequired
		result := patchCommandResultFields(ref, installID)
		result["status"] = "installed"
		result["rebootRequired"] = installResult.RebootRequired
		result["message"] = installResult.Message
		results = append(results, result)
	}

	summary := map[string]any{
		"success":        failedCount == 0,
		"installedCount": successCount,
		"skippedCount":   skippedCount,
		"failedCount":    failedCount,
		"rebootRequired": rebootRequired,
		"results":        results,
	}
	if rollback {
		summary["rolledBackCount"] = successCount
	} else if payloadOutcomeVerification(payload) >= 1 {
		summary["outcomeVerification"] = patchOutcomeVerificationVersion
	}

	// Post-install rescan: trigger an immediate patch inventory so the
	// dashboard reflects the new state without waiting up to 15 minutes.
	// Every outcome rescans (#10250): an install or skip means the inventory
	// is stale, and a failure can be too (the update was superseded or the
	// package already moved on), so a failed run must not leave the device on
	// the last scheduled scan. refs is non-empty here, so something was tried.
	log.Info("post-install patch rescan scheduled",
		"installedCount", successCount, "skippedCount", skippedCount, "failedCount", failedCount)
	schedulePostInstallRescan(h, postInstallRescanDelay(runtime.GOOS))

	durationMs := time.Since(start).Milliseconds()
	if failedCount > 0 {
		stdout, _ := json.Marshal(summary)
		return tools.CommandResult{
			Status:     "failed",
			ExitCode:   1,
			Stdout:     string(stdout),
			Error:      fmt.Sprintf("%d patch operations failed", failedCount),
			DurationMs: durationMs,
		}
	}

	return tools.NewSuccessResult(summary, durationMs)
}

// postInstallRescanDelay is how long to wait after a patch command before the
// follow-up inventory scan. macOS softwareupdate keeps working after the
// install call returns, so it gets a full minute; Windows (WUA, winget) and
// Linux installs are synchronous and only need a short settle (#10250).
func postInstallRescanDelay(goos string) time.Duration {
	if goos == "darwin" {
		return 60 * time.Second
	}
	return 5 * time.Second
}

// schedulePostInstallRescan starts the post-install rescan in the background.
// A variable so tests can observe scheduling without running a real scan.
var schedulePostInstallRescan = func(h *Heartbeat, delay time.Duration) {
	go h.runPostInstallRescan(delay)
}

// runPostInstallRescan waits delay (or until shutdown), then sends a fresh
// patch inventory and resets the scheduler's gate.
func (h *Heartbeat) runPostInstallRescan(delay time.Duration) {
	defer func() {
		if r := recover(); r != nil {
			log.Error("post-install patch rescan panicked", "recover", r)
		}
	}()
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		log.Info("post-install patch rescan triggered", "delay", delay.String())
		h.sendPatchInventory()
		// Reset the daily gate so the scheduler doesn't re-scan immediately.
		h.mu.Lock()
		h.lastPatchUpdate = time.Now()
		h.mu.Unlock()
	case <-h.stopChan:
		log.Info("post-install patch rescan cancelled — agent shutting down")
	}
}

func patchCommandResultFields(ref patchCommandRef, installID string) map[string]any {
	result := map[string]any{
		"id":         ref.ID,
		"source":     ref.Source,
		"externalId": ref.ExternalID,
		"packageId":  ref.PackageID,
		"title":      ref.Title,
	}
	if installID != "" {
		result["installId"] = installID
	}
	return result
}

func (h *Heartbeat) patchRefsFromPayload(payload map[string]any) []patchCommandRef {
	refs := make([]patchCommandRef, 0)
	seen := map[string]struct{}{}

	if rawPatches, ok := payload["patches"].([]any); ok {
		for _, item := range rawPatches {
			obj, ok := item.(map[string]any)
			if !ok {
				continue
			}
			ref := patchCommandRef{
				ID:         tools.GetPayloadString(obj, "id", tools.GetPayloadString(obj, "patchId", "")),
				Source:     tools.GetPayloadString(obj, "source", ""),
				ExternalID: tools.GetPayloadString(obj, "externalId", ""),
				PackageID:  tools.GetPayloadString(obj, "packageId", ""),
				Title:      tools.GetPayloadString(obj, "title", ""),
				Category:   tools.GetPayloadString(obj, "category", ""),

				ExpectedVersion:  tools.GetPayloadString(obj, "expectedVersion", ""),
				HeldVersions:     tools.GetPayloadStringSlice(obj, "heldVersions"),
				RestoreOnMissing: tools.GetPayloadBool(obj, "restoreOnMissing", false),
			}
			key := fmt.Sprintf("%s|%s|%s", ref.ID, ref.Source, ref.ExternalID)
			if key == "||" {
				continue
			}
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
			refs = append(refs, ref)
		}
	}

	for _, id := range tools.GetPayloadStringSlice(payload, "patchIds") {
		// Skip if this ID was already added via the patches array (which has
		// richer source/externalId info). The patches array uses a composite
		// key for dedup, so check all existing refs by ID directly.
		alreadyHave := false
		for _, existing := range refs {
			if existing.ID == id {
				alreadyHave = true
				break
			}
		}
		if alreadyHave {
			continue
		}
		key := fmt.Sprintf("%s||", id)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		refs = append(refs, patchCommandRef{ID: id})
	}

	return refs
}

func (h *Heartbeat) resolvePatchInstallID(ref patchCommandRef) (string, error) {
	if h.patchMgr == nil {
		return "", fmt.Errorf("patch manager unavailable")
	}

	if provider, local, ok := splitPatchID(ref.ID); ok && h.patchMgr.HasProvider(provider) {
		return provider + ":" + local, nil
	}
	// Windows Update identities are device-observed: externalID is what THIS
	// endpoint's own scan reported — the KB article when Windows exposes one,
	// and the raw WUA UpdateID when it does not (driver and feature updates
	// carry no KBArticleIDs). packageID is global catalog metadata that the API
	// fills once and never rewrites, so it can carry a selector written by a
	// different device, in a different tenant, for a different revision. Resolve
	// the observed identity and fall back to packageID only when this device
	// reported no external identity at all. WUA findUpdate matches both an exact
	// UpdateID and a KB article against this device's currently applicable
	// updates, so either form resolves against what is installable here.
	if strings.EqualFold(strings.TrimSpace(ref.Source), "microsoft") && h.patchMgr.HasProvider("windows-update") {
		if local := windowsUpdateLocalID(ref.ExternalID); local != "" {
			return "windows-update:" + local, nil
		}
	}
	if provider, local, ok := splitPatchID(ref.ExternalID); ok {
		switch provider {
		case "microsoft", "apple", "linux", "third_party", "custom":
		case "dnf":
			if h.patchMgr.HasProvider("yum") {
				return "yum:" + local, nil
			}
		default:
			if h.patchMgr.HasProvider(provider) {
				if (provider == "apt" || provider == "yum") && strings.Contains(local, "@") {
					return provider + ":" + strings.SplitN(local, "@", 2)[0], nil
				}
				return provider + ":" + local, nil
			}
		}
	}

	providerID := h.providerForPatchRef(ref)
	if providerID == "" {
		providerID = h.patchMgr.DefaultProviderID()
	}
	if providerID == "" {
		return "", fmt.Errorf("no provider available for patch %q", ref.ID)
	}

	localID := patchLocalID(ref)
	if localID == "" {
		return "", fmt.Errorf("unable to resolve local patch identifier for %q", ref.ID)
	}

	return providerID + ":" + localID, nil
}

// windowsUpdateLocalID normalizes the device-observed Windows Update selector
// carried in a patch ref's externalID. It returns "" when externalID is empty
// or is qualified for some other provider (e.g. "chocolatey:googlechrome") so
// that those refs keep their existing provider routing below.
func windowsUpdateLocalID(externalID string) string {
	value := strings.TrimSpace(externalID)
	if value == "" {
		return ""
	}
	if provider, local, ok := splitPatchID(value); ok {
		switch strings.ToLower(strings.TrimSpace(provider)) {
		case "microsoft", "windows-update":
			// A three-part "source:local:extra" externalID keeps only the local
			// identity, matching patchLocalID's existing handling of that shape.
			value = strings.TrimSpace(local)
			if head, _, found := strings.Cut(value, ":"); found {
				value = strings.TrimSpace(head)
			}
		default:
			return ""
		}
	}
	if value == "" {
		return ""
	}
	if isWindowsKBID(value) {
		return strings.ToUpper(value)
	}
	return value
}

func isWindowsKBID(value string) bool {
	value = strings.ToUpper(strings.TrimSpace(value))
	if !strings.HasPrefix(value, "KB") || len(value) == 2 {
		return false
	}
	for _, r := range value[2:] {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func (h *Heartbeat) providerForPatchRef(ref patchCommandRef) string {
	source := strings.ToLower(strings.TrimSpace(ref.Source))
	switch source {
	case "microsoft":
		if h.patchMgr.HasProvider("windows-update") {
			return "windows-update"
		}
		if h.patchMgr.HasProvider("chocolatey") {
			return "chocolatey"
		}
	case "apple":
		if externalLooksLikeHomebrew(ref.ExternalID) && h.patchMgr.HasProvider("homebrew") {
			return "homebrew"
		}
		if h.patchMgr.HasProvider("apple-softwareupdate") {
			return "apple-softwareupdate"
		}
		if h.patchMgr.HasProvider("homebrew") {
			return "homebrew"
		}
	case "linux":
		if h.patchMgr.HasProvider("apt") {
			return "apt"
		}
		if h.patchMgr.HasProvider("yum") {
			return "yum"
		}
	case "third_party":
		for _, providerID := range []string{"homebrew", "chocolatey", "apt", "yum"} {
			if h.patchMgr.HasProvider(providerID) {
				return providerID
			}
		}
	}

	if provider, _, ok := splitPatchID(ref.ExternalID); ok && h.patchMgr.HasProvider(provider) {
		return provider
	}
	if provider, _, ok := splitPatchID(ref.ID); ok && h.patchMgr.HasProvider(provider) {
		return provider
	}

	return ""
}

func splitPatchID(value string) (string, string, bool) {
	parts := strings.SplitN(strings.TrimSpace(value), ":", 2)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return "", "", false
	}
	return parts[0], parts[1], true
}

func patchLocalID(ref patchCommandRef) string {
	if _, local, ok := splitPatchID(ref.PackageID); ok {
		return local
	}
	if ref.PackageID != "" {
		return ref.PackageID
	}
	if _, local, ok := splitPatchID(ref.ExternalID); ok {
		prefix, _, _ := splitPatchID(ref.ExternalID)
		if (prefix == "apt" || prefix == "yum") && strings.Contains(local, "@") {
			return strings.SplitN(local, "@", 2)[0]
		}
		parts := strings.SplitN(ref.ExternalID, ":", 3)
		if len(parts) == 3 && isSourcePrefix(parts[0]) && parts[1] != "" {
			return parts[1]
		}
		return local
	}
	if _, local, ok := splitPatchID(ref.ID); ok {
		prefix, _, _ := splitPatchID(ref.ID)
		if (prefix == "apt" || prefix == "yum") && strings.Contains(local, "@") {
			return strings.SplitN(local, "@", 2)[0]
		}
		return local
	}
	if ref.ExternalID != "" {
		return ref.ExternalID
	}
	if ref.ID != "" {
		return ref.ID
	}
	return ref.Title
}

func externalLooksLikeHomebrew(externalID string) bool {
	prefix, _, ok := splitPatchID(externalID)
	if !ok {
		return false
	}
	return prefix == "homebrew" || prefix == "brew" || prefix == "cask"
}

func isSourcePrefix(prefix string) bool {
	switch strings.ToLower(prefix) {
	case "microsoft", "apple", "linux", "third_party", "custom":
		return true
	default:
		return false
	}
}

func errorString(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// handleWatchdogUpgrade swaps the on-disk breeze-watchdog binary to
// targetVersion and restarts the watchdog service. Invoked when the server sets
// watchdogUpgradeTo in the heartbeat response (it does so only after a watchdog
// failover heartbeat told it the on-disk watchdog is behind the latest
// published watchdog component). Mirrors the helper-upgrade flow's security
// posture: refuses to install a watchdog OLDER than the running agent so a
// compromised/replayed control-plane response can't push a known-vulnerable,
// validly-signed older watchdog. The actual binary fetch is signature- and
// checksum-verified by the updater against the signed release manifest.
func (h *Heartbeat) handleWatchdogUpgrade(targetVersion string) {
	defer observability.Recoverer("heartbeat.handleWatchdogUpgrade")

	if targetVersion == "" {
		return
	}

	// A watchdog that is not REGISTERED cannot be fixed by the swap below
	// (Windows OpenService fails; Unix never writes the unit) and must not be
	// retried on its uncapped in-memory cooldown. ensureWatchdog owns that
	// case — bounded, persisted, opt-out aware — and runs before the
	// auto-update early return so disabled_by_policy can be reported.
	if h.watchdogEnsure != nil && h.ensureWatchdog(targetVersion) {
		return
	}

	if !h.autoUpdate() {
		log.Info("watchdog upgrade available but auto_update is disabled",
			"targetVersion", targetVersion)
		return
	}

	// SECURITY: the target always originates from the control plane and must
	// be a real release semver, and must not be OLDER than the running
	// agent. The signed manifest only binds manifest.Release == requested
	// version, so a compromised/MITM'd control plane could otherwise replay
	// a malformed target or an older, validly-signed, known-vulnerable
	// watchdog. The watchdog ships in lockstep with the agent, so the
	// running agent's version is a safe floor — routed through
	// InstalledComponentCurrent (not MainAgentCurrent), so an agent "dev"
	// build does NOT waive this guard the way it does for its own
	// self-update. (Note: the target normally EQUALS the agent version —
	// both at latest — which is exactly when a stale watchdog needs
	// swapping, so equality must NOT be treated as a no-op.)
	if decision := watchdogUpgradeDecision(targetVersion, h.agentVersion); !decision.Allowed {
		log.Error("SECURITY: refusing server-directed watchdog upgrade",
			"agentVersion", h.agentVersion, "targetVersion", targetVersion, "reason", decision.Reason)
		return
	}

	// Dedupe / throttle: the server re-sends watchdogUpgradeTo every heartbeat
	// until a watchdog failover heartbeat reports the new version, but a healthy
	// watchdog doesn't heartbeat — so guard against re-swapping on a loop.
	h.watchdogUpgradeMu.Lock()
	if h.watchdogInstalledVersion == targetVersion {
		h.watchdogUpgradeMu.Unlock()
		return // already installed this target this run
	}
	if h.watchdogLastAttemptVer == targetVersion &&
		time.Since(h.watchdogLastAttemptAt) < watchdogUpgradeRetryCooldown {
		h.watchdogUpgradeMu.Unlock()
		log.Debug("watchdog upgrade recently attempted; backing off",
			"targetVersion", targetVersion)
		return
	}
	// #7516: a deterministic artifact failure grows the wait past the flat
	// cooldown above, exponentially per target.
	if _, active := h.artifactBackoff.Remaining(artifactComponentWatchdog, targetVersion); active {
		h.watchdogUpgradeMu.Unlock()
		log.Debug("watchdog upgrade skipped: this version's artifact recently failed verification; backing off",
			"targetVersion", targetVersion)
		return
	}
	h.watchdogLastAttemptVer = targetVersion
	h.watchdogLastAttemptAt = time.Now()
	h.watchdogUpgradeMu.Unlock()

	if !h.watchdogUpgradeInProgress.CompareAndSwap(false, true) {
		log.Debug("watchdog upgrade already in progress", "targetVersion", targetVersion)
		return
	}
	defer h.watchdogUpgradeInProgress.Store(false)
	lease, acquired := updater.TryBeginProcessMutation("watchdog-update")
	if !acquired {
		log.Debug("watchdog upgrade deferred, another component mutation is active", "targetVersion", targetVersion)
		return
	}
	defer lease.Release()

	install := h.watchdogInstaller
	if install == nil {
		install = h.installAndRestartWatchdog
	}

	log.Info("watchdog upgrade requested", "targetVersion", targetVersion)
	if err := install(targetVersion); err != nil {
		// Leave watchdogInstalledVersion unset so a transient failure retries
		// after the cooldown rather than every tick. install() -> ...
		// -> downloadWatchdogBinary is a netpolicy-enforced download; see
		// SafeDownloadErrorFields for why err.Error() must not be logged
		// directly.
		key, value := updater.SafeDownloadErrorFields(err)
		if updater.IsDeterministicArtifactFailure(err) {
			n, delay := h.artifactBackoff.NoteFailure(artifactComponentWatchdog, targetVersion)
			log.Error("failed to update watchdog: the artifact the server serves for this version does not verify; backing off",
				"targetVersion", targetVersion, "consecutiveFailures", n, "retryAfter", delay.String(), key, value)
			return
		}
		log.Error("failed to update watchdog", "targetVersion", targetVersion, key, value)
		return
	}
	h.artifactBackoff.Clear(artifactComponentWatchdog)
	h.watchdogUpgradeMu.Lock()
	h.watchdogInstalledVersion = targetVersion
	h.watchdogUpgradeMu.Unlock()
	log.Info("watchdog upgrade applied", "targetVersion", targetVersion)
}

// watchdogUpgradeRetryCooldown bounds how often a FAILING watchdog upgrade
// target is retried. A successful install is deduped permanently for the
// process lifetime via watchdogInstalledVersion; this only throttles repeated
// failures so a stuck device doesn't re-download + restart the watchdog service
// every heartbeat.
const watchdogUpgradeRetryCooldown = 30 * time.Minute

// downloadWatchdogBinary fetches the watchdog component at targetVersion to a
// temp file using the standard updater download path, which verifies the
// Ed25519 release-manifest signature AND the SHA-256 file checksum before
// returning. The caller owns the returned temp file (must remove it) and is
// responsible for the platform-specific swap + service restart. Shared across
// the per-OS installAndRestartWatchdog implementations so the trust-verified
// download lives in one place.
func (h *Heartbeat) downloadWatchdogBinary(targetVersion string) (string, error) {
	return h.newWatchdogUpdater("").DownloadBinary(targetVersion)
}

// newWatchdogUpdater builds the authenticated watchdog-component updater.
// tempDir "" downloads to the OS temp dir.
func (h *Heartbeat) newWatchdogUpdater(tempDir string) *updater.Updater {
	return updater.New(&updater.Config{
		ServerURL:                   h.serverURL,
		BackupServerURL:             h.backupServerURL(),
		AuthToken:                   h.secureToken,
		CurrentVersion:              h.agentVersion,
		Component:                   "watchdog",
		PinnedManifestPubKeys:       h.pinnedManifestPubKeys(),
		RequireManifestSigningKeyID: h.requireManifestSigningKeyID(),
		TempDir:                     tempDir,
	})
}

// handleUpgrade performs an auto-update to the specified version.
// A 30-minute watchdog context prevents the upgradeInProgress flag from
// being stuck indefinitely if the update hangs.
func (h *Heartbeat) handleUpgrade(targetVersion string) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()

	done := make(chan struct{})
	go func() {
		defer close(done)
		defer observability.Recoverer("heartbeat.upgrade")
		h.doUpgrade(targetVersion)
	}()

	select {
	case <-done:
		// Upgrade goroutine finished normally. A successful handoff
		// blocks until process exit, so every return here is a retry.
		h.finishSeedAttempt(targetVersion)
		h.upgradeInProgress.Store(false)
	case <-ctx.Done():
		h.seedUpgradeExpired.Store(true)
		log.Error("upgrade watchdog timeout exceeded; upgrade goroutine still running, blocking new attempts", "targetVersion", targetVersion)
		// Do NOT clear upgradeInProgress -- the goroutine is still alive.
		// It will remain blocked until the process restarts.
	}
}

// prefetchUserHelper pre-downloads breeze-user-helper.exe so the upgrade-restart
// script can drop it alongside the new agent binary. Returns nil when the
// helper is not applicable (non-Windows) or could not be fetched (404 for
// pre-#816 releases, network errors, checksum mismatches, manifest signature
// failure, etc.). Callers proceed with an agent-only upgrade in that case —
// non-fatal by design (issue #816).
//
// Without this prefetch, in-place upgrades produce an agent install missing
// the user-helper (only the MSI installer ever placed it on disk before #816),
// the HelperLifecycleManager falls through to a `breeze-agent.exe user-helper`
// fallback every ~30s, and orphaned processes accumulate during heartbeat
// goroutine wedges until the service dies.
//
// ANY download failure is non-fatal — we log a WARN and return nil. This is
// intentional and covers more than just 404s:
//
//	(a) pre-#816 releases legitimately lack the user-helper artifact, so we
//	    don't want to block their upgrades, and
//	(b) we'd rather degrade than fail an agent upgrade on a transient
//	    helper-fetch glitch.
//
// `currentVersion` is included in the WARN so operators can tell the
// "legitimately pre-#816, ignore" case apart from the "this release SHOULD
// have shipped the artifact, something's broken" case.
func (h *Heartbeat) prefetchUserHelper(targetVersion, binaryPath string) *updater.BinaryPair {
	goos := h.userHelperGOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	if goos != "windows" {
		return nil
	}

	// #7516: a target whose user-helper artifact recently failed verification
	// would fail the same way again; skip it (agent-only, as on any failure)
	// until its backoff lifts. A new target is fetched immediately.
	if _, active := h.artifactBackoff.Remaining(artifactComponentUserHelper, targetVersion); active {
		log.Debug("user-helper prefetch skipped: this version's artifact recently failed verification; proceeding with agent-only upgrade",
			"targetVersion", targetVersion)
		return nil
	}

	download := h.userHelperDownloader
	if download == nil {
		helperCfg := &updater.Config{
			ServerURL:                   h.serverURL,
			BackupServerURL:             h.backupServerURL(),
			AuthToken:                   h.secureToken,
			CurrentVersion:              h.agentVersion,
			Component:                   "user-helper",
			PinnedManifestPubKeys:       h.pinnedManifestPubKeys(),
			RequireManifestSigningKeyID: h.requireManifestSigningKeyID(),
		}
		helperUpdater := updater.New(helperCfg)
		download = helperUpdater.DownloadBinary
	}

	tempPath, dlErr := download(targetVersion)
	if dlErr != nil {
		if updater.IsDeterministicArtifactFailure(dlErr) {
			h.artifactBackoff.NoteFailure(artifactComponentUserHelper, targetVersion)
		}
		key, value := updater.SafeDownloadErrorFields(dlErr)
		log.Warn(
			"user-helper download failed; proceeding with agent-only upgrade",
			"currentVersion", h.agentVersion,
			"targetVersion", targetVersion,
			key, value,
		)
		return nil
	}
	h.artifactBackoff.Clear(artifactComponentUserHelper)

	pair := &updater.BinaryPair{
		Temp:   tempPath,
		Target: filepath.Join(filepath.Dir(binaryPath), "breeze-user-helper.exe"),
	}
	log.Info(
		"pre-downloaded user-helper for restart-helper swap",
		"temp", pair.Temp,
		"target", pair.Target,
	)
	return pair
}

// reconcileUserHelper self-heals a Windows agent whose breeze-user-helper.exe
// sibling is missing from disk, decoupled from any version upgrade. The MSI
// installer and the in-place upgrade prefetch (see prefetchUserHelper) are the
// only two vectors that ever place the helper, so an agent installed via a
// vector that skips it (direct-exe enrollment, pre-#816 MSI) and already at the
// latest version has no path to acquire it — it falls back to spawning
// breeze-agent.exe as the helper every ~30s, which is unstable (issue #816
// follow-up). This reconciliation closes that gap: if the helper is absent next
// to the agent, fetch the matching CURRENT version via the user-helper update
// component and drop it in. All failure modes are non-fatal — we log and return
// so a fetch glitch never wedges the heartbeat.
func (h *Heartbeat) reconcileUserHelper(binaryPath string) {
	goos := h.userHelperGOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	if goos != "windows" {
		// macOS/Linux have no sibling helper binary — the helper runs as a
		// breeze-agent subcommand — so there is nothing to reconcile.
		return
	}

	helperPath := filepath.Join(filepath.Dir(binaryPath), "breeze-user-helper.exe")
	switch fi, statErr := os.Stat(helperPath); {
	case statErr == nil && fi.Size() > 0:
		// Present and non-empty — nothing to heal. If we'd been failing (e.g.
		// the helper was restored out-of-band via dev_update / MSI repair /
		// manual copy), clear the consecutive-failure counter so a later
		// transient failure starts fresh rather than from a stale high count.
		if prev := h.userHelperReconcileFailures.Swap(0); prev >= userHelperReconcilePersistentThreshold {
			log.Info("user-helper present again after persistent reconcile failures", "previousFailures", prev)
		}
		return
	case statErr == nil:
		// Present but zero-length: a previous install was interrupted mid-write
		// (or an external truncation). Treat as absent and re-fetch — otherwise
		// the corpse blocks self-heal forever, since the spawn would load a
		// broken binary. (The atomic install path makes us-produced truncation
		// impossible, so this is defense-in-depth against external causes.)
		log.Warn("user-helper reconciliation: helper present but zero-length, re-fetching",
			"path", helperPath)
	case !os.IsNotExist(statErr):
		// An unexpected stat error (permissions, transient IO) is not a
		// confirmed absence — don't risk fetching/clobbering over a binary we
		// merely couldn't read.
		log.Warn("user-helper reconciliation: cannot stat helper, skipping this tick",
			"path", helperPath, "error", statErr.Error())
		return
	}

	// Fetch the binary matching the CURRENTLY-installed agent version, not
	// "latest". The helper shares the agent's IPC protocol and behavior, so it
	// must track the running agent — pulling a newer release's helper risks a
	// protocol/behavior skew against the older agent still in place. (Note: the
	// broker's hash allowlist is content-based, not version-gated —
	// installUserHelperBinary copies then RefreshAllowedHashes admits whatever
	// landed on disk — so the allowlist is NOT the reason to prefer current.)
	download := h.userHelperDownloader
	if download == nil {
		helperCfg := &updater.Config{
			ServerURL:                   h.serverURL,
			BackupServerURL:             h.backupServerURL(),
			AuthToken:                   h.secureToken,
			CurrentVersion:              h.agentVersion,
			Component:                   "user-helper",
			PinnedManifestPubKeys:       h.pinnedManifestPubKeys(),
			RequireManifestSigningKeyID: h.requireManifestSigningKeyID(),
		}
		download = updater.New(helperCfg).DownloadBinary
	}

	tempPath, dlErr := download(h.agentVersion)
	if dlErr != nil {
		// Non-fatal: a transient fetch failure (network, server hiccup) should
		// not wedge the heartbeat. The next reconcile tick retries. A version
		// whose user-helper artifact genuinely doesn't exist (pre-#816 release)
		// would 404 every tick — noteUserHelperReconcileFailure escalates that
		// from WARN to a distinct ERROR so it doesn't loop silently forever.
		h.noteUserHelperReconcileFailure("download_failed", dlErr)
		return
	}
	defer func() { _ = os.Remove(tempPath) }()

	install := h.userHelperInstaller
	if install == nil {
		install = func(temp, ip, ver string) error {
			_, err := h.installUserHelperBinary(temp, ip, ver)
			return err
		}
	}
	if err := install(tempPath, helperPath, h.agentVersion); err != nil {
		h.noteUserHelperReconcileFailure("install_failed", err)
		return
	}
	if prev := h.userHelperReconcileFailures.Swap(0); prev >= userHelperReconcilePersistentThreshold {
		log.Info("user-helper reconciliation recovered after persistent failures", "previousFailures", prev)
	}
	log.Info("user-helper reconciliation: installed missing helper binary",
		"path", helperPath, "version", h.agentVersion)
	// The task that starts it may have gone with it (#12580): check now
	// rather than at the next scheduled check.
	h.kickUserHelperTaskCheck()
}

// userHelperReconcilePersistentThreshold is the consecutive-failure count at
// which reconcileUserHelper escalates from a routine WARN to a distinct ERROR
// (~2h at the 30-min reconcile cadence). userHelperReconcileReLogEvery re-emits
// the ERROR periodically thereafter (~daily) so a stuck device stays visible
// without logging every tick.
const (
	userHelperReconcilePersistentThreshold = 4
	userHelperReconcileReLogEvery          = 48
)

// noteUserHelperReconcileFailure records a consecutive reconcile failure and
// logs it at a level that escalates with persistence: WARN on the first, ERROR
// once the failure count crosses the threshold (and periodically after), DEBUG
// in between so a permanently-unfetchable helper doesn't spam an indistinct
// WARN every tick. The ERROR carries a stable reason + consecutiveFailures so
// fleet telemetry can GROUP BY and alert on it.
func (h *Heartbeat) noteUserHelperReconcileFailure(reason string, err error) {
	// reason=="download_failed" is a netpolicy-enforced download error (see
	// SafeDownloadErrorFields); reason=="install_failed" is a local
	// file/broker error with no URL risk. Applying the same helper to both is
	// safe — a non-network error falls through to its unchanged Error() text.
	key, value := updater.SafeDownloadErrorFields(err)
	n := h.userHelperReconcileFailures.Add(1)
	switch {
	case n >= userHelperReconcilePersistentThreshold &&
		(n == userHelperReconcilePersistentThreshold || n%userHelperReconcileReLogEvery == 0):
		log.Error("user-helper reconciliation persistently failing — device cannot self-heal its missing helper",
			"reason", reason, "consecutiveFailures", n,
			"currentVersion", h.agentVersion, key, value)
	case n == 1:
		log.Warn("user-helper reconciliation failed; will retry on a later tick",
			"reason", reason, "consecutiveFailures", n,
			"currentVersion", h.agentVersion, key, value)
	default:
		log.Debug("user-helper reconciliation still failing",
			"reason", reason, "consecutiveFailures", n, key, value)
	}
}

// reconcileUserHelperFromExecutable is the production entry point for
// reconcileUserHelper: it resolves the running agent's on-disk path (following
// symlinks) and delegates. Split out so reconcileUserHelper stays a pure
// function of an injected binaryPath for testing.
func (h *Heartbeat) reconcileUserHelperFromExecutable() {
	if runtime.GOOS != "windows" {
		return
	}
	binaryPath, err := os.Executable()
	if err != nil {
		log.Warn("user-helper reconciliation: cannot resolve executable path", "error", err.Error())
		return
	}
	if resolved, symErr := filepath.EvalSymlinks(binaryPath); symErr == nil {
		binaryPath = resolved
	}
	h.reconcileUserHelper(binaryPath)
}

// untrustedReleaseRetryCooldown bounds how often an upgrade target the server
// has already refused to serve (HTTP 409, updater.ErrUntrustedRelease) is
// retried. The condition is terminal for that version — no amount of retrying
// on the device can produce a signed manifest — but it is not permanent: an
// operator re-registering the version with a signed manifest must recover
// automatically, so this is a cooldown rather than a hard disable (unlike
// ErrReadOnlyFS, which calls setAutoUpdate(false)). Mirrors
// watchdogUpgradeRetryCooldown. Issue #3544, where every device in a fleet
// re-attempted the same doomed upgrade every ~60s indefinitely.
const untrustedReleaseRetryCooldown = 30 * time.Minute

// untrustedReleaseBackoffActive reports whether targetVersion was already
// refused as untrusted within the cooldown window. Tracked per version so a
// NEW upgrade target is always attempted immediately.
func (h *Heartbeat) untrustedReleaseBackoffActive(targetVersion string) bool {
	h.untrustedReleaseMu.Lock()
	defer h.untrustedReleaseMu.Unlock()
	return h.untrustedReleaseVer == targetVersion &&
		time.Since(h.untrustedReleaseAt) < untrustedReleaseRetryCooldown
}

// noteUntrustedRelease starts (or restarts) the cooldown for targetVersion.
func (h *Heartbeat) noteUntrustedRelease(targetVersion string) {
	h.untrustedReleaseMu.Lock()
	defer h.untrustedReleaseMu.Unlock()
	h.untrustedReleaseVer = targetVersion
	h.untrustedReleaseAt = time.Now()
}

// codeSignatureRetryCooldown bounds how often an upgrade target whose staged
// binary failed macOS code-signature verification is retried. Like
// untrustedReleaseRetryCooldown this is terminal-per-version but not permanent:
// the artifact is already checksum-verified against the signed manifest, so
// re-downloading it on the device can only reproduce the same failure, yet a
// re-published (correctly signed) build must recover automatically. Without the
// cooldown every macOS device in a fleet would re-download the same doomed
// binary every ~60s — the exact storm #3544 fixed for untrusted releases.
// Issue #3458.
const codeSignatureRetryCooldown = 30 * time.Minute

// codeSignatureBackoffActive reports whether targetVersion already failed
// signature verification within the cooldown window. Tracked per version so a
// NEW upgrade target is always attempted immediately.
func (h *Heartbeat) codeSignatureBackoffActive(targetVersion string) bool {
	h.badSignatureMu.Lock()
	defer h.badSignatureMu.Unlock()
	return h.badSignatureVer == targetVersion &&
		time.Since(h.badSignatureAt) < codeSignatureRetryCooldown
}

// noteCodeSignatureFailure starts (or restarts) the cooldown for targetVersion.
func (h *Heartbeat) noteCodeSignatureFailure(targetVersion string) {
	h.badSignatureMu.Lock()
	defer h.badSignatureMu.Unlock()
	h.badSignatureVer = targetVersion
	h.badSignatureAt = time.Now()
}

// flashHoldUpgradeLog is logged once per firmware section by a skipped upgrade.
const flashHoldUpgradeLog = "upgrade skipped: a firmware update is in progress"

// flashSectionBlocksUpgrade reports an open firmware section, logging once per
// section however many heartbeats re-offer the upgrade during it.
func (h *Heartbeat) flashSectionBlocksUpgrade(targetVersion string) bool {
	if _, active := flashguard.Default().Active(); !active {
		h.flashHoldUpgradeLogged.Store(false)
		return false
	}
	if h.flashHoldUpgradeLogged.CompareAndSwap(false, true) {
		log.Info(flashHoldUpgradeLog, "targetVersion", targetVersion)
	}
	return true
}

// doUpgrade contains the actual upgrade logic, called by handleUpgrade.
func (h *Heartbeat) doUpgrade(targetVersion string) {
	if h.upgradeHeldBeforeAttempt(targetVersion) {
		return
	}

	log.Info("upgrade requested", "targetVersion", targetVersion)
	h.doUpgradeAttempt(targetVersion)
}

// upgradeHeldBeforeAttempt runs every gate that must hold an offer back
// BEFORE doUpgrade announces the attempt (update_status) or downloads
// anything. Returns true when the offer is skipped this heartbeat.
func (h *Heartbeat) upgradeHeldBeforeAttempt(targetVersion string) bool {
	if h.containmentBlocksUpgrade() {
		log.Info("upgrade skipped: network isolation is active", "targetVersion", targetVersion)
		return true
	}
	// Before sendUpdateStatus and any download, for the reason the checks below
	// give. Admission is taken again around the swap: this one only saves the
	// work, and a section can open during the prefetch.
	if h.flashSectionBlocksUpgrade(targetVersion) {
		return true
	}
	// Checked before sendUpdateStatus and before any download work: the server
	// re-sends the same upgradeTo on every heartbeat, so without this the
	// device would keep announcing "Updating" and re-running the whole
	// prefetch + download path for a version the server is guaranteed to
	// refuse again.
	if h.untrustedReleaseBackoffActive(targetVersion) {
		log.Debug("upgrade skipped: server recently refused this version as untrusted; backing off",
			"targetVersion", targetVersion)
		return true
	}
	// Same reason as above: the server re-sends the same upgradeTo every
	// heartbeat, so without this gate a version whose binary cannot pass
	// macOS code-signature verification is re-downloaded in full every cycle.
	if h.codeSignatureBackoffActive(targetVersion) {
		log.Debug("upgrade skipped: this version's binary recently failed macOS code signature verification; backing off",
			"targetVersion", targetVersion)
		return true
	}
	// #7516: same reason again, for an agent (or blocking backup) artifact
	// that failed checksum/manifest verification. Exponential per target, so
	// an unsatisfiable offer costs a handful of downloads, not one a minute,
	// while a NEW offer is attempted on the very next heartbeat.
	if h.upgradeDeferredByArtifactBackoff(targetVersion) {
		return true
	}
	// #9751: an earlier attempt at this version came back on the previous
	// binary (on Windows, the detached swap helper failed). That outcome is
	// only visible after the restart, so in-memory backoffs never see it;
	// this latch is persisted and doubles per failure up to a daily retry.
	return h.upgradeDeferredByFailureLatch(targetVersion)
}

// doUpgradeAttempt runs one upgrade attempt, and announces it (update_status)
// only once nothing can defer it any more. Only doUpgrade calls it, after
// upgradeHeldBeforeAttempt.
func (h *Heartbeat) doUpgradeAttempt(targetVersion string) {
	binaryPath, err := os.Executable()
	if err != nil {
		log.Error("failed to get executable path", "error", err.Error())
		return
	}

	binaryPath, err = filepath.EvalSymlinks(binaryPath)
	if err != nil {
		log.Error("failed to resolve symlinks", "error", err.Error())
		return
	}

	backupDir := config.GetDataDir()
	if err := os.MkdirAll(backupDir, 0755); err != nil {
		log.Error("failed to create backup directory", "path", backupDir, "error", err.Error())
		return
	}
	backupPath := filepath.Join(backupDir, "breeze-agent.backup")

	updaterCfg := &updater.Config{
		ServerURL:                   h.serverURL,
		BackupServerURL:             h.backupServerURL(),
		AuthToken:                   h.secureToken,
		CurrentVersion:              h.agentVersion,
		BinaryPath:                  binaryPath,
		BackupPath:                  backupPath,
		PinnedManifestPubKeys:       h.pinnedManifestPubKeys(),
		RequireManifestSigningKeyID: h.requireManifestSigningKeyID(),
	}

	// Pre-download breeze-user-helper.exe on Windows so the restart-helper
	// script can drop it alongside the new agent binary. See prefetchUserHelper
	// for the full rationale (issue #816 / PR #845). All failure modes are
	// non-fatal — a nil return value is the normal "agent-only upgrade"
	// outcome.
	userHelperPair := h.prefetchUserHelper(targetVersion, binaryPath)

	// breeze-backup is slaved to the agent version (no independent directive)
	// and is prefetched on every platform. Unlike the user-helper prefetch
	// above, a failure here can ABORT the whole agent upgrade — see
	// backupUpgradeCompanion for the present-vs-absent-vs-persistently-failing
	// policy split.
	backupPair, abortForBackup := h.backupUpgradeCompanion(targetVersion)
	if abortForBackup {
		// UpdateToWithOptions — the usual owner of companion-temp cleanup on
		// failure — is never reached from an abort this early, so the
		// already-downloaded userHelperPair.Temp (backupPair is always nil on
		// this path) would otherwise be orphaned on disk.
		removeStagedUpgradeTemps(userHelperPair, backupPair)
		return
	}

	// A backup job may be mid-upload right now. The Windows restart script
	// force-kills breeze-backup.exe whenever a swap is staged (see
	// buildRestartScript), and the non-Windows swap path replaces the binary
	// file unconditionally too — so a staged backupPair must not proceed
	// while a job is active, or it kills/corrupts an in-flight upload. Only
	// gated when there's actually a backup swap staged: an agent-only or
	// backup-less upgrade has nothing here that could touch breeze-backup.
	// This is a routine, expected deferral (not a failure), so it must NOT
	// count against backupUpgradeCompanion's failure cap above — a busy
	// backup job says nothing about whether the artifact itself is fetchable.
	if backupPair != nil && !h.backupReadyForSwap() {
		removeStagedUpgradeTemps(userHelperPair, backupPair)
		// Was a bare Info line every heartbeat, invisible at the default warn
		// shipping level while the attempt count climbed (#9751).
		h.noteUpgradeDeferredByBackup(targetVersion, time.Now())
		return
	}
	h.clearUpgradeBackupDeferral()

	done, err := flashguard.Default().AdmitPowerAction("agent_upgrade")
	if err != nil {
		removeStagedUpgradeTemps(userHelperPair, backupPair)
		log.Info("agent upgrade deferred: a firmware update started during the prefetch; retrying next cycle", "targetVersion", targetVersion)
		return
	}

	// Announced here, after every check that can defer the attempt, not
	// before them (#13804): the server sets the device to "updating" on this
	// message and re-offers the upgrade every heartbeat, so announcing an
	// attempt that a busy backup then deferred showed "Updating" for the
	// whole backup.
	h.sendUpdateStatus(targetVersion)
	// Give the WebSocket write goroutine time to flush the update_status
	// message to the server before the binary is replaced and the process
	// is restarted (e.g. via launchctl kickstart). Without this, the device
	// may appear "Offline" instead of "Updating" in the dashboard.
	time.Sleep(500 * time.Millisecond)

	u := updater.New(updaterCfg)
	updateErr := u.UpdateToWithOptions(targetVersion, updater.UpdateOptions{UserHelper: userHelperPair, Backup: backupPair})
	// A successful update has started a restart that may finish after this
	// returns (on Windows a detached helper does it), so the admission outlives it.
	flashguard.ReleaseAfterHandoff(done, updateErr == nil)
	if err := updateErr; err != nil {
		// If the filesystem is read-only, stop retrying — this is permanent
		// until the service unit is fixed or the filesystem is remounted.
		// Intentionally NOT persisted to disk (unlike dev_push in handlers_devupdate.go)
		// so that fixing ReadWritePaths + restarting the service auto-recovers.
		if errors.Is(err, updater.ErrReadOnlyFS) {
			if !h.updateReadOnlyLogged {
				log.Error("auto-update disabled: binary path is read-only — update the systemd unit to add the binary path to ReadWritePaths, then restart the service", "targetVersion", targetVersion, "error", err.Error())
				h.updateReadOnlyLogged = true
			}
			h.setAutoUpdate(false)
			return
		}
		// File locked by another process is transient — log and retry next heartbeat.
		if errors.Is(err, updater.ErrFileLocked) {
			log.Warn("update deferred: binary locked by another process, will retry", "targetVersion", targetVersion, "error", err.Error())
			return
		}
		// Binary is currently executing (ETXTBSY) — transient, retry next heartbeat.
		if errors.Is(err, updater.ErrTextBusy) {
			log.Warn("update deferred: binary is executing, will retry", "targetVersion", targetVersion, "error", err.Error())
			return
		}
		// The server refused to serve this version (409): its registered
		// release manifest is missing or does not verify. Terminal for this
		// target until an operator fixes the registration, so back off instead
		// of retrying every heartbeat. err.Error() is safe to log here — it is
		// a plain error built from the sentinel plus a sanitized snake_case
		// reason (see updater.downloadInfoRejectionReason), never a *url.Error
		// carrying the request URL. Issue #3544.
		if errors.Is(err, updater.ErrUntrustedRelease) {
			h.noteUntrustedRelease(targetVersion)
			log.Error("auto-update blocked: the server has this version registered without a valid signed release manifest — re-register it with a signed manifest, or promote a different version",
				"targetVersion", targetVersion,
				"error", err.Error(),
				"retryAfter", untrustedReleaseRetryCooldown.String())
			return
		}
		// macOS refused to install the staged binary because it fails
		// `codesign --verify`. The installed binary was never touched (the
		// gate runs before any write), so the device keeps running the build
		// its TCC grants are keyed to. Terminal for this target until a
		// correctly signed artifact is published, so back off rather than
		// re-download it every heartbeat. Issue #3458.
		if errors.Is(err, updater.ErrCodeSignatureInvalid) {
			h.noteCodeSignatureFailure(targetVersion)
			log.Error("auto-update blocked: the binary published for this version fails macOS code signature verification — republish a Developer ID signed, notarized build; the agent is still running its previous, correctly signed binary",
				"targetVersion", targetVersion,
				"error", err.Error(),
				"retryAfter", codeSignatureRetryCooldown.String())
			return
		}
		// The downloaded agent artifact failed checksum or manifest
		// verification. Retrying immediately fetches the same bytes and fails
		// the same way (#7516), so back off this target exponentially.
		if h.noteAgentUpgradeArtifactFailure(targetVersion, err) {
			return
		}
		// A download failure here may carry a *netpolicy.PolicyError, or be a
		// *url.Error — net/http wraps EVERY transport-level failure that way
		// (TLS handshake, connection refused/reset, timeout, EOF — not just
		// policy rejections), and its message repeats the full request URL,
		// capability query string included. SafeDownloadErrorFields picks the
		// key/value that never leaks it.
		key, value := updater.SafeDownloadErrorFields(err)
		log.Error("failed to update", "targetVersion", targetVersion, key, value)
		return
	}

	log.Info("update successful, blocking old process to prevent stale heartbeats", "targetVersion", targetVersion)

	// On macOS/Linux, launchctl kickstart -k / systemctl restart return
	// immediately while the old process keeps running. If we return here,
	// the heartbeat loop will send another heartbeat with the OLD version,
	// overwriting the new version in the database. Block forever so the
	// service manager kills us.
	select {}
}

// compiledSecurityCapabilities is the capability set THIS build implements.
//
// Every value here is compiled in, not a runtime toggle, and the server writes
// them non-sticky on every beat — so a downgrade correctly reports back down
// and each dispatch gate stops trusting a stale claim. Extracted from
// sendHeartbeat so the declared set is directly testable: the API refuses to
// start a remote desktop session against an agent reporting
// revocationLeaseProtocolVersion 0, which makes a silently dropped declaration
// a fleet-wide outage rather than a degraded feature.
func compiledSecurityCapabilities() SecurityCapabilities {
	caps := SecurityCapabilities{
		OutboundNetworkPolicyVersion:          1,
		ScriptSecretEnvVersion:                1,
		PeripheralPolicyProtocolVersion:       2,
		RollbackProtocolVersion:               1,
		PamReconciliationResetProtocolVersion: 1,
		RevocationLeaseProtocolVersion:        1,
		DesktopFenceProtocolVersion:           1,
		DesktopWsFenceProtocolVersion:         1,
		ConsentPromptProtocolVersion:          2,
		IdentitySyncProtocolVersion:           identitySyncProtocolVersion,
		WorkloadInventoryProtocolVersion:      workloads.ProtocolVersion,
		RetainStateProtocolVersion:            retainStateProtocolVersion,
		RebindProtocolVersion:                 rebindProtocolVersion,
		PromptIdentityProtocolVersion:         promptidentity.ProtocolVersion,
		PromptIdentitySupportVersion:          promptidentity.SupportVersion,
		PromptIdentityTrayIconVersion:         promptidentity.TrayIconVersion,
		PamUserNotifyProtocolVersion:          pamUserNotifyProtocolVersion(),
	}
	containmentCapabilities(&caps)
	return caps
}

// pamUserNotifyProtocolVersion is 2 on Windows builds, the only platform with
// UAC interception and so the only one that can have a tracked hand-off to
// notify about (#8928). Elsewhere it is 0 and omitted from the beat.
//
//   - 1 (#8928): claims pam_request_notify and shows the outcome notices.
//   - 2 (#10190 W07): also accepts `decidedBy` on pam_apply_v2, whose
//     payload is decoded strictly (an API sends it only to 2 or above) and
//     shows outcomes on the elevation prompt.
func pamUserNotifyProtocolVersion() int {
	if runtime.GOOS == "windows" {
		return pamUserNotifyProtocolCurrent
	}
	return 0
}

// pamUserNotifyProtocolCurrent is the Windows value (see above).
const pamUserNotifyProtocolCurrent = 2
