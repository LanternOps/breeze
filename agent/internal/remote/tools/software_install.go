package tools

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/aptenv"
	"github.com/breeze-rmm/agent/internal/netpolicy"
	"github.com/breeze-rmm/agent/internal/procoutput"
	"github.com/breeze-rmm/agent/internal/procspawn"
	"github.com/breeze-rmm/agent/internal/updater"
)

const (
	installTimeout  = 30 * time.Minute
	downloadTimeout = 15 * time.Minute

	// maxManagedSoftwareOrigins mirrors the server-side bound on
	// softwareDownloadPolicy.approvedPrivateOrigins (32). A longer list is not
	// something the API can produce, so it is treated as a malformed policy.
	maxManagedSoftwareOrigins = 32
)

// maxInstallFileSize bounds both the netpolicy transport (Policy.
// MaxResponseBytes) and the explicit CopyBounded call in downloadFile. A var
// (not a const), matching updater.maxUpdateBinaryBytes, solely so tests can
// shrink it — moving the real 500 MiB through a unit test is impractical.
// Production behavior is unchanged.
var maxInstallFileSize int64 = 500 * 1024 * 1024 // 500 MB

// installerWaitDelay bounds how long Wait keeps collecting output after the
// installer process itself has exited. A var (not a const) solely so tests
// can shrink it; production behavior is a fixed safety net.
var installerWaitDelay = 10 * time.Second

// detectionSettleWindow/detectionSettleInterval bound the post-install
// detection re-check used ONLY when the installer's descendants outlived the
// wrapper (the ErrWaitDelay path): the wrapper is gone but the real setup is
// still writing to disk, so a single immediate evaluation would fail a healthy
// install as "detection rule not satisfied". Vars (not consts) solely so tests
// can shrink them; the ordinary install path never reads them.
var (
	detectionSettleWindow   = 60 * time.Second
	detectionSettleInterval = 2 * time.Second
)

var checksumHexPattern = regexp.MustCompile(`^[a-fA-F0-9]{64}$`)

// In-flight stages reported through a ProgressReporter (#3578). The server
// records the latest one on the command row so a long install stops reading as
// an opaque "Pending". Must match COMMAND_PROGRESS_STAGES in
// apps/api/src/services/commandProgress.ts, which only ever advances a command
// along that list — report stages in this order.
const (
	ProgressStageDownloading = "downloading"
	ProgressStageInstalling  = "installing"
)

// ProgressReporter receives a stage the moment it BEGINS. It must not block:
// progress is advisory, and a slow or lost report must never delay or fail the
// install. A nil reporter is valid and reports nothing.
type ProgressReporter func(stage string)

func (r ProgressReporter) report(stage string) {
	if r != nil {
		r(stage)
	}
}

// Download and installer seams. Vars (not direct calls) solely so tests can
// observe stage ordering without a network or a real installer.
var (
	downloadFileFn     = downloadFile
	executeInstallerFn = executeInstaller
)

// InstallSoftware downloads a package from a presigned URL, verifies its checksum,
// and executes it with the provided silent install arguments.
func InstallSoftware(payload map[string]any) CommandResult {
	return InstallSoftwareWithOptions(payload, nil, InstallOptions{})
}

// InstallSoftwareWithProgress is InstallSoftware plus in-flight stage reports:
// ProgressStageDownloading just before the package download starts and
// ProgressStageInstalling just before the installer runs (package-manager
// installs report only ProgressStageInstalling — winget/brew download
// internally). A payload refused before either stage reports nothing.
//
// It has no script runner: a payload carrying a pre/post-install script fails
// with install_script_runner_unavailable. Use InstallSoftwareWithOptions.
func InstallSoftwareWithProgress(payload map[string]any, progress ProgressReporter) CommandResult {
	return InstallSoftwareWithOptions(payload, progress, InstallOptions{})
}

// InstallSoftwareWithOptions is InstallSoftwareWithProgress plus pre/post-
// install scripts and zip archives (#6958). The order (plan D3) is:
//
//  1. detection pre-gate: an already-installed package is skipped, no script runs
//  2. platform check
//  3. a zip without a post-install script is refused; a script without a
//     runner is refused (install_script_runner_unavailable)
//  4. download, then sha256
//  5. restore checkpoint (before the pre-script: it is the first mutation)
//  6. pre-install script (pre_install_script_failed: the installer never runs)
//  7. installer, or archive extraction for a zip (a failure skips the post-script)
//  8. post-install script (post_install_script_failed: no rollback; the
//     restore point stays)
//  9. post-install detection, polling up to detectionSettleWindow while a
//     service_running clause is unmet
//  10. staging-dir cleanup, last, so scripts can copy files out first
//
// Scripts run inside the "installing" progress stage.
func InstallSoftwareWithOptions(payload map[string]any, progress ProgressReporter, opts InstallOptions) (result CommandResult) {
	startTime := time.Now()
	// #4609 W07: the command's one System Restore checkpoint, taken
	// immediately before the first mutation (the pre-install script or
	// executeInstaller below, or the package manager's install). Declared
	// above every early-return gate so the defer reports it on all of them: a
	// stamped request that never reaches the boundary (already installed, a
	// validation, network-policy, download or checksum refusal) is reported
	// as skipped_no_mutation.
	cp := newSoftwareCheckpoint(payload)
	// Stamp StartedAt on every return path so the server can record the
	// real start instead of reconstructing it from durationMs.
	defer func() {
		result.StartedAt = startTime.UTC().Format(time.RFC3339Nano)
		result.RestorePoint = cp.Report()
	}()

	// Parsed before anything else so a malformed script fails loudly, and so
	// no path below can silently drop one.
	preScript, postScript, err := parseInstallScripts(payload)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}
	hasScripts := preScript != nil || postScript != nil

	if _, ok := payload["installMethod"].(map[string]any); ok {
		if hasScripts {
			return NewErrorResult(
				errors.New("pre/post-install scripts are not supported with a package-manager install method"),
				time.Since(startTime).Milliseconds(),
			)
		}
		progress.report(ProgressStageInstalling)
		// Same checkpoint, so the manager path cannot take a second one.
		return installViaManagerWithCheckpoint(payload, defaultManagerDeps(), cp)
	}

	downloadUrl, errResult := RequirePayloadString(payload, "downloadUrl")
	if errResult != nil {
		return *errResult
	}
	fileName := GetPayloadString(payload, "fileName", "installer")
	fileType := GetPayloadString(payload, "fileType", "exe")
	checksum := GetPayloadString(payload, "checksum", "")
	silentInstallArgs := GetPayloadString(payload, "silentInstallArgs", "")
	softwareName := GetPayloadString(payload, "softwareName", "")
	version := GetPayloadString(payload, "version", "")
	fileName, fileType, checksum, silentInstallArgs, softwareName, version, err = validateInstallInputs(fileName, fileType, checksum, silentInstallArgs, softwareName, version)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	// Vendor-documented success exit codes (#7038) — e.g. Veeam's 1000/1101.
	// Parsed before anything is downloaded so a malformed declaration fails
	// loudly instead of turning every such install into an unexplained failure.
	successExitCodes, err := parseSuccessExitCodes(payload)
	if err != nil {
		return NewErrorResult(err, time.Since(startTime).Milliseconds())
	}

	// Detection rules (#2022): evaluated against the device's real state so the
	// reported status reflects whether the app is actually present rather than
	// just the installer exit code.
	detectionRules := parseDetectionRules(payload)
	forceReinstall := GetPayloadBool(payload, "forceReinstall", false)

	// Pre-install gate: when a detection rule is configured and the package is
	// already present, skip the download+install entirely (unless the deployment
	// forces a reinstall). Unsupported rule types on this platform can't be
	// evaluated, so we fall through and install rather than guessing.
	if len(detectionRules) > 0 && !forceReinstall {
		if pre := EvaluateDetectionRules(detectionRules); pre.Supported && pre.Detected {
			return NewSuccessResult(map[string]any{
				"softwareName":       softwareName,
				"version":            version,
				"fileType":           fileType,
				"action":             "install",
				"success":            true,
				"skipped":            true,
				"detectionPerformed": true,
				"detectionSatisfied": true,
				"detail":             "already installed; " + pre.Detail,
			}, time.Since(startTime).Milliseconds())
		}
	}

	// #9165: an installer this OS cannot run is refused here, before the
	// network policy and the download, rather than by executeInstaller after a
	// full download + checksum + restore-point checkpoint. Nothing has been
	// fetched or checkpointed, so the deferred Report gives
	// skipped_no_mutation for a stamped request.
	//
	// It sits AFTER the detection gate on purpose: the gate never downloads or
	// checkpoints either, and a package that is already present keeps
	// reporting "already installed" even when the installer offered for it is
	// for another OS (a version with no recorded file type is sent as "exe",
	// so a cross-platform deployment can hit exactly that).
	if !installerSupportedOnPlatform(fileType, runtime.GOOS) {
		return NewErrorResult(unsupportedInstallerError(fileType, runtime.GOOS), time.Since(startTime).Milliseconds())
	}

	// #6958: an archive is only extracted, for a post-install script to act
	// on; without one it would report an install that put nothing in place.
	isArchive := fileType == "zip"
	if isArchive && postScript == nil {
		return NewErrorResult(
			fmt.Errorf("%s: a zip package needs a post-install script", installErrArchiveRequiresPost),
			time.Since(startTime).Milliseconds(),
		)
	}
	// Defense in depth behind the server's agent-version gate: a script is
	// never skipped because this build (or caller) cannot run it.
	if hasScripts && opts.RunScript == nil {
		return NewErrorResult(
			fmt.Errorf("%s: this agent cannot run pre/post-install scripts", installErrRunnerUnavailable),
			time.Since(startTime).Milliseconds(),
		)
	}

	// Outbound network policy (Wave 6 Task 5, security remediation). The
	// destination is attacker-influenced and carries an executable payload, so
	// every check below — scheme, host shape, address classification at dial
	// time, on every redirect hop — belongs to netpolicy, not to this file.
	// There is never an unenforced fallback client (mirrors updater.New's
	// fail-closed posture); see managedSoftwareClient for the ONE narrow
	// degradation, which removes permissions rather than granting any.
	policy := managedSoftwarePolicy(parseDownloadPolicy(payload))
	if err := netpolicy.ValidateURL(downloadUrl, policy); err != nil {
		return NewErrorResult(
			fmt.Errorf("downloadUrl rejected by network policy: %s", safeDownloadError(err)),
			time.Since(startTime).Milliseconds(),
		)
	}
	client, err := managedSoftwareClient(policy)
	if err != nil {
		return NewErrorResult(
			fmt.Errorf("managed software network policy unavailable: %s", safeDownloadError(err)),
			time.Since(startTime).Milliseconds(),
		)
	}

	// Download to a private per-download staging directory (hardened DACL on
	// Windows — see createPrivateInstallDir). Removed on return, i.e. after
	// the post-install script, which may still copy files out of it.
	tempDir, err := createPrivateInstallDir()
	if err != nil {
		return NewErrorResult(fmt.Errorf("failed to create temp dir: %w", err), time.Since(startTime).Milliseconds())
	}
	defer os.RemoveAll(tempDir)

	localPath := filepath.Join(tempDir, filepath.Base(fileName))

	progress.report(ProgressStageDownloading)
	if err := downloadFileFn(client, downloadUrl, localPath); err != nil {
		// safeDownloadError, never %w: net/http wraps every transport failure
		// in *url.Error, whose message repeats the full request URL — and a
		// managed software URL is typically presigned, carrying a capability
		// query string that must never reach a log or a command result.
		return NewErrorResult(
			fmt.Errorf("download failed: %s", safeDownloadError(err)),
			time.Since(startTime).Milliseconds(),
		)
	}

	// Verify checksum if provided
	if checksum != "" {
		actualChecksum, err := computeSHA256(localPath)
		if err != nil {
			return NewErrorResult(fmt.Errorf("checksum computation failed: %w", err), time.Since(startTime).Milliseconds())
		}
		if !strings.EqualFold(actualChecksum, checksum) {
			return NewErrorResult(
				fmt.Errorf("checksum mismatch: expected %s, got %s", checksum, actualChecksum),
				time.Since(startTime).Milliseconds(),
			)
		}
	}

	// #4609: after download AND checksum, immediately before the first
	// mutation (the pre-install script when there is one). The platform check
	// and the pre-install detection gate above return earlier, so neither a
	// wrong-OS installer nor an already-installed package ever consumes the
	// day's one restore point.
	takeSoftwareCheckpoint(cp)

	progress.report(ProgressStageInstalling)
	runID := installScriptRunID(opts.CommandID)
	secrets := installScriptRedactions(preScript, postScript)
	scriptReports := map[string]any{}
	if preScript != nil {
		report, failed := runInstallScript(preScript, opts.RunScript, runID, tempDir, localPath, secrets, startTime)
		if failed != nil {
			return *failed
		}
		scriptReports[preScript.field] = report
	}

	// Execute installer, or extract the archive
	var (
		exitCode           int
		output             string
		descendantsPending bool
	)
	if isArchive {
		// Into the staging dir itself: install_dir is the extraction root.
		if xErr := extractArchive(localPath, tempDir); xErr != nil {
			return NewErrorResult(fmt.Errorf("archive extraction failed: %w", xErr), time.Since(startTime).Milliseconds())
		}
	} else {
		exitCode, output, descendantsPending, err = executeInstallerFn(localPath, fileType, silentInstallArgs, successExitCodes)
	}
	output, outputTruncated := sanitizeInstallerOutput(output)
	if err != nil {
		errMsg := err.Error()
		if outputTruncated {
			errMsg += " (installer output truncated)"
		}
		result := CommandResult{
			Status:     "failed",
			ExitCode:   exitCode,
			Stdout:     output,
			Error:      errMsg,
			DurationMs: time.Since(startTime).Milliseconds(),
		}
		return result
	}

	successPayload := map[string]any{
		"softwareName": softwareName,
		"version":      version,
		"fileType":     fileType,
		"exitCode":     exitCode,
		"output":       output,
		"action":       "install",
		"success":      true,
	}
	if outputTruncated {
		successPayload["outputTruncated"] = true
	}
	if isArchive {
		successPayload["extracted"] = true
	}

	if postScript != nil {
		report, failed := runInstallScript(postScript, opts.RunScript, runID, tempDir, localPath, secrets, startTime)
		if failed != nil {
			return *failed
		}
		scriptReports[postScript.field] = report
	}
	for field, report := range scriptReports {
		successPayload[field] = report
	}

	// A service a script just registered can take a moment to reach running,
	// so an unmet service_running clause is re-polled like a still-landing
	// installer (descendantsPending), bounded by detectionSettleWindow.
	settle := descendantsPending || hasServiceRunningClause(detectionRules)
	return applyPostInstallDetectionSettling(successPayload, exitCode, output, detectionRules, time.Since(startTime).Milliseconds(), settle)
}

// hasServiceRunningClause reports whether rules include a service_running
// clause.
func hasServiceRunningClause(rules []DetectionRule) bool {
	for _, r := range rules {
		if r.Type == "service_running" {
			return true
		}
	}
	return false
}

// applyPostInstallDetection decides the final install result from the device's
// REAL state when detection rules are configured (#2022). The installer's exit
// code alone is not trusted: an installer can exit 0 yet leave nothing behind.
//
// Three outcomes:
//   - supported + detected   → success (the install verified).
//   - supported + !detected  → failed ("reported success but detection rule
//     was not satisfied") — the marquee guarantee of this feature.
//   - unsupported on platform → keep the exit-code success result and note that
//     detection was not performed (never silently flip to pass/fail).
//
// With no rules it is a plain exit-code success. successPayload is mutated with
// detection metadata for the success/unsupported paths.
func applyPostInstallDetection(successPayload map[string]any, exitCode int, output string, rules []DetectionRule, durationMs int64) CommandResult {
	return applyPostInstallDetectionSettling(successPayload, exitCode, output, rules, durationMs, false)
}

// applyPostInstallDetectionSettling is applyPostInstallDetection plus the
// descendant case. When descendantsPending is set the wrapper installer exited
// while the REAL installer was still running (the ErrWaitDelay path), so the
// software legitimately is not on disk yet and one immediate check would fail a
// healthy install. Only that case re-checks, bounded by detectionSettleWindow
// and returning the moment the rule is satisfied; the ordinary path keeps its
// single-shot evaluation and timing. An unsupported verdict can never change,
// so it is never waited on.
func applyPostInstallDetectionSettling(successPayload map[string]any, exitCode int, output string, rules []DetectionRule, durationMs int64, descendantsPending bool) CommandResult {
	if len(rules) == 0 {
		return NewSuccessResult(successPayload, durationMs)
	}

	post := EvaluateDetectionRules(rules)
	if descendantsPending {
		deadline := time.Now().Add(detectionSettleWindow)
		for post.Supported && !post.Detected && time.Now().Before(deadline) {
			time.Sleep(detectionSettleInterval)
			post = EvaluateDetectionRules(rules)
		}
	}
	if !post.Supported {
		successPayload["detectionPerformed"] = false
		successPayload["detail"] = post.Detail
		return NewSuccessResult(successPayload, durationMs)
	}

	successPayload["detectionPerformed"] = true
	successPayload["detectionSatisfied"] = post.Detected
	if !post.Detected {
		return CommandResult{
			Status:     "failed",
			ExitCode:   exitCode,
			Stdout:     output,
			Error:      "installer reported success but detection rule was not satisfied: " + post.Detail,
			DurationMs: durationMs,
		}
	}
	successPayload["detail"] = post.Detail
	return NewSuccessResult(successPayload, durationMs)
}

func validateInstallInputs(fileName, fileType, checksum, silentInstallArgs, softwareName, version string) (string, string, string, string, string, string, error) {
	var truncated bool
	if fileName, truncated = truncateStringBytes(fileName, maxInstallMetadataBytes); truncated {
		return "", "", "", "", "", "", fmt.Errorf("fileName exceeds maximum size of %d bytes", maxInstallMetadataBytes)
	}
	if fileType, truncated = truncateStringBytes(fileType, maxInstallMetadataBytes); truncated {
		return "", "", "", "", "", "", fmt.Errorf("fileType exceeds maximum size of %d bytes", maxInstallMetadataBytes)
	}
	if !isSupportedInstallFileType(fileType) {
		return "", "", "", "", "", "", fmt.Errorf("unsupported fileType %q", fileType)
	}
	if err := validateInstallFileName(fileName, fileType); err != nil {
		return "", "", "", "", "", "", err
	}
	if checksum, truncated = truncateStringBytes(checksum, maxInstallMetadataBytes); truncated {
		return "", "", "", "", "", "", fmt.Errorf("checksum exceeds maximum size of %d bytes", maxInstallMetadataBytes)
	}
	if checksum != "" && !checksumHexPattern.MatchString(checksum) {
		return "", "", "", "", "", "", fmt.Errorf("checksum must be a 64-character SHA-256 hex string")
	}
	if softwareName, truncated = truncateStringBytes(softwareName, maxInstallMetadataBytes); truncated {
		return "", "", "", "", "", "", fmt.Errorf("softwareName exceeds maximum size of %d bytes", maxInstallMetadataBytes)
	}
	if version, truncated = truncateStringBytes(version, maxInstallMetadataBytes); truncated {
		return "", "", "", "", "", "", fmt.Errorf("version exceeds maximum size of %d bytes", maxInstallMetadataBytes)
	}
	if silentInstallArgs, truncated = truncateStringBytes(silentInstallArgs, maxInstallArgBytes); truncated {
		return "", "", "", "", "", "", fmt.Errorf("silentInstallArgs exceeds maximum size of %d bytes", maxInstallArgBytes)
	}
	if err := validateSilentInstallArgs(silentInstallArgs); err != nil {
		return "", "", "", "", "", "", err
	}
	if strings.EqualFold(strings.TrimSpace(fileType), "msi") {
		if err := validateMSIInstallArgs(silentInstallArgs); err != nil {
			return "", "", "", "", "", "", err
		}
	}

	return fileName, fileType, checksum, silentInstallArgs, softwareName, version, nil
}

func isSupportedInstallFileType(fileType string) bool {
	switch strings.ToLower(strings.TrimSpace(fileType)) {
	case "exe", "msi", "deb", "pkg", "dmg", "zip":
		return true
	default:
		return false
	}
}

func validateInstallFileName(fileName, fileType string) error {
	fileName = strings.TrimSpace(fileName)
	if fileName == "" {
		return fmt.Errorf("fileName is required")
	}
	if strings.Contains(fileName, "\x00") {
		return fmt.Errorf("fileName contains invalid null byte")
	}

	ext := strings.ToLower(filepath.Ext(fileName))
	expected := "." + strings.ToLower(strings.TrimSpace(fileType))
	if ext != expected {
		return fmt.Errorf("fileName extension %q does not match fileType %q", ext, fileType)
	}
	return nil
}

func validateSilentInstallArgs(args string) error {
	if strings.ContainsAny(args, "\x00\r\n") {
		return fmt.Errorf("silentInstallArgs contains invalid control characters")
	}
	if strings.Count(args, "\"")%2 != 0 {
		return fmt.Errorf("silentInstallArgs contains unmatched quotes")
	}
	return nil
}

func validateMSIInstallArgs(args string) error {
	parts := splitCommandLine(args)
	if len(parts) > 0 && strings.EqualFold(filepath.Base(parts[0]), "msiexec") {
		parts = parts[1:]
	}
	for _, part := range parts {
		switch strings.ToLower(strings.TrimSpace(part)) {
		case "/x", "-x", "/uninstall", "-uninstall", "/a", "-a", "/f", "-f":
			return fmt.Errorf("silentInstallArgs contains unsupported MSI action %q", part)
		}
	}
	return nil
}

// managedSoftwarePolicy is the outbound network policy for every managed
// software download. Managed software URLs are vendor CDNs or customer-hosted
// repositories delivering executable payloads, so:
//
//   - Purpose ManagedSoftwareDownload requires HTTPS unconditionally — the
//     cleartext exception exists only for a configured control-plane origin,
//     which this purpose never has;
//   - ApprovedPrivateOrigins is the tenant's org ∪ site allowlist as delivered
//     with the command. It grants reachability to an RFC1918/ULA/CGNAT address
//     at that EXACT origin, and nothing else: no loopback, link-local,
//     metadata or reserved destination is reachable however it is spelled or
//     whatever the allowlist says;
//   - the redirect chain is capped at 10 hops and re-validated (and stripped
//     of credentials on any origin change) on every one of them;
//   - the whole exchange, body included, is bounded by 15 minutes and
//     maxInstallFileSize.
func managedSoftwarePolicy(approvedPrivateOrigins []string) netpolicy.Policy {
	return netpolicy.Policy{
		Purpose:                netpolicy.ManagedSoftwareDownload,
		ApprovedPrivateOrigins: approvedPrivateOrigins,
		MaxRedirects:           10,
		RequestTimeout:         downloadTimeout,
		MaxResponseBytes:       maxInstallFileSize,
	}
}

// degradedOriginSetLogged bounds the "allowlist unusable" warning to one line
// per distinct reason for the life of the process. A hand-edited settings row
// is delivered with EVERY managed-software command, so an unbounded warn would
// ship one line per install attempt forever (log shipping defaults to warn).
// Same latch shape as heartbeat's manifest-trust rejection latches.
var degradedOriginSetLogged atomic.Pointer[string]

// logDegradedOriginSet is a var so tests can observe the single line. Takes an
// already-bounded reason string, never an error: an origin-set failure reason
// must not be able to carry a URL into the shipped log.
var logDegradedOriginSet = func(reason string) {
	slog.Warn("managed software approved-origin allowlist unusable; continuing with an EMPTY approved set "+
		"(public destinations still install, every private destination fails closed)",
		"reason", reason)
}

// managedSoftwareClient builds the enforcing client for one managed-software
// download, DEGRADING rather than dying when the delivered allowlist cannot be
// turned into an origin set.
//
// netpolicy.newOriginSet aborts on the FIRST unparseable entry, so before this
// existed a single bad row — `https://192.168.1.x`, which the server-side
// validator used to accept (finding C1) — made netpolicy.NewClient error and
// failed EVERY managed install carrying that org/site allowlist, including
// public-CDN installs that need no allowlist entry at all. One hand-edited
// settings row must not be able to deny an org all software deployment.
//
// The degradation only ever REMOVES permission: an empty approved-private set
// is the same posture as "no policy delivered" (parseDownloadPolicy's own
// reject path), so public destinations still work and every private
// destination fails closed at dial time with private_address_not_allowed.
// Nothing else about the policy is relaxed — purpose, redirect cap, timeout
// and byte bound are carried over unchanged — and if construction fails even
// with an empty set (a shape error this file controls, not the server) the
// install still fails closed.
func managedSoftwareClient(policy netpolicy.Policy) (*http.Client, error) {
	client, err := netpolicy.NewClient(policy)
	if err == nil {
		return client, nil
	}

	reason := safeDownloadError(err)
	if prev := degradedOriginSetLogged.Load(); prev == nil || *prev != reason {
		if degradedOriginSetLogged.CompareAndSwap(prev, &reason) {
			logDegradedOriginSet(reason)
		}
	}

	degraded := policy
	degraded.ApprovedPrivateOrigins = nil
	return netpolicy.NewClient(degraded)
}

// parseDownloadPolicy strictly parses the server-supplied `downloadPolicy`
// command field into the approved private origins it names.
//
// Strict means all-or-nothing: any deviation from the exact expected shape
// yields NO approved origins rather than a partially-trusted list. The
// resulting posture is the one the brief requires — a MISSING or malformed
// policy stays compatible for a destination that resolves entirely public
// (which needs no allowlist entry at all), while every private answer fails
// closed at dial time with private_address_not_allowed.
//
// A well-formed policy naming an unparseable origin lands in the same place by
// a different route: netpolicy.NewClient rejects the whole set, and
// managedSoftwareClient then degrades to an EMPTY approved set. Both paths
// converge on "no private destination is reachable", which is the only safe
// reading of an allowlist the agent cannot understand. What neither path does
// is fail the install outright — a hand-edited settings row must not be able
// to deny an org every managed-software deployment (finding C1).
func parseDownloadPolicy(payload map[string]any) []string {
	raw, present := payload["downloadPolicy"]
	if !present || raw == nil {
		return nil
	}

	reject := func(reason string) []string {
		// No URL, no origin text, no payload echo — a bounded reason only.
		slog.Warn("managed software downloadPolicy rejected; private destinations will be refused",
			"reason", reason)
		return nil
	}

	obj, ok := raw.(map[string]any)
	if !ok {
		return reject("not_an_object")
	}
	if !downloadPolicyVersionIsOne(obj["version"]) {
		return reject("unsupported_version")
	}
	list, ok := obj["approvedPrivateOrigins"].([]any)
	if !ok {
		return reject("origins_not_a_list")
	}
	if len(list) > maxManagedSoftwareOrigins {
		return reject("too_many_origins")
	}

	origins := make([]string, 0, len(list))
	for _, entry := range list {
		s, ok := entry.(string)
		if !ok {
			return reject("origin_not_a_string")
		}
		if strings.TrimSpace(s) == "" {
			return reject("empty_origin")
		}
		origins = append(origins, strings.TrimSpace(s))
	}
	return origins
}

// downloadPolicyVersionIsOne accepts only version 1, in whichever numeric
// shape the JSON decoder produced (float64 over the wire; int/json.Number are
// accepted defensively so an in-process caller cannot accidentally downgrade
// itself to "no policy").
func downloadPolicyVersionIsOne(v any) bool {
	switch n := v.(type) {
	case float64:
		return n == 1
	case int:
		return n == 1
	case int64:
		return n == 1
	case json.Number:
		i, err := n.Int64()
		return err == nil && i == 1
	default:
		return false
	}
}

// safeDownloadError renders a download failure without leaking the request URL.
//
// It DELEGATES to updater.SafeDownloadErrorFields rather than re-implementing
// the errors.As dance. It used to be a fork of it, and the fork had already
// drifted: it dereferenced urlErr.Err without a nil check, and a future fix to
// one copy would silently not reach the other. There is exactly one
// implementation of this redaction in the agent now.
//
// The bounded reason is returned bare (not prefixed) because every caller here
// interpolates it into its own "download failed: %s" message and the existing
// tests match on the reason token itself.
func safeDownloadError(err error) string {
	if err == nil {
		return ""
	}
	_, value := updater.SafeDownloadErrorFields(err)
	return value
}

// softwareDownloadUserAgent replaces Go's default "Go-http-client/x.y", which
// some vendor CDNs reject with 403 while serving the same URL when an
// explicit User-Agent is sent (#8711).
const softwareDownloadUserAgent = "BreezeRMM-Agent/1.0"

// downloadFile fetches the package with the caller-supplied policy client.
// The client is a required parameter (never constructed here) so no code path
// can accidentally download managed software on an unenforced transport.
func downloadFile(client *http.Client, rawURL, destPath string) error {
	ctx, cancel := context.WithTimeout(context.Background(), downloadTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("User-Agent", softwareDownloadUserAgent)

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d from download URL", resp.StatusCode)
	}

	f, err := os.Create(destPath)
	if err != nil {
		return fmt.Errorf("create file: %w", err)
	}
	defer f.Close()

	// CopyBounded, not io.Copy: the transport already caps the response body
	// via Policy.MaxResponseBytes, but a caller passing a non-netpolicy client
	// (or a future policy change) must not be able to reintroduce an unbounded
	// write to disk.
	if _, err := netpolicy.CopyBounded(f, resp.Body, maxInstallFileSize); err != nil {
		return fmt.Errorf("write file: %w", err)
	}

	return nil
}

func computeSHA256(filePath string) (string, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// executeInstaller runs the installer for fileType. The third return reports
// that the installer's descendants outlived it (see runInstallerCommand), which
// post-install detection needs in order to wait for the real install to land.
// successExitCodes are the version's declared vendor success codes (#7038);
// they apply to the installer itself (for a DMG, its embedded .pkg), never to
// the DMG path's hdiutil/cp helpers, whose own contract is zero-only.
func executeInstaller(localPath, fileType, silentInstallArgs string, successExitCodes []uint32) (int, string, bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), installTimeout)
	defer cancel()

	if !installerSupportedOnPlatform(fileType, runtime.GOOS) {
		return 1, "", false, unsupportedInstallerError(fileType, runtime.GOOS)
	}

	var cmd *exec.Cmd

	// installerSupportedOnPlatform above has already matched fileType to this
	// OS, so each case only has to say how to run it.
	switch fileType {
	case "msi":
		cmd = procspawn.CommandContext(ctx, "msiexec", buildMSIExecArgs(localPath, silentInstallArgs)...)

	case "exe":
		if silentInstallArgs != "" {
			args := strings.ReplaceAll(silentInstallArgs, "{file}", localPath)
			parts := splitCommandLine(args)
			cmd = procspawn.CommandContext(ctx, localPath, parts...)
		} else {
			cmd = procspawn.CommandContext(ctx, localPath)
		}

	case "deb":
		cmd = procspawn.CommandContext(ctx, "dpkg", debInstallerArgs(localPath)...)

	case "pkg":
		cmd = procspawn.CommandContext(ctx, "installer", "-pkg", localPath, "-target", "/")

	case "dmg":
		// Mount, find .app or .pkg, install, unmount
		return installDMG(ctx, localPath, successExitCodes)

	case "zip":
		// InstallSoftwareWithOptions extracts archives itself; nothing in an
		// archive is ever executed as the installer.
		return 1, "", false, fmt.Errorf("zip archives are extracted, not executed")

	default:
		// Unreachable while installerPlatforms and the cases above agree.
		return 1, "", false, unsupportedInstallerError(fileType, runtime.GOOS)
	}

	return runInstallerCommand(ctx, cmd, fileType, successExitCodes)
}

// installerPlatforms is the ONE table of which installer file type runs on
// which OS. InstallSoftwareWithProgress checks it before downloading (#9165)
// and executeInstaller checks it again before dispatching, so the two cannot
// drift. Keys are matched exactly, as executeInstaller's dispatch always was:
// validateInstallInputs accepts any case ("MSI"), but only the lowercase form
// has ever been runnable.
//
// zip (#6958) is extracted rather than executed, so it is valid everywhere a
// post-install script can run.
var installerPlatforms = map[string][]string{
	"msi": {"windows"},
	"exe": {"windows"},
	"deb": {"linux"},
	"pkg": {"darwin"},
	"dmg": {"darwin"},
	"zip": {"windows", "darwin", "linux"},
}

// installerSupportedOnPlatform reports whether an installer of fileType can
// run on goos (a runtime.GOOS value).
func installerSupportedOnPlatform(fileType, goos string) bool {
	for _, want := range installerPlatforms[fileType] {
		if want == goos {
			return true
		}
	}
	return false
}

// unsupportedInstallerError is the refusal for a pairing installerPlatforms
// does not allow. The text is unchanged from when executeInstaller produced it
// after the download, so anything matching on it keeps working.
func unsupportedInstallerError(fileType, goos string) error {
	return fmt.Errorf("unsupported file type %q on %s", fileType, goos)
}

// lockedBuffer collects an installer's merged stdout+stderr. CombinedOutput's
// plain bytes.Buffer is not safe here: with WaitDelay, Wait can return while the
// copy goroutine of a descendant that still holds the pipe is writing.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]byte(nil), b.buf.Bytes()...)
}

// debInstallerArgs is the dpkg argv for installing a downloaded .deb. A changed
// conffile keeps the admin's version instead of prompting (#13263).
func debInstallerArgs(localPath string) []string {
	return append(aptenv.DpkgConffileFlags(), "-i", localPath)
}

// installerEnv returns the environment an installer of fileType runs with. A
// .deb's maintainer scripts can ask debconf questions, so dpkg runs with the
// non-interactive apt environment.
func installerEnv(fileType string, base []string) []string {
	if fileType == "deb" {
		return aptenv.NoninteractiveEnv(base)
	}
	return base
}

// runInstallerCommand runs one installer command. Its third return says the
// installer's descendants were still holding the output pipes when the wrapper
// exited — i.e. the real setup is probably still running, which post-install
// detection must account for before declaring the rule unsatisfied.
// successExitCodes extends the built-in success codes for this one command
// (see installerExitIndicatesSuccess); nil means the defaults only.
func runInstallerCommand(ctx context.Context, cmd *exec.Cmd, fileType string, successExitCodes []uint32) (int, string, bool, error) {
	cmd.Env = installerEnv(fileType, procoutput.ApplyEnv(os.Environ()))
	// EXE installers are typically wrappers: they spawn the real setup (which
	// inherits the output handles) and exit. Without WaitDelay, Wait blocks on
	// pipe EOF until every descendant exits — real installs stalled into the
	// 30-minute timeout. Mirrors executor/executor.go.
	cmd.WaitDelay = installerWaitDelay

	tree := newInstallerProcessTree()
	defer tree.release()
	tree.prepare(cmd)

	// Start/Wait rather than CombinedOutput: the process must be adopted by the
	// tree the moment it exists. One writer for both streams so os/exec collapses
	// them onto a single pipe exactly as CombinedOutput does; the lock is because
	// WaitDelay lets Wait return while an abandoned descendant's copy goroutine
	// is still writing.
	var buf lockedBuffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf

	if err := cmd.Start(); err != nil {
		return 1, "", false, err
	}
	tree.adopt(cmd)
	err := cmd.Wait()
	output := buf.Bytes()

	exitCode := 0
	descendantsPending := false
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else if errors.Is(err, exec.ErrWaitDelay) {
			// The installer itself exited; only its abandoned descendants kept
			// the output pipes open. Judge the install by the real exit code.
			descendantsPending = true
			if cmd.ProcessState != nil {
				exitCode = cmd.ProcessState.ExitCode()
			}
		} else {
			return 1, procoutput.BytesToUTF8(output), false, err
		}
	}

	// The deadline having passed is NOT on its own a timeout: a wrapper can exit
	// 0 and then have Wait drain its descendants' pipes past the deadline, in
	// which case the deadline killed nothing and the install really succeeded.
	// Only claim a timeout when the process did not finish on its own with a
	// success code — otherwise a good install inside the last installerWaitDelay
	// of the window is reported as a 30-minute hang.
	if ctx.Err() == context.DeadlineExceeded &&
		(cmd.ProcessState == nil || !cmd.ProcessState.Exited() || !installerExitIndicatesSuccess(fileType, exitCode, successExitCodes)) {
		// Only here: the deadline fired on an installer that never finished, so
		// its descendants are part of a hang, not of a legitimate install still
		// landing. Every other path leaves the tree alone.
		tree.kill(cmd)
		return -1, procoutput.BytesToUTF8(output), false,
			fmt.Errorf("installer timed out after %s and was terminated", installTimeout)
	}

	if installerExitIndicatesSuccess(fileType, exitCode, successExitCodes) {
		return exitCode, procoutput.BytesToUTF8(output), descendantsPending, nil
	}

	return exitCode, procoutput.BytesToUTF8(output), descendantsPending, fmt.Errorf("installer exited with code %d", exitCode)
}

// installerExitIndicatesSuccess reports whether an installer exit code means the
// install succeeded. 0 is universal success. 3010 (ERROR_SUCCESS_REBOOT_REQUIRED)
// and 1641 (ERROR_SUCCESS_REBOOT_INITIATED) are Windows installer "success, a
// reboot is pending/underway" codes returned by both MSI and many EXE installers.
// Previously only MSI 3010 was honored, so a reboot-pending EXE install — and any
// MSI returning 1641 — was wrongly reported as failed (#2022).
//
// declared are the package version's vendor-documented success codes (#7038,
// winget's InstallerSuccessCodes analog). They ADD to the defaults above and
// never replace them. They are compared by uint32 bit pattern: a Windows exit
// code is a DWORD that Go widens to a non-negative int, and parseSuccessExitCodes
// has already folded a signed (HRESULT-style) declaration onto the same bits. A
// negative exitCode is Go's "did not exit normally" sentinel, never a real exit
// status, so it can never match a declaration (it must not alias 0xFFFFFFFF).
func installerExitIndicatesSuccess(fileType string, exitCode int, declared []uint32) bool {
	if exitCode == 0 {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(fileType)) {
	case "exe", "msi":
		if exitCode == 3010 || exitCode == 1641 {
			return true
		}
	}
	if exitCode < 0 || int64(exitCode) > math.MaxUint32 {
		return false
	}
	for _, code := range declared {
		if uint32(exitCode) == code {
			return true
		}
	}
	return false
}

// maxSuccessExitCodes mirrors the server-side bound on
// software_versions.success_exit_codes.
const maxSuccessExitCodes = 32

// parseSuccessExitCodes reads the optional successExitCodes payload field (#7038).
// Each entry must be an integer in [-2147483648, 4294967295] — the union of the
// signed and unsigned spellings of a 32-bit Windows exit code, the same range
// winget accepts — and is normalized to its uint32 bit pattern. A malformed
// list is an error rather than being dropped: ignoring it would silently report
// every install that relies on it as failed.
func parseSuccessExitCodes(payload map[string]any) ([]uint32, error) {
	raw, ok := payload["successExitCodes"]
	if !ok || raw == nil {
		return nil, nil
	}
	items, ok := raw.([]any)
	if !ok {
		return nil, fmt.Errorf("successExitCodes must be an array of integers")
	}
	if len(items) > maxSuccessExitCodes {
		return nil, fmt.Errorf("successExitCodes exceeds maximum of %d entries", maxSuccessExitCodes)
	}
	if len(items) == 0 {
		return nil, nil
	}
	codes := make([]uint32, 0, len(items))
	for _, item := range items {
		f, ok := item.(float64)
		if !ok || f != math.Trunc(f) || f < math.MinInt32 || f > math.MaxUint32 {
			return nil, fmt.Errorf("successExitCodes entries must be integers between %d and %d", math.MinInt32, uint64(math.MaxUint32))
		}
		codes = append(codes, uint32(int64(f)))
	}
	return codes, nil
}

func buildMSIExecArgs(localPath, silentInstallArgs string) []string {
	args := strings.ReplaceAll(silentInstallArgs, "{file}", localPath)
	if strings.TrimSpace(args) == "" {
		return []string{"/i", localPath, "/qn", "/norestart"}
	}

	parts := splitCommandLine(args)
	if len(parts) > 0 && strings.EqualFold(filepath.Base(parts[0]), "msiexec") {
		parts = parts[1:]
	}

	referencesFile := false
	for _, part := range parts {
		if part == localPath {
			referencesFile = true
			break
		}
	}
	if !referencesFile {
		parts = append([]string{"/i", localPath}, parts...)
	}
	if len(parts) == 0 {
		return []string{"/i", localPath, "/qn", "/norestart"}
	}
	return parts
}

// dmgCommandContext builds installDMG's child processes. A var (not a direct
// procspawn.CommandContext call) solely so tests can drive the DMG path without a
// real disk image; production behavior is unchanged.
var dmgCommandContext = procspawn.CommandContext

// successExitCodes are the version's declared vendor success codes (#7038). They
// apply to the embedded .pkg — the version's real installer — and never to the
// hdiutil/cp helpers.
func installDMG(ctx context.Context, dmgPath string, successExitCodes []uint32) (int, string, bool, error) {
	// Mount
	mountPoint := filepath.Join(os.TempDir(), "breeze-dmg-mount")
	os.MkdirAll(mountPoint, 0700)

	// hdiutil and cp go through runInstallerCommand for its WaitDelay and its
	// timeout labeling — hdiutil's helper daemon can hold the output pipes, and a
	// wedged mount or a multi-gigabyte copy that hits the deadline must be
	// reported as a timeout, not as the kill's exit code. Neither is an
	// *installer*, so both are run with an empty fileType: only 0 means success,
	// the Windows reboot-pending codes (3010/1641) have no meaning for them.
	// Their descendantsPending is likewise dropped rather than propagated —
	// nothing hdiutil or cp leaves behind is an install still landing on disk.
	mountCmd := dmgCommandContext(ctx, "hdiutil", "attach", dmgPath, "-mountpoint", mountPoint, "-nobrowse", "-quiet")
	if _, out, _, err := runInstallerCommand(ctx, mountCmd, "", nil); err != nil {
		return 1, out, false, fmt.Errorf("failed to mount DMG: %w", err)
	}
	// Best-effort unmount: the install result is already decided by the time this
	// runs, and a failed detach leaves a stale mountpoint rather than a bad
	// install, so there is nothing actionable to report from here.
	defer func() {
		_ = dmgCommandContext(context.Background(), "hdiutil", "detach", mountPoint, "-quiet").Run()
	}()

	// Look for .pkg first, then .app
	entries, _ := os.ReadDir(mountPoint)
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".pkg") {
			pkgPath := filepath.Join(mountPoint, entry.Name())
			// A .pkg postinstall script routinely spawns a lingering child, so
			// this is the DMG case that needs both the WaitDelay escape and the
			// descendantsPending signal that makes detection settle.
			return runInstallerCommand(ctx, dmgCommandContext(ctx, "installer", "-pkg", pkgPath, "-target", "/"), "pkg", successExitCodes)
		}
	}

	// Copy .app to /Applications
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".app") {
			src := filepath.Join(mountPoint, entry.Name())
			dst := filepath.Join("/Applications", entry.Name())
			exitCode, out, _, err := runInstallerCommand(ctx, dmgCommandContext(ctx, "cp", "-R", src, dst), "", nil)
			if err != nil {
				return exitCode, out, false, fmt.Errorf("failed to copy app: %w", err)
			}
			return exitCode, out, false, nil
		}
	}

	return 1, "", false, fmt.Errorf("no .pkg or .app found in DMG")
}

// splitCommandLine splits a command-line string into arguments, respecting double-quoted strings.
func splitCommandLine(s string) []string {
	var args []string
	var current strings.Builder
	inQuote := false

	for _, r := range s {
		switch {
		case r == '"':
			inQuote = !inQuote
		case r == ' ' && !inQuote:
			if current.Len() > 0 {
				args = append(args, current.String())
				current.Reset()
			}
		default:
			current.WriteRune(r)
		}
	}
	if current.Len() > 0 {
		args = append(args, current.String())
	}
	return args
}
