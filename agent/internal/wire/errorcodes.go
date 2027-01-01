package wire

// CommandErrorCode is the typed reason carried on a failed command result's
// `errorCode` field (#4026).
//
// The API used to decide how to present an agent failure (404 vs 409 vs 422 vs
// 500) by pattern-matching the English `error` string. That breaks silently
// whenever an agent release rewords a message or adds a new refusal. A code
// travels alongside the prose instead: the prose stays for humans and for
// servers that predate the code, the code is what the server branches on.
//
// MIRRORS apps/api/src/routes/agents/schemas.ts `AGENT_COMMAND_ERROR_CODES`.
// Pinned in both directions — TestCommandErrorCodesMatchServerSchema here and
// schemas.commandResult.test.ts on the server — so a one-sided edit fails CI.
//
// Values are wire-stable: never rename one. Retire a code by ceasing to emit
// it, and only drop it from both lists once no supported agent sends it.
// The server accepts any short string here and treats an unknown code as
// absent (prose fallback), so an agent that ships a new code before the server
// learns it degrades to today's behaviour rather than having its result
// rejected.
type CommandErrorCode string

const (
	// ErrCodePathNotFound: the path (or trash item) the command names does not
	// exist.
	ErrCodePathNotFound CommandErrorCode = "path_not_found"
	// ErrCodePathExists: the destination is already occupied and the command
	// will not overwrite it (trash restore onto an existing path).
	ErrCodePathExists CommandErrorCode = "path_exists"
	// ErrCodeFileTooLarge: the file exceeds the agent's read cap.
	ErrCodeFileTooLarge CommandErrorCode = "file_too_large"
	// ErrCodePayloadTooLarge: a write payload exceeds the agent's write cap.
	ErrCodePayloadTooLarge CommandErrorCode = "payload_too_large"
	// ErrCodePathIsDirectory: a file operation was aimed at a directory.
	ErrCodePathIsDirectory CommandErrorCode = "path_is_directory"
	// ErrCodeSensitivePathDenied: the credential-store deny-list refused the
	// path (directly, via a symlink, or because a directory contains one).
	ErrCodeSensitivePathDenied CommandErrorCode = "sensitive_path_denied"
	// ErrCodeSystemPathDenied: the path is a protected system location.
	ErrCodeSystemPathDenied CommandErrorCode = "system_path_denied"
	// ErrCodeTopLevelDeleteDenied: a recursive delete of a top-level path.
	ErrCodeTopLevelDeleteDenied CommandErrorCode = "top_level_delete_denied"
	// ErrCodeContentsUnverifiable: a destructive directory operation was
	// refused because its contents could not be checked against the deny-list.
	ErrCodeContentsUnverifiable CommandErrorCode = "contents_unverifiable"
	// ErrCodeDirectoryTooLarge: the directory is too large for the agent to
	// verify before clearing it.
	ErrCodeDirectoryTooLarge CommandErrorCode = "directory_too_large"
	// ErrCodeCopyIntoSelf: a directory copy whose destination is inside its
	// source, a copy or move of a file onto itself (under any of its names), or
	// one that would replace the folder its source lies in.
	ErrCodeCopyIntoSelf CommandErrorCode = "copy_into_self"
	// ErrCodeTrashMetadataTooLarge: a trash item's metadata exceeds its cap.
	ErrCodeTrashMetadataTooLarge CommandErrorCode = "trash_metadata_too_large"
	// ErrCodeUnsupportedEncoding: the requested content encoding is not one
	// the agent supports.
	ErrCodeUnsupportedEncoding CommandErrorCode = "unsupported_encoding"
	// ErrCodeInvalidArgument: a required payload field is missing.
	ErrCodeInvalidArgument CommandErrorCode = "invalid_argument"
	// ErrCodeScanInProgress: a filesystem_analysis scan is already running on
	// this agent; the new one was refused rather than started alongside it
	// (#8509). Transient — retry once the running scan finishes.
	ErrCodeScanInProgress CommandErrorCode = "scan_in_progress"
	// ErrCodeProtectedService: the agent refuses to start, stop or restart
	// this service: the Breeze agent or watchdog, a unit that controls the
	// device's power or boot state, or a launchd KeepAlive job it cannot
	// unload (#13646).
	ErrCodeProtectedService CommandErrorCode = "protected_service"

	// Network-isolation containment (#10088). One code per episode failure
	// code (ISOLATION_FAILURE_CODES in packages/shared, prefixed), so the
	// server's finalizer classifies an isolate result on the code alone.
	// not_delivered and agent_unsupported are decided server-side and never
	// emitted by an agent; they are listed so the two sets stay one-to-one.

	// ErrCodeIsolationUnsupportedPlatform: this agent build cannot isolate on
	// this OS (capability 0). Nothing was touched.
	ErrCodeIsolationUnsupportedPlatform CommandErrorCode = "isolation_unsupported_platform"
	// ErrCodeIsolationMechanismUnavailable: the firewall engine, recovery
	// scheduler, journal or allowlist resolution was not ready, so the apply
	// was refused (or rolled back before any rule took effect).
	ErrCodeIsolationMechanismUnavailable CommandErrorCode = "isolation_mechanism_unavailable"
	// ErrCodeIsolationApplyError: installing the rules failed; rolled back.
	ErrCodeIsolationApplyError CommandErrorCode = "isolation_apply_error"
	// ErrCodeIsolationControlPlaneUnreachable: the positive probe failed
	// through the new rules; rolled back.
	ErrCodeIsolationControlPlaneUnreachable CommandErrorCode = "isolation_control_plane_unreachable"
	// ErrCodeIsolationEnforcementNotObserved: the negative probe was not
	// dropped by a Breeze-owned rule; rolled back.
	ErrCodeIsolationEnforcementNotObserved CommandErrorCode = "isolation_enforcement_not_observed"
	// ErrCodeIsolationNotDelivered: server-side only (the isolate never
	// reached the agent).
	ErrCodeIsolationNotDelivered CommandErrorCode = "isolation_not_delivered"
	// ErrCodeIsolationAgentUnsupported: server-side only (version or
	// capability gate; never dispatched).
	ErrCodeIsolationAgentUnsupported CommandErrorCode = "isolation_agent_unsupported"
	// ErrCodeIsolationEpisodeMismatch: the command names an episode this
	// device does not hold.
	ErrCodeIsolationEpisodeMismatch CommandErrorCode = "isolation_episode_mismatch"
	// ErrCodeIsolationStaleGeneration: the command's generation is older than
	// the journalled one, or the episode already ended on this device.
	ErrCodeIsolationStaleGeneration CommandErrorCode = "isolation_stale_generation"
	// ErrCodeIsolationInvalidSpec: the isolate payload failed validation.
	ErrCodeIsolationInvalidSpec CommandErrorCode = "isolation_invalid_spec"
	// ErrCodeIsolationBusy: another apply or release holds the episode (or
	// the machine-wide isolation lock). Transient — the heartbeat's desired
	// state retries it.
	ErrCodeIsolationBusy CommandErrorCode = "isolation_busy"

	// Network guard (learned networks, #12369). Both are refusals of a guarded
	// command, and neither comes with anything the command found.

	// ErrCodeNetworkMismatch: no gateway the command names answered on this
	// device. Nothing was scanned.
	ErrCodeNetworkMismatch CommandErrorCode = "network_mismatch"
	// ErrCodeNetworkChanged: the agent could not confirm that it stayed behind
	// the gateway it had proven, or could not check at all; the cause is in
	// the error text. What was found is discarded.
	ErrCodeNetworkChanged CommandErrorCode = "network_changed"

	// ErrCodeVerificationQueueExpired: a backup_verify or backup_test_restore
	// waited on the agent's verification lane until less of its budget was
	// left than a useful run needs, so it was failed without being started
	// (#11813). Rides only verification results; the API persists it as the
	// verification's reasonCode.
	ErrCodeVerificationQueueExpired CommandErrorCode = "verification_queue_expired"

	// ErrCodeWindowPassed: a software_install began nothing, because its
	// maintenance window was over before the first change on the device. The
	// server lets the device wait for its next window. Not emitted yet.
	ErrCodeWindowPassed CommandErrorCode = "window_passed"
)

// AllCommandErrorCodes lists every code above. It is what the cross-language
// pin compares; TestAllCommandErrorCodesListsEveryConstant keeps it complete.
var AllCommandErrorCodes = []CommandErrorCode{
	ErrCodePathNotFound,
	ErrCodePathExists,
	ErrCodeFileTooLarge,
	ErrCodePayloadTooLarge,
	ErrCodePathIsDirectory,
	ErrCodeSensitivePathDenied,
	ErrCodeSystemPathDenied,
	ErrCodeTopLevelDeleteDenied,
	ErrCodeContentsUnverifiable,
	ErrCodeDirectoryTooLarge,
	ErrCodeCopyIntoSelf,
	ErrCodeTrashMetadataTooLarge,
	ErrCodeUnsupportedEncoding,
	ErrCodeInvalidArgument,
	ErrCodeScanInProgress,
	ErrCodeProtectedService,
	ErrCodeIsolationUnsupportedPlatform,
	ErrCodeIsolationMechanismUnavailable,
	ErrCodeIsolationApplyError,
	ErrCodeIsolationControlPlaneUnreachable,
	ErrCodeIsolationEnforcementNotObserved,
	ErrCodeIsolationNotDelivered,
	ErrCodeIsolationAgentUnsupported,
	ErrCodeIsolationEpisodeMismatch,
	ErrCodeIsolationStaleGeneration,
	ErrCodeIsolationInvalidSpec,
	ErrCodeIsolationBusy,
	ErrCodeNetworkMismatch,
	ErrCodeNetworkChanged,
	ErrCodeVerificationQueueExpired,
	ErrCodeWindowPassed,
}
