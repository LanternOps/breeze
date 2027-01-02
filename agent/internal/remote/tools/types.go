package tools

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/systemrestore"
	"github.com/breeze-rmm/agent/internal/wire"
)

// Command types
const (
	// Process management
	CmdListProcesses = "list_processes"
	CmdGetProcess    = "get_process"
	CmdKillProcess   = "kill_process"

	// Service management
	CmdListServices   = "list_services"
	CmdGetService     = "get_service"
	CmdStartService   = "start_service"
	CmdStopService    = "stop_service"
	CmdRestartService = "restart_service"

	// Event logs (Windows)
	CmdEventLogsList  = "event_logs_list"
	CmdEventLogsQuery = "event_logs_query"
	CmdEventLogGet    = "event_log_get"

	// Scheduled tasks (Windows)
	CmdTasksList   = "tasks_list"
	CmdTaskGet     = "task_get"
	CmdTaskRun     = "task_run"
	CmdTaskEnable  = "task_enable"
	CmdTaskDisable = "task_disable"
	CmdTaskHistory = "task_history"

	// Registry (Windows)
	CmdRegistryKeys      = "registry_keys"
	CmdRegistryValues    = "registry_values"
	CmdRegistryGet       = "registry_get"
	CmdRegistrySet       = "registry_set"
	CmdRegistryDelete    = "registry_delete"
	CmdRegistryKeyCreate = "registry_key_create"
	CmdRegistryKeyDelete = "registry_key_delete"

	// System
	CmdReboot         = "reboot"
	CmdShutdown       = "shutdown"
	CmdLock           = "lock"
	CmdRebootSafeMode = "reboot_safe_mode"
	// CmdForceReboot (#8729) is an immediate reboot that force-closes running
	// apps (`/f` on Windows). A separate type, not a flag on `reboot`: older
	// agents keep reading `reboot`'s wire shape, and an agent that predates this
	// type fails it visibly as "unknown command type" instead of rebooting unforced.
	CmdForceReboot = "force_reboot"
	CmdWakeOnLan   = "wake_on_lan"
	// CmdOemUpdateRun (#11065) runs one hardware vendor's own update tool
	// (Dell Command Update first). The API is its only sender, through one gated
	// dispatch seam; the agent decides alone which tools and hosts it trusts.
	CmdOemUpdateRun = "oem_update_run"
	// CmdOemUpdateRelease (#11065 W06) asks the agent to hand a vendor tool's
	// own update schedule back. No lane takes one over any more (#12267), so the
	// agent answers nothing_to_restore and the API clears any takeover state an
	// older agent reported.
	CmdOemUpdateRelease = "oem_update_release"
	// CmdOemObserve (#11065 observe-first amendment) reports what a Surface, HP
	// or Lenovo machine has, read-only: its own command and package, so it
	// cannot reach the runner's fetch, install, marker or reboot paths.
	CmdOemObserve = "oem_observe"
	// On-demand re-run of all inventory collectors. Triggers the same set of
	// send*Inventory submissions the heartbeat fires periodically, so the API
	// sees fresh hardware/software/network/etc. without waiting for the next
	// scheduled cycle.
	CmdRefreshInventory = "refresh_inventory"

	// Software inventory
	CmdCollectSoftware   = "collect_software"
	CmdSoftwareUninstall = "software_uninstall"
	CmdSoftwareInstall   = "software_install"
	CmdSoftwareUpdate    = "software_update"

	// Opt-in Homebrew bootstrap (macOS) — installs Homebrew itself from a
	// pinned, checksum-verified copy of the official installer, run as the
	// active console user. Never implicit: only an explicit operator action
	// sends this.
	CmdHomebrewBootstrap = "homebrew_bootstrap"

	// Time synchronization management (Windows).
	CmdTimeResync      = "time_resync"
	CmdTimeSetTimezone = "time_set_timezone"
	CmdTimeApplyPolicy = "time_apply_policy"

	// Boot performance
	CmdCollectBootPerformance    = "collect_boot_performance"
	CmdManageStartupItem         = "manage_startup_item"
	CmdCollectReliabilityMetrics = "collect_reliability_metrics"

	// Audit policy compliance
	CmdCollectAuditPolicy       = "collect_audit_policy"
	CmdApplyAuditPolicyBaseline = "apply_audit_policy_baseline"

	// Remote desktop (WebRTC - legacy)
	CmdStartDesktop = "start_desktop"
	CmdStopDesktop  = "stop_desktop"

	// Remote desktop (WebSocket streaming)
	CmdDesktopStreamStart = "desktop_stream_start"
	CmdDesktopStreamStop  = "desktop_stream_stop"
	CmdDesktopInput       = "desktop_input"
	CmdDesktopConfig      = "desktop_config"

	// Terminal commands
	CmdTerminalStart  = "terminal_start"
	CmdTerminalData   = "terminal_data"
	CmdTerminalResize = "terminal_resize"
	CmdTerminalStop   = "terminal_stop"

	// Script execution
	CmdScript    = "script"
	CmdRunScript = "run_script"

	// Patching
	CmdPatchScan       = "patch_scan"
	CmdInstallPatches  = "install_patches"
	CmdRollbackPatches = "rollback_patches"
	CmdDownloadPatches = "download_patches"
	// Verified outcomes (#14130): re-read named packages (settling any saved
	// snapshot, which can restore a version as SYSTEM) and repair one.
	CmdVerifyPackages = "verify_packages"
	CmdRepairPackage  = "repair_package"

	// Reboot management
	CmdScheduleReboot  = "schedule_reboot"
	CmdCancelReboot    = "cancel_reboot"
	CmdGetRebootStatus = "get_reboot_status"

	// Security
	CmdSecurityCollectStatus    = "security_collect_status"
	CmdSecurityScan             = "security_scan"
	CmdSecurityThreatQuarantine = "security_threat_quarantine"
	CmdSecurityThreatRemove     = "security_threat_remove"
	CmdSecurityThreatRestore    = "security_threat_restore"
	CmdSensitiveDataScan        = "sensitive_data_scan"
	CmdPeripheralPolicySyncV2   = "peripheral_policy_sync_v2"
	CmdAgentRollbackV1          = "agent_rollback_v1"
	CmdEncryptionCollectKeys    = "encryption_collect_keys"
	CmdEncryptionRotateKey      = "encryption_rotate_key"
	CmdEncryptFile              = "encrypt_file"
	CmdSecureDeleteFile         = "secure_delete_file"
	CmdQuarantineFile           = "quarantine_file"

	// File operations
	CmdFileList           = "file_list"
	CmdFileRead           = "file_read"
	CmdFileWrite          = "file_write"
	CmdFileDelete         = "file_delete"
	CmdFileMkdir          = "file_mkdir"
	CmdFileRename         = "file_rename"
	CmdFileCopy           = "file_copy"
	CmdFileTrashList      = "file_trash_list"
	CmdFileTrashRestore   = "file_trash_restore"
	CmdFileTrashPurge     = "file_trash_purge"
	CmdFilesystemAnalysis = "filesystem_analysis"
	CmdFileListDrives     = "file_list_drives"

	// Administrator-approved diagnostic reads (diagaccess_*.go). Separate
	// command types so an authorization can never be dropped silently into the
	// legacy file_list/file_read path, and so an agent that predates them
	// refuses the command as unknown instead of reading without one.
	CmdDiagFileList = "diag_file_list"
	CmdDiagFileRead = "diag_file_read"

	// OS-native disk cleanup (Disk Cleanup v2 §7). A SECOND cleanup engine
	// beside filesystem_analysis / file_delete: opaque, non-itemised platform
	// maintenance (cleanmgr handlers, DISM component cleanup, Time Machine
	// local snapshots, brew cleanup, package caches, journal vacuum) that the
	// file scanner structurally cannot see. Its safety model is a CLOSED
	// catalogue rather than a previewed path list — see internal/syscleanup.
	CmdSystemCleanupList = "system_cleanup_list"
	CmdSystemCleanupRun  = "system_cleanup_run"

	// Network discovery
	CmdNetworkDiscovery = "network_discovery"
	// The same scan, run only behind a gateway the payload's expectedNetwork
	// names and only through the interface that gateway was proven on (#12369).
	CmdNetworkDiscoveryGuarded = "network_discovery_guarded"

	// SNMP polling
	CmdSnmpPoll = "snmp_poll"
	// The same poll, run only behind a gateway the payload's expectedNetwork names
	// and only through the interface that gateway was proven on (#12380). So are the
	// other guarded types below.
	CmdSnmpPollGuarded = "snmp_poll_guarded"
	// Server-armed IF-MIB interface state/counter poll (topology M3). The payload
	// names the exact ifIndex→interface bindings; the result is an if_metrics envelope.
	CmdTopologyInterfacePoll = "topology_interface_poll"

	// Network monitoring
	CmdNetworkDiagnostic       = "network_diagnostic"
	CmdNetworkDiagnosticCancel = "network_diagnostic_cancel"
	CmdNetworkPing             = "network_ping"
	CmdNetworkTcpCheck         = "network_tcp_check"
	CmdNetworkHttpCheck        = "network_http_check"
	CmdNetworkDnsCheck         = "network_dns_check"
	CmdNetworkPingGuarded      = "network_ping_guarded"
	CmdNetworkTcpCheckGuarded  = "network_tcp_check_guarded"
	CmdNetworkHttpCheckGuarded = "network_http_check_guarded"
	CmdNetworkDnsCheckGuarded  = "network_dns_check_guarded"

	// Script management (executor)
	CmdScriptCancel      = "script_cancel"
	CmdScriptListRunning = "script_list_running"

	// Backup management
	CmdBackupRun         = "backup_run"
	CmdBackupList        = "backup_list"
	CmdBackupStop        = "backup_stop"
	CmdBackupRestore     = "backup_restore"
	CmdBackupVerify      = "backup_verify"
	CmdBackupTestRestore = "backup_test_restore"
	CmdBackupCleanup     = "backup_cleanup"

	// Local vault (backup helper)
	CmdVaultSync      = "vault_sync"
	CmdVaultStatus    = "vault_status"
	CmdVaultConfigure = "vault_configure"

	// VSS backup management
	CmdVSSStatus     = "vss_status"
	CmdVSSWriterList = "vss_writer_list"

	// MSSQL backup management
	CmdMSSQLDiscover = "mssql_discover"
	CmdMSSQLBackup   = "mssql_backup"
	CmdMSSQLRestore  = "mssql_restore"
	CmdMSSQLVerify   = "mssql_verify"

	// System state & bare metal recovery
	CmdSystemStateCollect  = "system_state_collect"
	CmdHardwareProfile     = "hardware_profile"
	CmdVMRestoreFromBackup = "vm_restore_from_backup"
	CmdVMRestoreEstimate   = "vm_restore_estimate"
	CmdVMInstantBoot       = "vm_instant_boot"
	CmdBMRRecover          = "bmr_recover"
	// CmdBareMetalRebuild (W05a) runs the rebuild engine on a Linux host
	// against a server-minted recovery token (payload: recoveryId, token,
	// server, target{kind,path,imageSizeBytes}, identity).
	CmdBareMetalRebuild = "bare_metal_rebuild"

	// Log shipping
	CmdSetLogLevel = "set_log_level"

	// Runtime diagnostics — on-demand pprof capture (#2389). No listening
	// socket: profiles are captured in-process and returned in the command
	// result, so nothing is reachable off-box.
	CmdCapturePprof = "capture_pprof"

	// Dev push (fast dev binary update)
	// Auto-update management
	CmdSetAutoUpdate = "set_auto_update"

	CmdDevUpdate = "dev_update"

	// Screenshot (AI Vision)
	CmdTakeScreenshot = "take_screenshot"

	// Computer control (AI Computer Use)
	CmdComputerAction = "computer_action"

	// Session management
	CmdListSessions = "list_sessions"

	// CIS benchmark compliance
	CmdCisBenchmark        = "cis_benchmark"
	CmdApplyCisRemediation = "apply_cis_remediation"

	// Peripheral control
	CmdPeripheralPolicySync = "peripheral_policy_sync"

	// Self-uninstall (remote wipe)
	CmdSelfUninstall = "self_uninstall"

	// Quick Support session teardown. Only an ephemeral support-mode client
	// acts on this; a permanently-installed agent refuses it (see
	// handleSupportEnd) so a forged or misrouted command cannot destroy a
	// real install.
	CmdSupportEnd = "support_end"

	// Hyper-V VM backup management
	CmdHypervDiscover   = "hyperv_discover"
	CmdHypervBackup     = "hyperv_backup"
	CmdHypervRestore    = "hyperv_restore"
	CmdHypervCheckpoint = "hyperv_checkpoint"
	CmdHypervVMState    = "hyperv_vm_state"

	// Incident response
	CmdCollectEvidence    = "collect_evidence"
	CmdExecuteContainment = "execute_containment"
	CmdReleaseContainment = "release_containment"

	// TCP tunnel relay (VNC + network proxy)
	CmdTunnelOpen  = "tunnel_open"
	CmdTunnelData  = "tunnel_data"
	CmdTunnelClose = "tunnel_close"

	// One-shot HTTP proxy request (network proxy)
	CmdHttpRequest = "http_request"

	// PAM Track 5: actuate an approved UAC elevation by typing the
	// dormant-admin credentials into consent.exe on the secure desktop.
	// Server-pushed only; handled by internal/pamactuator on Windows and
	// a no-op stub on other platforms.
	CmdActuateElevation = "actuate_elevation"
	CmdPamApplyV2       = "pam_apply_v2"
	CmdPamCleanupV2     = "pam_cleanup_v2"
	CmdPamReconcileV2   = "pam_reconcile_v2"

	// #8928: fire-and-forget outcome notice (denied / expired) for an
	// elevation request the user handed to IT. Claimable only by agents that
	// report pamUserNotifyProtocolVersion 1.
	CmdPamRequestNotify = "pam_request_notify"
)

// StatusResultHandedOff is the internal marker for a result another process
// will report; see wire.ResultStatusHandedOff. Delivery paths drop it.
const StatusResultHandedOff = wire.ResultStatusHandedOff

// CommandResult represents the result of a command execution
type CommandResult struct {
	Status string `json:"status"` // completed, failed, timeout
	// ExitCode is deliberately NOT omitempty (matching websocket.CommandResult):
	// the server persists `result.exitCode ?? null`, so omitting the zero value
	// would store NULL exit_code for every successful (exit-0) run (#2474).
	// Failure paths that never spawn a process must set a synthetic nonzero
	// exit code (NewErrorResult uses 1) so `exit_code = 0` always means "a
	// process ran and exited cleanly".
	ExitCode int    `json:"exitCode"`
	Stdout   string `json:"stdout,omitempty"`
	Stderr   string `json:"stderr,omitempty"`
	Error    string `json:"error,omitempty"`
	// ErrorCode is the typed reason for a deterministic refusal (#4026), set
	// by NewErrorResult from an error tagged with withErrorCode. The server
	// classifies on it in preference to matching Error's prose; empty means
	// "unclassified" and the server falls back to the prose. Must also be
	// copied by toWSCommandResult (heartbeat.go) — the WebSocket leg builds
	// its frame field-by-field.
	ErrorCode wire.CommandErrorCode `json:"errorCode,omitempty"`
	// Result carries structured output for the HTTP command-result transport.
	// Most handlers leave it nil, in which case WebSocket conversion
	// (toWSCommandResult, agent/internal/heartbeat/heartbeat.go) independently
	// reparses JSON stdout to avoid duplicating large generic results on that
	// wire. A handler that DOES set Result explicitly (e.g. the script
	// handler's #2698 customFieldWrites envelope) wins over that reparse on
	// the WebSocket leg too — set it only for structured output the transport
	// must carry verbatim, not as a general-purpose duplicate of Stdout.
	Result     any   `json:"result,omitempty"`
	DurationMs int64 `json:"durationMs,omitempty"`
	// #3525 cancellation marker. Set by the script handler when this execution
	// ended because a script_cancel killed it. Top-level (a sibling of Status
	// and ExitCode, not nested under Result) because that is where the server's
	// result handler reads them: they are the ONLY proof that lets a racing
	// script result close the execution as `cancelled` rather than preserving
	// its natural outcome as `unconfirmed` (OD9-C). CancelledByCommandID names
	// the script_cancel command responsible, so a stale or retried cancel is
	// never credited with a kill it did not do.
	Cancelled            bool   `json:"cancelled,omitempty"`
	CancelledByCommandID string `json:"cancelledByCommandId,omitempty"`
	// RFC3339Nano timestamp captured by the agent at the moment the command's
	// primary work began. Set by command handlers that care about the server-
	// side reconstruction (e.g. software_install). Empty when not applicable.
	StartedAt string `json:"startedAt,omitempty"`
	// RestorePoint is the Windows System Restore checkpoint outcome for this
	// command, when the server asked for one (#4609). A DEDICATED top-level
	// field rather than a key inside Result/Stdout: script and software-install
	// results already use Stdout for their own payloads with type-specific
	// server-side parsers. The REST transport marshals this struct directly;
	// toWSCommandResult (heartbeat.go) must copy it onto the WebSocket frame.
	RestorePoint *systemrestore.Outcome `json:"restorePoint,omitempty"`
}

// NewSuccessResult creates a successful command result with data
func NewSuccessResult(data any, durationMs int64) CommandResult {
	jsonData, err := json.Marshal(data)
	if err != nil {
		return CommandResult{
			Status:     "failed",
			ExitCode:   1,
			Error:      fmt.Sprintf("failed to marshal result: %v", err),
			DurationMs: durationMs,
		}
	}
	return CommandResult{
		Status:     "completed",
		ExitCode:   0,
		Stdout:     string(jsonData),
		DurationMs: durationMs,
	}
}

// NewErrorResult creates a failed command result. When err (or anything it
// wraps) carries a typed code from withErrorCode, the code rides on the result
// as ErrorCode (#4026); the outermost code in the chain wins.
func NewErrorResult(err error, durationMs int64) CommandResult {
	return CommandResult{
		Status:     "failed",
		ExitCode:   1,
		Error:      err.Error(),
		ErrorCode:  errorCodeOf(err),
		DurationMs: durationMs,
	}
}

// codedError attaches a wire.CommandErrorCode to an error without changing its
// message — the prose is what pre-#4026 servers still classify on, so it must
// stay byte-identical.
type codedError struct {
	code wire.CommandErrorCode
	err  error
}

func (e *codedError) Error() string { return e.err.Error() }
func (e *codedError) Unwrap() error { return e.err }

// withErrorCode tags err with a typed code for NewErrorResult to carry.
func withErrorCode(code wire.CommandErrorCode, err error) error {
	return &codedError{code: code, err: err}
}

// errorCodef is fmt.Errorf plus a typed code.
func errorCodef(code wire.CommandErrorCode, format string, args ...any) error {
	return withErrorCode(code, fmt.Errorf(format, args...))
}

func errorCodeOf(err error) wire.CommandErrorCode {
	var coded *codedError
	if errors.As(err, &coded) {
		return coded.code
	}
	return ""
}

// Process information types
type ProcessInfo struct {
	PID         int32   `json:"pid"`
	Name        string  `json:"name"`
	User        string  `json:"user"`
	CPUPercent  float64 `json:"cpuPercent"`
	MemoryMB    float64 `json:"memoryMb"`
	Status      string  `json:"status"`
	CommandLine string  `json:"commandLine,omitempty"`
	ParentPID   int32   `json:"parentPid,omitempty"`
	Threads     int32   `json:"threads,omitempty"`
	CreateTime  int64   `json:"createTime,omitempty"`
}

type ProcessListResponse struct {
	Processes  []ProcessInfo `json:"processes"`
	Total      int           `json:"total"`
	Page       int           `json:"page"`
	Limit      int           `json:"limit"`
	TotalPages int           `json:"totalPages"`
	Truncated  bool          `json:"truncated,omitempty"`
}

// Service information types
type ServiceInfo struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	Status      string `json:"status"`      // Running, Stopped, Paused, etc.
	StartupType string `json:"startupType"` // Automatic, Manual, Disabled
	Account     string `json:"account,omitempty"`
	Path        string `json:"path,omitempty"`
	Description string `json:"description,omitempty"`
}

type ServiceListResponse struct {
	Services   []ServiceInfo `json:"services"`
	Total      int           `json:"total"`
	Page       int           `json:"page"`
	Limit      int           `json:"limit"`
	TotalPages int           `json:"totalPages"`
	Truncated  bool          `json:"truncated,omitempty"`
}

// Event log types
type EventLog struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	// RecordCount is nil, and omitted on the wire, when the count was not
	// read; 0 means the log is empty (#11975).
	RecordCount  *int64 `json:"recordCount,omitempty"`
	MaxSizeBytes int64  `json:"maxSizeBytes,omitempty"`
	Retention    string `json:"retention,omitempty"`
}

type EventLogEntry struct {
	RecordID    int64     `json:"recordId"`
	LogName     string    `json:"logName"`
	Level       string    `json:"level"` // Information, Warning, Error, Critical
	TimeCreated time.Time `json:"timeCreated"`
	Source      string    `json:"source"`
	EventID     int       `json:"eventId"`
	Message     string    `json:"message"`
	Computer    string    `json:"computer,omitempty"`
	UserID      string    `json:"userId,omitempty"`
}

type EventLogListResponse struct {
	Logs      []EventLog `json:"logs"`
	Truncated bool       `json:"truncated,omitempty"`
}

type EventLogQueryResponse struct {
	Events     []EventLogEntry `json:"events"`
	Total      int             `json:"total"`
	Page       int             `json:"page"`
	Limit      int             `json:"limit"`
	TotalPages int             `json:"totalPages"`
	Truncated  bool            `json:"truncated,omitempty"`
}

// Scheduled task types
type ScheduledTask struct {
	Name        string   `json:"name"`
	Path        string   `json:"path"`
	Folder      string   `json:"folder"`
	Status      string   `json:"status"` // ready, running, disabled
	LastRun     string   `json:"lastRun,omitempty"`
	NextRun     string   `json:"nextRun,omitempty"`
	LastResult  *int     `json:"lastResult,omitempty"` // nil: no result; 0 is success
	Triggers    []string `json:"triggers,omitempty"`
	Author      string   `json:"author,omitempty"`
	Description string   `json:"description,omitempty"`
}

type TaskListResponse struct {
	Tasks      []ScheduledTask `json:"tasks"`
	Total      int             `json:"total"`
	Page       int             `json:"page"`
	Limit      int             `json:"limit"`
	TotalPages int             `json:"totalPages"`
	Truncated  bool            `json:"truncated,omitempty"`
}

type TaskHistoryEntry struct {
	ID         string `json:"id"`
	EventID    int    `json:"eventId"`
	Timestamp  string `json:"timestamp"`
	Level      string `json:"level"`
	Message    string `json:"message"`
	ResultCode *int   `json:"resultCode,omitempty"`
}

type TaskHistoryResponse struct {
	History   []TaskHistoryEntry `json:"history"`
	Path      string             `json:"path"`
	Total     int                `json:"total"`
	Truncated bool               `json:"truncated,omitempty"`
}

// Registry types
type RegistryKey struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	SubKeyCount int    `json:"subKeyCount"`
	ValueCount  int    `json:"valueCount"`
	// LastModified is the key's last write time, RFC 3339 in UTC.
	LastModified string `json:"lastModified,omitempty"`
}

type RegistryValue struct {
	Name string `json:"name"`
	Type string `json:"type"` // REG_SZ, REG_DWORD, REG_BINARY, etc.
	Data string `json:"data"`
	// Exact says whether Data carries the whole value, so that writing it back
	// would not change it. Left out for bytes and for types that are not edited.
	Exact *bool `json:"exact,omitempty"`
}

type RegistryKeysResponse struct {
	Keys      []RegistryKey `json:"keys"`
	Path      string        `json:"path"`
	Hive      string        `json:"hive"`
	Truncated bool          `json:"truncated,omitempty"`
}

type RegistryValuesResponse struct {
	// LastModified is the last write time of the key itself, RFC 3339 in UTC.
	// Windows keeps no time per value. It stands before Values, so that a reader
	// of a cut answer still sees it.
	LastModified string          `json:"lastModified,omitempty"`
	Values       []RegistryValue `json:"values"`
	Path         string          `json:"path"`
	Hive         string          `json:"hive"`
	Truncated    bool            `json:"truncated,omitempty"`
}

// FileEntry represents a file or directory in file listing responses
type FileEntry struct {
	Name string `json:"name"`
	// Path always names the entry itself. For a macOS Finder alias that means
	// the alias file, not its target, so rename/delete/move act on the alias.
	Path string `json:"path"`
	// Type is "file" or "directory". A resolved macOS Finder alias reports the
	// kind of its *target*, so existing clients navigate into a folder alias
	// and download through a file alias without needing to know about aliases.
	Type string `json:"type"`
	// Size, Modified and Permissions always describe the entry at Path — for an
	// alias that is the small bookmark file, not its target, so that a delete
	// confirmation quotes what will actually be removed.
	Size        int64  `json:"size,omitempty"`
	Modified    string `json:"modified,omitempty"`
	Permissions string `json:"permissions,omitempty"`
	// IsAlias marks a macOS Finder alias that was resolved successfully, and
	// AliasTarget carries the absolute path it resolved to. Both are omitted for
	// ordinary entries and for aliases that could not be resolved (which stay
	// indistinguishable from plain files, as before).
	IsAlias     bool   `json:"isAlias,omitempty"`
	AliasTarget string `json:"aliasTarget,omitempty"`
}

// FileListResponse represents the response for file listing
type FileListResponse struct {
	Path      string      `json:"path"`
	Entries   []FileEntry `json:"entries"`
	Limit     int         `json:"limit"`
	Truncated bool        `json:"truncated,omitempty"`
}

// TrashMetadata stores info about a trashed item for restore/audit purposes.
type TrashMetadata struct {
	OriginalPath string `json:"originalPath"`
	TrashID      string `json:"trashId"`
	DeletedAt    string `json:"deletedAt"`
	DeletedBy    string `json:"deletedBy,omitempty"`
	IsDirectory  bool   `json:"isDirectory"`
	SizeBytes    int64  `json:"sizeBytes"`
}

// TrashListResponse is the response for listing trash contents.
type TrashListResponse struct {
	Items     []TrashMetadata `json:"items"`
	Path      string          `json:"path"`
	Truncated bool            `json:"truncated,omitempty"`
}

// DriveInfo represents a logical drive (Windows) or mount point (Unix).
type DriveInfo struct {
	Letter     string `json:"letter,omitempty"`     // e.g. "C:" (Windows only)
	MountPoint string `json:"mountPoint"`           // e.g. "C:\\" or "/"
	Label      string `json:"label,omitempty"`      // volume label
	FileSystem string `json:"fileSystem,omitempty"` // e.g. "NTFS", "ext4"
	TotalBytes int64  `json:"totalBytes"`
	FreeBytes  int64  `json:"freeBytes"`
	DriveType  string `json:"driveType,omitempty"` // "fixed", "removable", "network", "cdrom", "unknown"
}

// DriveListResponse is the response for listing drives/mount points.
type DriveListResponse struct {
	Drives    []DriveInfo `json:"drives"`
	Truncated bool        `json:"truncated,omitempty"`
}

// FilesystemLargestFile captures one large file candidate.
type FilesystemLargestFile struct {
	Path       string `json:"path"`
	SizeBytes  int64  `json:"sizeBytes"`
	ModifiedAt string `json:"modifiedAt,omitempty"`
	Owner      string `json:"owner,omitempty"`
}

// FilesystemLargestDirectory captures one large directory candidate.
type FilesystemLargestDirectory struct {
	Path      string `json:"path"`
	SizeBytes int64  `json:"sizeBytes"`
	FileCount int64  `json:"fileCount"`
	Estimated bool   `json:"estimated,omitempty"`
}

// FilesystemAccumulation captures grouped byte totals for cleanup categories.
type FilesystemAccumulation struct {
	Category string `json:"category"`
	Bytes    int64  `json:"bytes"`
}

// FilesystemOldDownload captures a stale download candidate.
type FilesystemOldDownload struct {
	Path       string `json:"path"`
	SizeBytes  int64  `json:"sizeBytes"`
	ModifiedAt string `json:"modifiedAt,omitempty"`
	Owner      string `json:"owner,omitempty"`
}

// FilesystemUnrotatedLog captures large log files that look unrotated.
type FilesystemUnrotatedLog struct {
	Path       string `json:"path"`
	SizeBytes  int64  `json:"sizeBytes"`
	ModifiedAt string `json:"modifiedAt,omitempty"`
}

// FilesystemTrashUsage captures trash/recycle bin usage.
type FilesystemTrashUsage struct {
	Path      string `json:"path"`
	SizeBytes int64  `json:"sizeBytes"`
}

// FilesystemDuplicateCandidate captures a duplicate group candidate.
type FilesystemDuplicateCandidate struct {
	Key       string   `json:"key"`
	SizeBytes int64    `json:"sizeBytes"`
	Count     int      `json:"count"`
	Paths     []string `json:"paths"`
}

// FilesystemCleanupCandidate captures a safe cleanup candidate.
type FilesystemCleanupCandidate struct {
	Path       string `json:"path"`
	Category   string `json:"category"`
	SizeBytes  int64  `json:"sizeBytes"`
	Safe       bool   `json:"safe"`
	Reason     string `json:"reason,omitempty"`
	ModifiedAt string `json:"modifiedAt,omitempty"`
}

// FilesystemScanError captures per-path scan errors.
type FilesystemScanError struct {
	Path  string `json:"path"`
	Error string `json:"error"`
}

// FilesystemAnalysisSummary captures high-level scan stats.
type FilesystemAnalysisSummary struct {
	FilesScanned          int64 `json:"filesScanned"`
	DirsScanned           int64 `json:"dirsScanned"`
	BytesScanned          int64 `json:"bytesScanned"`
	MaxDepthReached       int   `json:"maxDepthReached"`
	PermissionDeniedCount int64 `json:"permissionDeniedCount"`
	// Set when the duplicate-group map hit maxFSDuplicateGroups and stopped
	// admitting new keys, so "no duplicates found" can be distinguished from
	// "we stopped looking". omitempty keeps every existing payload byte-stable.
	DuplicateTrackingTruncated bool `json:"duplicateTrackingTruncated,omitempty"`
}

// FilesystemAnalysisResponse captures the full analysis payload.
type FilesystemAnalysisResponse struct {
	Path                string                         `json:"path"`
	ScanMode            string                         `json:"scanMode,omitempty"`
	StartedAt           string                         `json:"startedAt"`
	CompletedAt         string                         `json:"completedAt"`
	DurationMs          int64                          `json:"durationMs"`
	Partial             bool                           `json:"partial"`
	Reason              string                         `json:"reason,omitempty"`
	Checkpoint          map[string]any                 `json:"checkpoint,omitempty"`
	Summary             FilesystemAnalysisSummary      `json:"summary"`
	TopLargestFiles     []FilesystemLargestFile        `json:"topLargestFiles"`
	TopLargestDirs      []FilesystemLargestDirectory   `json:"topLargestDirectories"`
	TempAccumulation    []FilesystemAccumulation       `json:"tempAccumulation"`
	OldDownloads        []FilesystemOldDownload        `json:"oldDownloads"`
	UnrotatedLogs       []FilesystemUnrotatedLog       `json:"unrotatedLogs"`
	TrashUsage          []FilesystemTrashUsage         `json:"trashUsage"`
	DuplicateCandidates []FilesystemDuplicateCandidate `json:"duplicateCandidates"`
	CleanupCandidates   []FilesystemCleanupCandidate   `json:"cleanupCandidates"`
	Errors              []FilesystemScanError          `json:"errors"`
}

// ScreenshotResponse represents the result of a screenshot capture.
// When the image is scaled down (e.g., from 2560x1440 to 1920x1080),
// Width/Height reflect the IMAGE dimensions while ScreenWidth/ScreenHeight
// reflect the actual screen resolution. Pointer positions for computer_action
// are in image space (Width x Height): the agent scales them to the screen
// itself, unless the payload names another space with
// coordinateSpaceWidth/coordinateSpaceHeight.
type ScreenshotResponse struct {
	ImageBase64  string `json:"imageBase64"`
	Width        int    `json:"width"`
	Height       int    `json:"height"`
	ScreenWidth  int    `json:"screenWidth,omitempty"`  // Actual screen resolution, for information
	ScreenHeight int    `json:"screenHeight,omitempty"` // Not the space of pointer positions
	Format       string `json:"format"`
	SizeBytes    int    `json:"sizeBytes"`
	Monitor      int    `json:"monitor"`
	CapturedAt   string `json:"capturedAt"`
}

// ComputerActionResponse represents the result of a computer action
type ComputerActionResponse struct {
	ActionExecuted  string              `json:"actionExecuted"`
	Screenshot      *ScreenshotResponse `json:"screenshot,omitempty"`
	ScreenshotError string              `json:"screenshotError,omitempty"`
	Error           string              `json:"error,omitempty"`
}

// RequirePayloadString extracts a required string field from the payload.
// Returns an error result if the field is missing or empty.
func RequirePayloadString(payload map[string]any, key string) (string, *CommandResult) {
	val := GetPayloadString(payload, key, "")
	if val == "" {
		result := CommandResult{
			Status: "failed",
			Error:  fmt.Sprintf("missing required field: %s", key),
		}
		return "", &result
	}
	return val, nil
}

// Payload helpers
func GetPayloadString(payload map[string]any, key string, defaultVal string) string {
	if v, ok := payload[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return defaultVal
}

// ParsePayloadInt reads an integer field from a command payload, distinguishing
// an ABSENT key from a MALFORMED value — the distinction GetPayloadInt cannot
// express, because it reports both as defaultVal.
//
// Absent (returns defaultVal, nil):
//   - the key is missing, or present as JSON null
//
// Accepted:
//   - int, int64, and float64 — the types encoding/json and hand-built payloads
//     actually produce
//   - json.Number and numeric strings ("15"), via a strict base-10 parse
//
// Rejected with an error:
//   - non-integral, NaN, infinite, or out-of-int-range floats (15.5, 1e300)
//   - booleans, objects, arrays, and unparseable or empty strings ("soon", "")
//
// "The caller did not specify this field" is a meaningful statement that a
// default can stand in for. "The caller specified garbage" is not. Handlers for
// destructive commands MUST use this rather than GetPayloadInt, so a malformed
// reboot delay fails the command instead of collapsing onto 0 — which for
// reboot/shutdown means "act immediately" (issue #3373).
func ParsePayloadInt(payload map[string]any, key string, defaultVal int) (int, error) {
	raw, ok := payload[key]
	if !ok || raw == nil {
		return defaultVal, nil
	}

	switch n := raw.(type) {
	case int:
		return n, nil
	case int64:
		return intFromInt64(key, n)
	case float64:
		return intFromFloat64(key, n)
	case json.Number:
		return intFromNumericString(key, n.String())
	case string:
		return intFromNumericString(key, n)
	default:
		return 0, fmt.Errorf("%s must be a number, got %T", key, raw)
	}
}

// ParsePayloadTrue reads a flag that may only ever be switched on: absent or
// null is false, JSON true is true, and anything else — false included — is a
// malformed command. Used for keys the server alone may send (#12321), where
// any other value means the payload did not come from the server's rules.
func ParsePayloadTrue(payload map[string]any, key string) (bool, error) {
	raw, ok := payload[key]
	if !ok || raw == nil {
		return false, nil
	}
	if b, isBool := raw.(bool); isBool && b {
		return true, nil
	}
	return false, fmt.Errorf("%s must be the boolean true when present, got %T %v", key, raw, raw)
}

// GetPayloadInt reads an integer field, falling back to defaultVal when the key
// is absent OR malformed.
//
// It accepts exactly what ParsePayloadInt accepts (numeric strings included);
// the only difference is that a malformed value is swallowed instead of
// reported. Prefer ParsePayloadInt wherever a silently wrong value has
// consequences.
func GetPayloadInt(payload map[string]any, key string, defaultVal int) int {
	n, err := ParsePayloadInt(payload, key, defaultVal)
	if err != nil {
		return defaultVal
	}
	return n
}

// intFromInt64 narrows to int via a round-trip check, which is exact on both
// 32- and 64-bit builds without needing platform-specific bounds constants.
func intFromInt64(key string, n int64) (int, error) {
	if int64(int(n)) != n {
		return 0, fmt.Errorf("%s value %d is out of range", key, n)
	}
	return int(n), nil
}

func intFromFloat64(key string, f float64) (int, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) || f != math.Trunc(f) {
		return 0, fmt.Errorf("%s must be a whole number, got %v", key, f)
	}
	// float64 spans far beyond int on every platform; reject out-of-range
	// values rather than letting the conversion produce an
	// implementation-defined result. -float64(math.MinInt) is exactly 2^63
	// (2^31 on 32-bit builds), i.e. one past the largest valid int.
	if f < float64(math.MinInt) || f >= -float64(math.MinInt) {
		return 0, fmt.Errorf("%s value %v is out of range", key, f)
	}
	return int(f), nil
}

func intFromNumericString(key, s string) (int, error) {
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return 0, fmt.Errorf("%s must be a number, got an empty string", key)
	}
	n, err := strconv.Atoi(trimmed)
	if err != nil {
		return 0, fmt.Errorf("%s must be a number, got %q", key, s)
	}
	return n, nil
}

func GetPayloadBool(payload map[string]any, key string, defaultVal bool) bool {
	if v, ok := payload[key]; ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return defaultVal
}

func GetPayloadStringSlice(payload map[string]any, key string) []string {
	raw, ok := payload[key]
	if !ok {
		return nil
	}
	slice, ok := raw.([]any)
	if !ok {
		return nil
	}
	result := make([]string, 0, len(slice))
	for _, v := range slice {
		if s, ok := v.(string); ok {
			result = append(result, s)
		}
	}
	return result
}

// GetPayloadObjectSlice reads a JSON array of objects from a command payload —
// e.g. the SNMP poll command's `oidSpecs`. Same contract as
// GetPayloadStringSlice: a missing key, a non-array value, or a nil payload all
// yield nil, and members of the wrong shape are dropped rather than failing the
// whole command. A server that sends junk must not take the agent down with it.
func GetPayloadObjectSlice(payload map[string]any, key string) []map[string]any {
	raw, ok := payload[key]
	if !ok {
		return nil
	}
	slice, ok := raw.([]any)
	if !ok {
		return nil
	}
	result := make([]map[string]any, 0, len(slice))
	for _, v := range slice {
		if obj, ok := v.(map[string]any); ok {
			result = append(result, obj)
		}
	}
	if dropped := len(slice) - len(result); dropped > 0 {
		slog.Warn("dropped malformed payload object entries", "key", key, "dropped", dropped)
	}
	return result
}

// GetPayloadObject reads a single JSON object from a command payload — e.g. the
// SNMP poll command's `limits`. Returns nil for a missing key or a non-object
// value, so callers fall back to their own defaults.
func GetPayloadObject(payload map[string]any, key string) map[string]any {
	raw, ok := payload[key]
	if !ok {
		return nil
	}
	obj, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	return obj
}
