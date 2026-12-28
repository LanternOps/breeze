package heartbeat

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"math"
	"runtime"
	"sort"
	"sync"
	"sync/atomic"

	"github.com/breeze-rmm/agent/internal/config"
	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/secmem"
)

// patchOutcomeVerificationVersion is the outcome-verification contract this
// agent implements (#14130). A result carries it when the command asked for
// verification; the server sends outcomeVerification only to agents new
// enough to have it.
const patchOutcomeVerificationVersion = 1

// patchOutcomeKeySource is the agent's auth token, set once at agent start
// (before the journal recovers interrupted commands). Snapshots are
// authenticated with a key derived from it (patchOutcomeSnapshotKey).
var patchOutcomeKeySource atomic.Pointer[secmem.SecureString]

// setPatchOutcomeKeySource records the token the snapshot key is derived
// from. The token is replaced in place on rotation, so the key follows it;
// snapshots saved under the previous token then fail verification and are
// discarded (their outcome stays unverified).
func setPatchOutcomeKeySource(token *secmem.SecureString) {
	patchOutcomeKeySource.Store(token)
}

// patchOutcomeSnapshotKeyDomain separates this key from every other use of
// the token.
const patchOutcomeSnapshotKeyDomain = "breeze-agent/patch-outcome-snapshot-key/v1"

// patchOutcomeSnapshotKey derives the snapshot MAC key from the agent's auth
// token: HMAC-SHA256(token, domain). The token is a secret the agent already
// holds, kept in its SYSTEM/Administrators-only secrets file, so a local
// standard user cannot compute the key. nil without a token.
func patchOutcomeSnapshotKey(token *secmem.SecureString) []byte {
	t := token.Reveal()
	if t == "" {
		return nil
	}
	m := hmac.New(sha256.New, []byte(t))
	m.Write([]byte(patchOutcomeSnapshotKeyDomain))
	return m.Sum(nil)
}

// patchOutcomeSnapshots returns the one snapshot store, shared by the winget
// provider and the journal's interrupted-result body. Snapshots live directly
// in the agent's data folder, where they are read through the same trust
// check as the pending-restart record. It is built lazily, not where the
// winget provider registers, because the journal recovers interrupted
// commands earlier in agent start than that registration. nil off Windows (no
// winget provider). A variable so tests can substitute a store.
var patchOutcomeSnapshots = sync.OnceValue(func() patching.SnapshotStore {
	if runtime.GOOS != "windows" {
		return nil
	}
	return patching.NewFileSnapshotStore(config.GetDataDir(), func() []byte {
		return patchOutcomeSnapshotKey(patchOutcomeKeySource.Load())
	})
})

// payloadOutcomeVerification reads the command's outcomeVerification as a
// whole JSON number. Anything else (absent, a string, a fraction) is 0, which
// keeps the legacy path.
func payloadOutcomeVerification(payload map[string]any) int {
	switch v := payload["outcomeVerification"].(type) {
	case float64:
		if v != math.Trunc(v) || v < 0 || v > 1<<20 {
			return 0
		}
		return int(v)
	case int:
		return v
	case int64:
		if v < 0 || v > 1<<20 {
			return 0
		}
		return int(v)
	case json.Number:
		n, err := v.Int64()
		if err != nil || n < 0 || n > 1<<20 {
			return 0
		}
		return int(n)
	}
	return 0
}

// verifiedInstallerFor reports whether one install takes the verified path:
// the command asked for verification, the resolved install id is a winget
// one, and the registered winget provider can verify. It returns the provider
// and the package id. Everything else keeps the legacy path untouched.
func (h *Heartbeat) verifiedInstallerFor(payload map[string]any, installID string) (patching.VerifiedInstaller, string, bool) {
	if payloadOutcomeVerification(payload) < 1 || h.patchMgr == nil {
		return nil, "", false
	}
	provider, local, ok := splitPatchID(installID)
	if !ok || provider != "winget" {
		return nil, "", false
	}
	p, ok := h.patchMgr.GetProvider("winget")
	if !ok {
		return nil, "", false
	}
	v, ok := p.(patching.VerifiedInstaller)
	if !ok {
		return nil, "", false
	}
	return v, local, true
}

// addVerifiedOutcomeFields adds contract C2's per-patch fields. wingetCode,
// installerExitCode and restore are omitted when unset.
func addVerifiedOutcomeFields(result map[string]any, vr patching.VerifiedInstallResult) {
	result["provider"] = "winget"
	result["outcome"] = vr.Outcome
	result["fromVersion"] = vr.FromVersion
	result["expectedVersion"] = vr.ExpectedVersion
	result["actedVersion"] = vr.ActedVersion
	result["toVersion"] = vr.ToVersion
	result["timedOut"] = vr.TimedOut
	if vr.WingetCode != "" {
		result["wingetCode"] = vr.WingetCode
	}
	if vr.InstallerExitCode != nil {
		result["installerExitCode"] = *vr.InstallerExitCode
	}
	if vr.Restore != nil {
		restore := map[string]any{
			"attempted": vr.Restore.Attempted,
			"version":   vr.Restore.Version,
			"result":    vr.Restore.Result,
		}
		if vr.Restore.WingetCode != "" {
			restore["wingetCode"] = vr.Restore.WingetCode
		}
		if vr.Restore.InstallerExitCode != nil {
			restore["installerExitCode"] = *vr.Restore.InstallerExitCode
		}
		result["restore"] = restore
	}
}

// patchInterruptedResultBody is install_patches' synthetic interrupted result
// (plan P5). For a command that saved snapshots it reports one failed,
// unverified, interrupted entry per snapshot, so the server knows which
// packages to settle with verify_packages. It runs no winget command and
// deletes nothing. A command with no snapshot keeps the plain interrupted
// result.
func patchInterruptedResultBody(commandID string) (string, bool) {
	store := patchOutcomeSnapshots()
	if store == nil {
		return "", false
	}
	snaps, err := store.ListByCommand(commandID)
	if err != nil {
		log.Warn("reading patch outcome snapshots for an interrupted install failed; reporting it as plainly interrupted",
			"commandId", commandID, "error", err.Error())
		return "", false
	}
	if len(snaps) == 0 {
		return "", false
	}
	sort.Slice(snaps, func(i, j int) bool { return snaps[i].PackageID < snaps[j].PackageID })
	results := make([]map[string]any, 0, len(snaps))
	for _, snap := range snaps {
		entry := map[string]any{
			"id":              snap.PatchRef["id"],
			"source":          snap.PatchRef["source"],
			"externalId":      snap.PatchRef["externalId"],
			"packageId":       snap.PackageID,
			"title":           snap.PatchRef["title"],
			"installId":       snap.Provider + ":" + snap.PackageID,
			"status":          "failed",
			"error":           interruptedCommandError,
			"provider":        snap.Provider,
			"outcome":         patching.OutcomeUnverified,
			"interrupted":     true,
			"fromVersion":     snap.Before.InstalledVersion,
			"expectedVersion": snap.ExpectedVersion,
			"actedVersion":    snap.ActedVersion,
			"toVersion":       "",
			"timedOut":        false,
		}
		results = append(results, entry)
	}
	body, err := json.Marshal(map[string]any{
		"success":             false,
		"installedCount":      0,
		"skippedCount":        0,
		"failedCount":         len(results),
		"rebootRequired":      false,
		"results":             results,
		"outcomeVerification": patchOutcomeVerificationVersion,
	})
	if err != nil {
		log.Warn("encoding the interrupted install result failed", "commandId", commandID, "error", err.Error())
		return "", false
	}
	return string(body), true
}

// attachPatchOutcomeSnapshots gives the registered winget provider the
// snapshot store and prunes snapshots older than patching.SnapshotMaxAge.
// It runs at agent start, after the journal has read the snapshots of any
// interrupted command. A store or provider that is missing leaves verified
// installs classifying in memory only.
func (h *Heartbeat) attachPatchOutcomeSnapshots() {
	store := patchOutcomeSnapshots()
	if store == nil || h.patchMgr == nil {
		return
	}
	if err := store.Prune(patching.SnapshotMaxAge); err != nil {
		log.Warn("pruning old patch outcome snapshots failed", "error", err.Error())
	}
	p, ok := h.patchMgr.GetProvider("winget")
	if !ok {
		return
	}
	if s, ok := p.(interface{ SetSnapshotStore(patching.SnapshotStore) }); ok {
		s.SetSnapshotStore(store)
	}
}
