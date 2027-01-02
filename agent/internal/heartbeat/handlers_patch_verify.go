package heartbeat

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// maxVerifyPackages bounds one verify_packages command (contract C1).
const maxVerifyPackages = 50

// packageVerifier returns the registered winget provider as a
// patching.PackageVerifier.
func (h *Heartbeat) packageVerifier() (patching.PackageVerifier, error) {
	if h.patchMgr == nil {
		return nil, errors.New("patch manager unavailable")
	}
	p, ok := h.patchMgr.GetProvider("winget")
	if !ok {
		return nil, errors.New("winget provider is not available on this device")
	}
	v, ok := p.(patching.PackageVerifier)
	if !ok {
		return nil, errors.New("winget provider cannot verify packages")
	}
	return v, nil
}

// verifyPackagesRequest parses verify_packages' packages: 1 to 50 objects,
// each provider "winget" with a valid package id. Any bad entry rejects the
// whole command, before anything runs.
func verifyPackagesRequest(payload map[string]any) ([]string, error) {
	raw, ok := payload["packages"].([]any)
	if !ok || len(raw) == 0 {
		return nil, errors.New("verify_packages needs at least one package")
	}
	if len(raw) > maxVerifyPackages {
		return nil, fmt.Errorf("verify_packages accepts at most %d packages, got %d", maxVerifyPackages, len(raw))
	}
	ids := make([]string, 0, len(raw))
	for i, item := range raw {
		obj, ok := item.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("package %d is not an object", i)
		}
		provider := tools.GetPayloadString(obj, "provider", "")
		id := tools.GetPayloadString(obj, "packageId", "")
		if provider != "winget" {
			return nil, fmt.Errorf("package %d: provider %q is not supported", i, provider)
		}
		if !patching.IsValidWingetPackageID(id) {
			return nil, fmt.Errorf("package %d: invalid winget package ID %q", i, id)
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// handleVerifyPackages re-reads named packages (#14130). For a package with
// saved snapshots it settles the newest (classify, restore once on missing,
// report under "settled" with its command id) and discards the older ones;
// then it reports the current read. A snapshot whose install is still running
// in this process is left alone.
func handleVerifyPackages(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()
	ids, err := verifyPackagesRequest(cmd.Payload)
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	verifier, err := h.packageVerifier()
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	// Settling can run a restore install as SYSTEM, so it needs the server's
	// flag; without it the command is a plain read and no snapshot is touched.
	settle := payloadOutcomeVerification(cmd.Payload) >= 1
	results := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		entry := map[string]any{"provider": "winget", "packageId": id}
		if settle {
			if settled, ok := settleNewestSnapshot(verifier, id); ok {
				entry["settled"] = settled
			}
		}
		read := verifier.ReadPackage(id)
		entry["state"] = string(read.State)
		entry["installedVersion"] = read.InstalledVersion
		entry["availableVersion"] = read.AvailableVersion
		results = append(results, entry)
	}
	return tools.NewSuccessResult(map[string]any{
		"outcomeVerification": patchOutcomeVerificationVersion,
		"results":             results,
	}, time.Since(start).Milliseconds())
}

// settleNewestSnapshot settles the package's newest snapshot and discards the
// rest. ok is false when there was nothing to settle, the store could not be
// read, or the newest one's install is still running.
func settleNewestSnapshot(verifier patching.PackageVerifier, id string) (map[string]any, bool) {
	store := verifier.Snapshots()
	if store == nil {
		return nil, false
	}
	snaps, err := store.ListByPackage("winget", id)
	if err != nil {
		log.Warn("reading patch outcome snapshots failed", "package", id, "error", err.Error())
		return nil, false
	}
	// Only snapshots of this very package: the restore target is the
	// snapshot's own package, and it must be one the payload names.
	mine := snaps[:0:0]
	for _, snap := range snaps {
		if strings.EqualFold(snap.Provider, "winget") && strings.EqualFold(snap.PackageID, id) {
			mine = append(mine, snap)
		} else {
			log.Warn("ignoring a patch outcome snapshot for a package this verify did not name", "package", id)
		}
	}
	snaps = mine
	if len(snaps) == 0 {
		return nil, false
	}
	newest := snaps[0]
	vr := verifier.SettleSnapshot(newest)
	if errors.Is(vr.Err, patching.ErrSnapshotInFlight) || errors.Is(vr.Err, patching.ErrSnapshotTooYoung) {
		// Its install is running, or may still be after a restart: leave
		// every snapshot of the package for a later verify.
		return nil, false
	}
	if errors.Is(vr.Err, patching.ErrSnapshotDiscarded) {
		// Out of range and already deleted, nothing settled. The older ones
		// stay for a later verify.
		return nil, false
	}
	// SettleSnapshot deletes the snapshot itself except when a reboot is
	// pending; a settle requested here is final, so make sure it is gone.
	if err := verifier.DiscardSnapshot(newest); err != nil {
		log.Warn("deleting a settled patch outcome snapshot failed", "package", id, "error", err.Error())
	}
	// Older snapshots are not settled: their commands already reported
	// interrupted / unverified, and only the newest describes the machine
	// now. Their command ids are reported so the server can tell.
	discarded := make([]string, 0, len(snaps)-1)
	for _, older := range snaps[1:] {
		err := verifier.DiscardSnapshot(older)
		switch {
		case err == nil:
			discarded = append(discarded, older.CommandID)
		case !errors.Is(err, patching.ErrSnapshotInFlight):
			log.Warn("deleting an older patch outcome snapshot failed", "package", id, "error", err.Error())
		}
	}
	settled := map[string]any{
		"commandId":  newest.CommandID,
		"id":         newest.PatchRef["id"],
		"source":     newest.PatchRef["source"],
		"externalId": newest.PatchRef["externalId"],
		"title":      newest.PatchRef["title"],
		"packageId":  newest.PackageID,
	}
	if vr.Err != nil {
		settled["error"] = vr.Err.Error()
	}
	if len(discarded) > 0 {
		settled["discardedCommandIds"] = discarded
	}
	addVerifiedOutcomeFields(settled, vr)
	return settled, true
}

// handleRepairPackage installs a named version, or the latest, of one winget
// package under the hold check, then reads it once (#14130).
func handleRepairPackage(h *Heartbeat, cmd Command) tools.CommandResult {
	start := time.Now()
	provider := tools.GetPayloadString(cmd.Payload, "provider", "")
	id := tools.GetPayloadString(cmd.Payload, "packageId", "")
	if provider != "winget" {
		return tools.NewErrorResult(fmt.Errorf("repair_package: provider %q is not supported", provider), time.Since(start).Milliseconds())
	}
	if !patching.IsValidWingetPackageID(id) {
		return tools.NewErrorResult(fmt.Errorf("repair_package: invalid winget package ID %q", id), time.Since(start).Milliseconds())
	}
	verifier, err := h.packageVerifier()
	if err != nil {
		return tools.NewErrorResult(err, time.Since(start).Milliseconds())
	}
	version := strings.TrimSpace(tools.GetPayloadString(cmd.Payload, "version", ""))
	held := tools.GetPayloadStringSlice(cmd.Payload, "heldVersions")
	vr := verifier.RepairPackage(id, version, held)

	entry := map[string]any{
		"provider":     "winget",
		"packageId":    id,
		"outcome":      vr.Outcome,
		"actedVersion": vr.ActedVersion,
		"toVersion":    vr.ToVersion,
		"timedOut":     vr.TimedOut,
	}
	switch {
	case vr.Err != nil:
		entry["status"] = "failed"
		entry["error"] = vr.Err.Error()
	case vr.Skipped:
		entry["status"] = "skipped"
		entry["skipReason"] = vr.SkipReason
	default:
		entry["status"] = "installed"
		entry["rebootRequired"] = vr.RebootRequired
	}
	if vr.WingetCode != "" {
		entry["wingetCode"] = vr.WingetCode
	}
	if vr.InstallerExitCode != nil {
		entry["installerExitCode"] = *vr.InstallerExitCode
	}
	summary := map[string]any{
		"outcomeVerification": patchOutcomeVerificationVersion,
		"results":             []map[string]any{entry},
	}
	if vr.Err != nil {
		res := tools.NewSuccessResult(summary, time.Since(start).Milliseconds())
		res.Status = "failed"
		res.ExitCode = 1
		res.Error = vr.Err.Error()
		return res
	}
	return tools.NewSuccessResult(summary, time.Since(start).Milliseconds())
}
