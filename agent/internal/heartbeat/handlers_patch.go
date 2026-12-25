package heartbeat

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/remote/tools"
	"github.com/breeze-rmm/agent/internal/restartsuspend"
	"github.com/breeze-rmm/agent/internal/systemrestore"
)

// Accepted bounds for the schedule_reboot deferral budget (#3207). They mirror
// the API-side CHECK constraints and zod validator exactly
// (apps/api/src/services/patchRebootHandler.ts: MAX_REBOOT_DEFERRALS,
// MIN/MAX_REBOOT_DEFERRAL_MINUTES). Duplicated rather than derived because the
// agent must reject a payload the API could not have produced, whatever version
// of the API sent it.
const (
	minPayloadDeferrals       = 1
	maxPayloadDeferrals       = 10
	minPayloadDeferralMinutes = 5
	maxPayloadDeferralMinutes = 1440
)

func init() {
	handlerRegistry[tools.CmdPatchScan] = handlePatchScan
	handlerRegistry[tools.CmdInstallPatches] = handleInstallPatches
	interruptedResultBodies[tools.CmdInstallPatches] = patchInterruptedResultBody
	handlerRegistry[tools.CmdVerifyPackages] = handleVerifyPackages
	handlerRegistry[tools.CmdRepairPackage] = handleRepairPackage
	handlerRegistry[tools.CmdRollbackPatches] = handleRollbackPatches
	handlerRegistry[tools.CmdDownloadPatches] = handleDownloadPatches
	handlerRegistry[tools.CmdScheduleReboot] = handleScheduleReboot
	handlerRegistry[tools.CmdCancelReboot] = handleCancelReboot
	handlerRegistry[tools.CmdGetRebootStatus] = handleGetRebootStatus
}

func handlePatchScan(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()
	source := tools.GetPayloadString(cmd.Payload, "source", "")

	if source != "" {
		log.Info("patch scan requested", "source", source)
	}

	pendingItems, installedItems, coveredSources, installedCoveredSources, err := h.collectPatchInventory()
	// Read before err is rebuilt as a plain warning string below.
	var degraded *patching.ScanDegradedError
	scanDegraded := errors.As(err, &degraded)
	// A complete installed listing is worth uploading even when empty (#14480);
	// only an untargeted scan sends one.
	completeInstalled := source == "" && len(installedCoveredSources) > 0
	if err != nil && len(pendingItems) == 0 && len(installedItems) == 0 && !completeInstalled {
		log.Error("patch scan failed", "source", source, "error", err.Error())
		return h.patchScanErrorResult(err, time.Since(start).Milliseconds())
	}
	if err != nil {
		// Partial success: at least one provider produced items but another
		// scan errored. The failed provider is excluded from coveredSources, so
		// its bucket won't be swept — surface the error so that tombstoning
		// change is explainable rather than silently swallowed (#2217).
		log.Warn("patch scan partial failure; some providers did not scan",
			"source", source, "error", err.Error())
	}
	if source != "" {
		// A targeted upload sweeps the source's pending rows before re-upserting.
		// If this source's provider didn't actually scan (skipped or failed),
		// uploading the filtered-empty result would tombstone rows the scan never
		// looked at (#2217) — fail the command instead. Updates that were found
		// all the same go in a report that covers no source, which sweeps nothing.
		if coveredSources != nil && !slices.Contains(coveredSources, source) {
			if found := filterPatchInventoryItemsBySource(pendingItems, source); len(found) > 0 {
				if sendErr, _ := h.sendPatchInventoryData(found, nil, "", true, []string{}, nil); sendErr != nil {
					log.Warn("failed to send the updates of an incomplete patch scan", "source", source, "error", sendErr.Error())
				}
			}
			uncovered := fmt.Errorf("patch source %q could not be scanned (provider skipped or failed)", source)
			if err != nil {
				uncovered = fmt.Errorf("patch source %q could not be scanned completely: %w", source, err)
			}
			log.Warn("patch scan did not cover requested source", "source", source)
			return h.patchScanErrorResult(uncovered, time.Since(start).Milliseconds())
		}
		// The requested source is covered, so a degraded scan is that of another one.
		scanDegraded = false
		pendingItems = filterPatchInventoryItemsBySource(pendingItems, source)
		installedItems = filterPatchInventoryItemsBySource(installedItems, source)
	}
	installedItems = installedPatchStateItems(installedItems)

	if source != "" {
		// A targeted scan reports one source; its installed upload never
		// claims completeness (sendPatchInventoryData ignores it there too).
		installedCoveredSources = nil
	}
	pendingErr, installedErr := h.sendPatchInventoryData(pendingItems, installedItems, source, source == "", coveredSources, installedCoveredSources)
	if pendingErr != nil {
		err = fmt.Errorf("pending patch inventory send failed: %w", pendingErr)
		log.Error("patch scan inventory send failed",
			"source", source,
			"pendingCount", len(pendingItems),
			"installedCount", len(installedItems),
			"error", err.Error(),
		)
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}

	if err != nil || installedErr != nil {
		warning := errorString(err)
		if installedErr != nil {
			if warning != "" {
				warning += "; "
			}
			warning += "installed patch inventory send failed: " + installedErr.Error()
		}
		log.Warn("patch scan completed with warning",
			"source", source,
			"pendingCount", len(pendingItems),
			"installedCount", len(installedItems),
			"error", warning,
		)
		err = errors.New(warning)
	} else {
		log.Info("patch scan completed",
			"source", source,
			"pendingCount", len(pendingItems),
			"installedCount", len(installedItems),
		)
	}

	result := map[string]any{
		"pendingCount":   len(pendingItems),
		"installedCount": len(installedItems),
		"warning":        errorString(err),
	}
	// Report the per-user winget coverage axis explicitly. Without it a device
	// where nobody was logged in is indistinguishable from one with no per-user
	// updates, and the UI would under-report rather than say "per-user apps not
	// scanned" (#2727). Only present on devices with a winget provider.
	if userScan, present := h.wingetUserScopeStatus(); present {
		result["userScopeScanned"] = userScan.Scanned
		if !userScan.Scanned && userScan.Reason != "" {
			result["userScopeSkipReason"] = userScan.Reason
		}
	}
	if reason := h.wingetMachineScanFailure(); reason != "" {
		result["thirdPartyScanFailure"] = reason
	}
	// A provider that scanned from stale data (apt with an index it could not
	// refresh) has had its findings uploaded above, but the scan itself is not
	// a success: with zero pending updates a completed result reads as "up to
	// date" (#13263). Fail the command with the reason and keep the counts. The
	// same when the operating system's own updates could not be scanned at all.
	if scanDegraded || (err != nil && source == "" && h.systemPatchSourceUncovered(coveredSources)) {
		log.Warn("patch scan incomplete; reporting the command as failed", "source", source, "error", err.Error())
		res := h.patchScanErrorResult(err, time.Since(start).Milliseconds())
		if data, mErr := json.Marshal(result); mErr == nil {
			res.Stdout = string(data)
		}
		return res
	}
	return tools.NewSuccessResult(result, time.Since(start).Milliseconds())
}

// systemPatchSourceUncovered reports whether the scan did not cover the updates
// of the operating system. A package manager that failed beside them is only a
// warning. Nil coverage is the collector path, which cannot tell.
func (h *Heartbeat) systemPatchSourceUncovered(coveredSources []string) bool {
	if coveredSources == nil {
		return false
	}
	return slices.ContainsFunc(h.uncoveredPatchSources(h.patchMgr.ProviderIDs(), coveredSources), func(source string) bool {
		return source == "microsoft" || source == "apple" || source == "linux"
	})
}

// patchScanErrorResult is the failed patch_scan result. When the SYSTEM winget
// machine pass is what failed, it also carries {"thirdPartyScanFailure": ...}
// in Stdout, the same place a completed scan's payload goes: the server stores
// the envelope as-is and the device Patches tab reads the reason from there
// (#12835). Error keeps the full message for the command history.
func (h *Heartbeat) patchScanErrorResult(err error, durationMs int64) tools.CommandResult {
	res := tools.NewErrorResult(err, durationMs)
	if reason := h.wingetMachineScanFailure(); reason != "" {
		if data, mErr := json.Marshal(map[string]any{"thirdPartyScanFailure": reason}); mErr == nil {
			res.Stdout = string(data)
		}
	}
	return res
}

func filterPatchInventoryItemsBySource(items []map[string]any, source string) []map[string]any {
	filtered := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if itemSource, ok := item["source"].(string); ok && itemSource == source {
			filtered = append(filtered, item)
		}
	}
	return filtered
}

// patchInstallPreflight runs the install pre-flight checks and returns the
// first failure, or nil. A var solely so tests can drive the "preflight
// rejected the command" path without Windows Update.
var patchInstallPreflight = func(h *Heartbeat) error {
	opts := patching.PreflightOptionsFromConfig(h.config)
	pfResult := patching.RunPreflight(opts)
	for _, check := range pfResult.Checks {
		if check.Passed {
			log.Debug("preflight passed", "check", check.Name, "message", check.Message)
		} else {
			log.Warn("preflight failed", "check", check.Name, "message", check.Message)
		}
	}
	if pfResult.OK {
		return nil
	}
	if err := pfResult.FirstError(); err != nil {
		return err
	}
	return errors.New("patch install preflight failed")
}

func handleInstallPatches(h *Heartbeat, cmd Command) (result tools.CommandResult) {
	start := time.Now()

	// #4609 W07: ONE System Restore checkpoint per install_patches COMMAND,
	// not per patch. The per-update call that used to live in
	// patching/windows.go produced N "successes" for at most one real point
	// under the Windows creation-frequency throttle. A missing block here
	// means legacy best-effort enabled (Global Constraint 7).
	refs := h.patchRefsFromPayload(cmd.Payload)
	cp := newCommandCheckpoint(cmd.Payload, true, fmt.Sprintf("install %d update(s)", len(refs)))
	// Every return path reports: a stamped request that never reached the
	// checkpoint (preflight rejection, nothing installable, every update
	// already installed) becomes skipped_no_mutation rather than vanishing.
	defer func() { result.RestorePoint = cp.Report() }()

	// Run pre-flight checks before install
	if err := patchInstallPreflight(h); err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}

	// Taken LAZILY, at the first update the provider is actually about to
	// install: for Windows Update that is after its own "already installed /
	// no longer offered" check and the download (the spot the old per-update
	// call used); any other provider calls the hook just before Install.
	// Definitions updates never trigger it, by the device-observed category
	// when the provider reports one, else by the server's catalog category.
	// The Checkpoint makes the per-update calls at-most-once.
	var sawDefinitions atomic.Bool
	before := func(ref patchCommandRef, providerCategory string) {
		if isDefinitionsUpdate(ref, providerCategory) {
			sawDefinitions.Store(true)
			return
		}
		takeCheckpoint(cp)
	}
	result = h.executePatchInstall(cmd.ID, cmd.Payload, false, before)
	if sawDefinitions.Load() {
		// No-op once a checkpoint was taken: only an all-definitions command
		// that installed something is reported this way.
		cp.Skip(systemrestore.StatusSkippedDefinitions, "only definitions updates were installed")
	}
	return result
}

// isDefinitionsUpdate decides whether one update is a definitions update for
// the checkpoint skip. The provider's device-observed category wins when it
// has one; otherwise the server's catalog category (sent only alongside a
// stamped block). UNKNOWN OR EMPTY COUNTS AS RISKY: an unlabelled update might
// be anything, so we fail toward taking the checkpoint.
func isDefinitionsUpdate(ref patchCommandRef, providerCategory string) bool {
	category := strings.TrimSpace(providerCategory)
	if category == "" {
		category = strings.TrimSpace(ref.Category)
	}
	return strings.EqualFold(category, "definitions")
}

func handleRollbackPatches(h *Heartbeat, cmd Command) tools.CommandResult {
	return h.executePatchInstallCommand(cmd.Payload, true)
}

func handleDownloadPatches(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()

	// Run pre-flight for downloads (disk + service health only, skip battery/maintenance)
	opts := patching.PreflightOptionsFromConfig(h.config)
	opts.CheckACPower = false
	opts.CheckMaintWindow = false
	pfResult := patching.RunPreflight(opts)
	for _, check := range pfResult.Checks {
		if !check.Passed {
			log.Warn("download preflight failed", "check", check.Name, "message", check.Message)
		}
	}
	if !pfResult.OK {
		return tools.NewErrorResult(pfResult.FirstError(), time.Since(start).Milliseconds())
	}

	if h.patchMgr == nil || len(h.patchMgr.ProviderIDs()) == 0 {
		return tools.NewErrorResult(fmt.Errorf("no patch providers available"), time.Since(start).Milliseconds())
	}

	patchIDs := tools.GetPayloadStringSlice(cmd.Payload, "patchIds")
	if len(patchIDs) == 0 {
		return tools.NewErrorResult(fmt.Errorf("no patchIds provided"), time.Since(start).Milliseconds())
	}

	// Progress callback sends events via WebSocket
	var progressFn patching.ProgressCallback
	if h.wsClient != nil {
		progressFn = func(event patching.ProgressEvent) {
			_ = h.wsClient.SendPatchProgress(cmd.ID, event)
		}
	}

	results, err := h.patchMgr.DownloadPatches(patchIDs, progressFn)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}

	successCount := 0
	failedCount := 0
	downloadResults := make([]map[string]any, len(results))
	for i, r := range results {
		downloadResults[i] = map[string]any{
			"patchId": r.PatchID,
			"success": r.Success,
			"message": r.Message,
		}
		if r.Success {
			successCount++
		} else {
			failedCount++
		}
	}

	return tools.NewSuccessResult(map[string]any{
		"downloadedCount": successCount,
		"failedCount":     failedCount,
		"results":         downloadResults,
	}, time.Since(start).Milliseconds())
}

func handleScheduleReboot(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()
	if h.rebootMgr == nil {
		return tools.NewErrorResult(fmt.Errorf("reboot manager not available"), time.Since(start).Milliseconds())
	}

	// Strict parse: the 1-10080 range check below would happily pass the
	// silent 60-minute default, so a malformed delayMinutes used to schedule a
	// reboot an hour out instead of when the operator asked (issue #3373).
	delayMinutes, err := tools.ParsePayloadInt(cmd.Payload, "delayMinutes", 60)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	if delayMinutes < 1 || delayMinutes > 10080 { // 1 min to 7 days
		return tools.NewErrorResult(fmt.Errorf("delayMinutes must be 1-10080, got %d", delayMinutes), time.Since(start).Milliseconds())
	}
	reason := tools.GetPayloadString(cmd.Payload, "reason", "Scheduled by administrator")
	source := tools.GetPayloadString(cmd.Payload, "source", "manual")

	delay := time.Duration(delayMinutes) * time.Minute
	deadline := time.Now().Add(delay)

	// Allow overriding deadline via payload. Strict since #3207: a malformed
	// deadline used to be swallowed, leaving deadline = now+delay, which now
	// silently collapses the deferral budget to nothing. Fail the command
	// instead of quietly delivering a different policy than the API asked for.
	if deadlineStr := tools.GetPayloadString(cmd.Payload, "deadline", ""); deadlineStr != "" {
		parsed, err := time.Parse(time.RFC3339, deadlineStr)
		if err != nil {
			return tools.NewErrorResult(fmt.Errorf("invalid deadline %q: %w", deadlineStr, err), time.Since(start).Milliseconds())
		}
		deadline = parsed
	}

	// Deferral budget (#3207). Absent keys mean OFF: an old API never sends
	// them, and "not mentioned" must never widen what the agent will do.
	// Ranges mirror the API-side CHECK constraints so a forged or corrupted
	// payload is REJECTED rather than clamped — a silent clamp is how #3373
	// turned a malformed delayMinutes into a 60-minute reboot.
	opts := patching.RebootOptions{}
	// GetPayloadBool swallows a non-boolean, which fails safe (deferral stays
	// off) but is otherwise invisible. Say so, or "why does this device not
	// offer postponements" has no signal at all to start from.
	if raw, present := cmd.Payload["allowDeferral"]; present {
		if _, ok := raw.(bool); !ok {
			log.Warn("schedule_reboot allowDeferral is not a boolean; treating deferral as disabled",
				"got", fmt.Sprintf("%T", raw))
		}
	}
	if tools.GetPayloadBool(cmd.Payload, "allowDeferral", false) {
		maxDeferrals, err := tools.ParsePayloadInt(cmd.Payload, "maxDeferrals", 0)
		if err != nil {
			return tools.NewErrorResult(err, time.Since(start).Milliseconds())
		}
		deferralMinutes, err := tools.ParsePayloadInt(cmd.Payload, "deferralMinutes", 0)
		if err != nil {
			return tools.NewErrorResult(err, time.Since(start).Milliseconds())
		}
		if maxDeferrals < minPayloadDeferrals || maxDeferrals > maxPayloadDeferrals {
			return tools.NewErrorResult(
				fmt.Errorf("maxDeferrals must be %d-%d, got %d", minPayloadDeferrals, maxPayloadDeferrals, maxDeferrals),
				time.Since(start).Milliseconds())
		}
		if deferralMinutes < minPayloadDeferralMinutes || deferralMinutes > maxPayloadDeferralMinutes {
			return tools.NewErrorResult(
				fmt.Errorf("deferralMinutes must be %d-%d, got %d", minPayloadDeferralMinutes, maxPayloadDeferralMinutes, deferralMinutes),
				time.Since(start).Milliseconds())
		}
		opts.Deferral = patching.DeferralPolicy{
			Allowed:         true,
			MaxDeferrals:    maxDeferrals,
			DeferralMinutes: deferralMinutes,
		}
	}

	// Custom warning copy (#8030). Absent keys keep the built-in text; invalid
	// ones are dropped and logged rather than failing the command — see
	// patching.SanitizeRebootPromptText for why that, and not rejection, is
	// the safe direction for text.
	var promptIgnored []string
	opts.Prompt, promptIgnored = rebootPromptTextFromPayload(cmd.Payload)

	// Deadline action (#11065 W06). Absent is today's force. Strict, unlike the
	// prompt text: an action this agent does not know must fail the command,
	// never quietly become "force the restart at the deadline". A hold also
	// needs the window close itself, not the now+delay fallback.
	rawAction, actionPresent := cmd.Payload["deadlineAction"]
	actionStr, isString := rawAction.(string)
	if actionPresent && !isString {
		return tools.NewErrorResult(fmt.Errorf("deadlineAction must be a string, got %T", rawAction), time.Since(start).Milliseconds())
	}
	action, err := patching.ParseDeadlineAction(actionStr, actionPresent)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	if action == patching.DeadlineActionHold && tools.GetPayloadString(cmd.Payload, "deadline", "") == "" {
		return tools.NewErrorResult(fmt.Errorf("deadlineAction hold needs a deadline"), time.Since(start).Milliseconds())
	}
	opts.DeadlineAction = action

	// #12321: the server-only BitLocker request, read at the top level only.
	suspend, err := tools.ParsePayloadTrue(cmd.Payload, tools.SuspendBitLockerKey)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	if suspend && !restartsuspend.Default().Wired() {
		// Refused on arrival, not hours later when the restart fires.
		return tools.NewErrorResult(restartsuspend.ErrNotWired, time.Since(start).Milliseconds())
	}
	opts.SuspendBitLocker = suspend
	if suspend {
		opts.SuspendOwner = cmd.ID
	}

	if err := h.rebootMgr.ScheduleWithOptions(delay, deadline, reason, source, opts); err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}

	state := h.rebootMgr.State()
	stateMap := rebootStateToMap(state)
	if len(promptIgnored) > 0 {
		// The API validates before sending, so this only happens on version
		// skew or a validator mismatch. Report it on the command result so it
		// is visible from the console, not only in this agent's log.
		stateMap["promptTextIgnored"] = promptIgnored
	}

	return tools.NewSuccessResult(stateMap, time.Since(start).Milliseconds())
}

// rebootPromptTextFromPayload reads the optional #8030 prompt keys. A key that
// is present but not a string is treated as absent (and logged), the same
// fail-safe direction as allowDeferral above: it can only ever fall back to the
// built-in text. The second result names every field that was present but
// ignored ("title", "body", "button").
func rebootPromptTextFromPayload(payload map[string]any) (patching.RebootPromptText, []string) {
	var ignored []string
	field := func(key, name string) string {
		raw, present := payload[key]
		if !present {
			return ""
		}
		s, ok := raw.(string)
		if !ok {
			log.Warn("schedule_reboot prompt text is not a string; using the built-in text",
				"key", key, "got", fmt.Sprintf("%T", raw))
			ignored = append(ignored, name)
			return ""
		}
		return s
	}
	text, dropped := patching.SanitizeRebootPromptText(patching.RebootPromptText{
		Title:  field("promptTitle", "title"),
		Body:   field("promptBody", "body"),
		Button: field("promptButton", "button"),
	})
	if len(dropped) > 0 {
		log.Warn("schedule_reboot prompt text failed validation; using the built-in text for those fields",
			"fields", dropped)
	}
	return text, append(ignored, dropped...)
}

func handleCancelReboot(h *Heartbeat, _ Command) tools.CommandResult {
	start := time.Now()
	if h.rebootMgr == nil {
		return tools.NewErrorResult(fmt.Errorf("reboot manager not available"), time.Since(start).Milliseconds())
	}

	err := h.rebootMgr.Cancel()
	return cancelRebootResult(err, time.Since(start).Milliseconds())
}

// cancelRebootReasonNothingScheduled is the reason a cancel_reboot that found
// nothing to cancel completes with.
const cancelRebootReasonNothingScheduled = "no_reboot_scheduled"

// cancelRebootResult maps Cancel's outcome onto the command result (#10186).
//
// Nothing pending is a success, not a failure: the caller wanted the restart
// off and it is off, and a red command in the device's activity made every
// automation and the console special-case it. It completes with
// cancelled:false so a caller can still tell "I stopped a restart" from
// "there was none". Every other error stays a failure — those are the cases
// where the machine may still go down (an OS countdown that could not be
// aborted, a shutdown already being handed to the OS).
func cancelRebootResult(err error, durationMs int64) tools.CommandResult {
	if errors.Is(err, patching.ErrNoRebootScheduled) {
		return tools.NewSuccessResult(map[string]any{
			"cancelled": false,
			"reason":    cancelRebootReasonNothingScheduled,
		}, durationMs)
	}
	if err != nil {
		return tools.NewErrorResult(err, durationMs)
	}
	return tools.NewSuccessResult(map[string]any{"cancelled": true}, durationMs)
}

func handleGetRebootStatus(h *Heartbeat, _ Command) tools.CommandResult {
	start := time.Now()
	if h.rebootMgr == nil {
		return tools.NewErrorResult(fmt.Errorf("reboot manager not available"), time.Since(start).Milliseconds())
	}

	state := h.rebootMgr.State()
	stateMap := rebootStateToMap(state)

	return tools.NewSuccessResult(stateMap, time.Since(start).Milliseconds())
}

func rebootStateToMap(state patching.RebootState) map[string]any {
	stateJSON, err := json.Marshal(state)
	if err != nil {
		return map[string]any{"error": err.Error()}
	}
	var stateMap map[string]any
	if err := json.Unmarshal(stateJSON, &stateMap); err != nil {
		return map[string]any{"error": err.Error()}
	}
	return stateMap
}
