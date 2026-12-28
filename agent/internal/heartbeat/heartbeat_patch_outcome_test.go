package heartbeat

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/secmem"
)

// verifiedMockProvider is a "winget" provider that also implements
// patching.VerifiedInstaller.
type verifiedMockProvider struct {
	heartbeatMockProvider
	requests []patching.VerifiedInstallRequest
	answer   func(req patching.VerifiedInstallRequest) patching.VerifiedInstallResult
}

func (p *verifiedMockProvider) InstallVerified(req patching.VerifiedInstallRequest) patching.VerifiedInstallResult {
	p.requests = append(p.requests, req)
	return p.answer(req)
}

func newVerifiedMock(answer func(req patching.VerifiedInstallRequest) patching.VerifiedInstallResult) *verifiedMockProvider {
	return &verifiedMockProvider{heartbeatMockProvider: heartbeatMockProvider{id: "winget"}, answer: answer}
}

func zipPatchPayload(flag any) map[string]any {
	payload := map[string]any{
		"patches": []any{map[string]any{
			"id": "p-1", "source": "third_party", "externalId": "winget:7zip.7zip", "title": "7-Zip",
			"packageId": "7zip.7zip", "expectedVersion": "26.06", "restoreOnMissing": true,
			"heldVersions": []any{"25.01"},
		}},
	}
	if flag != nil {
		payload["outcomeVerification"] = flag
	}
	return payload
}

func patchSummary(t *testing.T, stdout string) map[string]any {
	t.Helper()
	var summary map[string]any
	if err := json.Unmarshal([]byte(stdout), &summary); err != nil {
		t.Fatalf("stdout is not JSON: %v (%q)", err, stdout)
	}
	return summary
}

func onlyResult(t *testing.T, summary map[string]any) map[string]any {
	t.Helper()
	results, _ := summary["results"].([]any)
	if len(results) != 1 {
		t.Fatalf("results: %+v", summary["results"])
	}
	return results[0].(map[string]any)
}

// Hard rule: without outcomeVerification >= 1 the install path's argv and
// result JSON are byte for byte what they were before #14130. The golden is
// the output of the pre-#14130 code for this payload.
func TestExecutePatchInstallLegacyPathWithoutFlag(t *testing.T) {
	const golden = `{"failedCount":0,"installedCount":1,"rebootRequired":false,"results":[{"externalId":"winget:7zip.7zip","id":"p-1","installId":"winget:7zip.7zip","message":"ok","packageId":"7zip.7zip","rebootRequired":false,"source":"third_party","status":"installed","title":"7-Zip"}],"skippedCount":0,"success":true}`
	for name, flag := range map[string]any{"absent": nil, "zero": float64(0), "string": "1", "negative": float64(-1)} {
		t.Run(name, func(t *testing.T) {
			p := newVerifiedMock(func(patching.VerifiedInstallRequest) patching.VerifiedInstallResult {
				t.Fatal("verified path taken without the flag")
				return patching.VerifiedInstallResult{}
			})
			h := &Heartbeat{patchMgr: patching.NewPatchManager(p), stopChan: make(chan struct{})}
			defer close(h.stopChan)
			result := h.executePatchInstallCommand(zipPatchPayload(flag), false)
			if result.Stdout != golden {
				t.Fatalf("stdout changed:\n got %s\nwant %s", result.Stdout, golden)
			}
			if len(p.requests) != 0 || len(p.installIDs) != 1 || p.installIDs[0] != "7zip.7zip" {
				t.Fatalf("verified %d, legacy installs %q", len(p.requests), p.installIDs)
			}
		})
	}
}

func updatedResult(req patching.VerifiedInstallRequest) patching.VerifiedInstallResult {
	if req.BeforeInstall != nil {
		req.BeforeInstall()
	}
	code := 0
	return patching.VerifiedInstallResult{
		InstallResult:     patching.InstallResult{PatchID: req.PackageID, Provider: "winget", Message: "Successfully installed"},
		Outcome:           patching.OutcomeUpdated,
		FromVersion:       "24.09",
		ExpectedVersion:   req.ExpectedVersion,
		ActedVersion:      "26.06",
		ToVersion:         "26.06",
		WingetCode:        "0x00000000",
		InstallerExitCode: &code,
	}
}

func TestExecutePatchInstallVerifiedPathAddsOutcomeFields(t *testing.T) {
	p := newVerifiedMock(updatedResult)
	h := &Heartbeat{patchMgr: patching.NewPatchManager(p), stopChan: make(chan struct{})}
	defer close(h.stopChan)

	result := h.executePatchInstall("cmd-1", zipPatchPayload(float64(1)), false, nil)

	if result.Status != "completed" || len(p.installIDs) != 0 || len(p.requests) != 1 {
		t.Fatalf("status %s, legacy %q, verified %d", result.Status, p.installIDs, len(p.requests))
	}
	req := p.requests[0]
	if req.CommandID != "cmd-1" || req.PackageID != "7zip.7zip" || req.ExpectedVersion != "26.06" ||
		!req.RestoreOnMissing || len(req.HeldVersions) != 1 || req.HeldVersions[0] != "25.01" ||
		req.PatchRef["id"] != "p-1" || req.PatchRef["externalId"] != "winget:7zip.7zip" || req.PatchRef["source"] != "third_party" || req.PatchRef["title"] != "7-Zip" {
		t.Fatalf("request %+v", req)
	}
	summary := patchSummary(t, result.Stdout)
	if summary["outcomeVerification"] != float64(1) || summary["installedCount"] != float64(1) {
		t.Fatalf("summary %+v", summary)
	}
	entry := onlyResult(t, summary)
	want := map[string]any{
		"id": "p-1", "source": "third_party", "externalId": "winget:7zip.7zip", "packageId": "7zip.7zip", "title": "7-Zip",
		"installId": "winget:7zip.7zip", "status": "installed", "rebootRequired": false, "message": "Successfully installed",
		"provider": "winget", "outcome": "updated", "fromVersion": "24.09", "expectedVersion": "26.06",
		"actedVersion": "26.06", "toVersion": "26.06", "wingetCode": "0x00000000", "installerExitCode": float64(0),
		"timedOut": false,
	}
	for k, v := range want {
		if entry[k] != v {
			t.Errorf("%s = %#v, want %#v", k, entry[k], v)
		}
	}
	if _, ok := entry["restore"]; ok {
		t.Errorf("restore reported without an attempt: %+v", entry)
	}
}

func TestExecutePatchInstallVerifiedOmitsUnsetFieldsAndReportsRestore(t *testing.T) {
	p := newVerifiedMock(func(req patching.VerifiedInstallRequest) patching.VerifiedInstallResult {
		exit := 1603
		return patching.VerifiedInstallResult{
			InstallResult: patching.InstallResult{PatchID: req.PackageID, Provider: "winget"},
			Err:           errors.New("winget install failed (exit -1978335226): Installer failed with exit code: 1603"),
			Outcome:       patching.OutcomeMissing, FromVersion: "24.09", ActedVersion: "26.06",
			WingetCode: "0x8A150006", InstallerExitCode: &exit, TimedOut: true,
			Restore: &patching.RestoreReport{Attempted: true, Version: "24.09", Result: patching.RestoreResultRestored, WingetCode: "0x00000000"},
		}
	})
	h := &Heartbeat{patchMgr: patching.NewPatchManager(p), stopChan: make(chan struct{})}
	defer close(h.stopChan)

	result := h.executePatchInstall("cmd-1", zipPatchPayload(float64(1)), false, nil)
	if result.Status != "failed" {
		t.Fatalf("status %s", result.Status)
	}
	summary := patchSummary(t, result.Stdout)
	if summary["failedCount"] != float64(1) || summary["outcomeVerification"] != float64(1) {
		t.Fatalf("summary %+v", summary)
	}
	entry := onlyResult(t, summary)
	if entry["status"] != "failed" || entry["error"] == nil || entry["outcome"] != "missing" ||
		entry["toVersion"] != "" || entry["installerExitCode"] != float64(1603) || entry["timedOut"] != true {
		t.Fatalf("entry %+v", entry)
	}
	restore, _ := entry["restore"].(map[string]any)
	if restore["attempted"] != true || restore["version"] != "24.09" || restore["result"] != "restored" ||
		restore["wingetCode"] != "0x00000000" {
		t.Fatalf("restore %+v", restore)
	}
	if _, ok := restore["installerExitCode"]; ok {
		t.Fatalf("restore installerExitCode reported though unset: %+v", restore)
	}
}

func TestExecutePatchInstallVerifiedNoWingetCodeWhenNothingRan(t *testing.T) {
	p := newVerifiedMock(func(req patching.VerifiedInstallRequest) patching.VerifiedInstallResult {
		return patching.VerifiedInstallResult{
			InstallResult: patching.InstallResult{PatchID: req.PackageID, Provider: "winget", Skipped: true,
				SkipReason: patching.SkipReasonVersionHeld, Message: "held"},
			Outcome: patching.OutcomeUnverified, FromVersion: "24.09",
		}
	})
	h := &Heartbeat{patchMgr: patching.NewPatchManager(p), stopChan: make(chan struct{})}
	defer close(h.stopChan)
	entry := onlyResult(t, patchSummary(t, h.executePatchInstall("cmd-1", zipPatchPayload(float64(1)), false, nil).Stdout))
	for _, k := range []string{"wingetCode", "installerExitCode", "restore", "interrupted"} {
		if _, ok := entry[k]; ok {
			t.Errorf("%s reported: %+v", k, entry)
		}
	}
}

func TestExecutePatchInstallHeldSkipIsNotAFailure(t *testing.T) {
	p := newVerifiedMock(func(req patching.VerifiedInstallRequest) patching.VerifiedInstallResult {
		return patching.VerifiedInstallResult{
			InstallResult: patching.InstallResult{PatchID: req.PackageID, Provider: "winget", Skipped: true,
				SkipReason: patching.SkipReasonVersionHeld, Message: "version 26.06 of 7zip.7zip is held"},
			Outcome: patching.OutcomeUnverified, FromVersion: "24.09", ExpectedVersion: req.ExpectedVersion,
		}
	})
	h := &Heartbeat{patchMgr: patching.NewPatchManager(p), stopChan: make(chan struct{})}
	defer close(h.stopChan)
	result := h.executePatchInstall("cmd-1", zipPatchPayload(float64(1)), false, nil)
	summary := patchSummary(t, result.Stdout)
	if result.Status != "completed" || summary["skippedCount"] != float64(1) || summary["failedCount"] != float64(0) || summary["installedCount"] != float64(0) {
		t.Fatalf("status %s summary %+v", result.Status, summary)
	}
	entry := onlyResult(t, summary)
	if entry["status"] != "skipped" || entry["skipReason"] != "version_held" || entry["outcome"] != "unverified" || entry["rebootRequired"] != false {
		t.Fatalf("entry %+v", entry)
	}
}

// The per-ref restore-point hook is the provider's BeforeInstall: a held skip
// (which never calls it) takes no checkpoint; an install calls it with the ref.
func TestExecutePatchInstallVerifiedHeldSkipTakesNoCheckpoint(t *testing.T) {
	for name, skip := range map[string]bool{"held skip": true, "install": false} {
		t.Run(name, func(t *testing.T) {
			p := newVerifiedMock(func(req patching.VerifiedInstallRequest) patching.VerifiedInstallResult {
				if skip {
					return patching.VerifiedInstallResult{InstallResult: patching.InstallResult{Skipped: true, SkipReason: patching.SkipReasonVersionHeld}, Outcome: patching.OutcomeUnverified}
				}
				return updatedResult(req)
			})
			h := &Heartbeat{patchMgr: patching.NewPatchManager(p), stopChan: make(chan struct{})}
			defer close(h.stopChan)
			var hooked []patchCommandRef
			h.executePatchInstall("cmd-1", zipPatchPayload(float64(1)), false, func(ref patchCommandRef, category string) {
				hooked = append(hooked, ref)
			})
			if skip && len(hooked) != 0 {
				t.Fatalf("checkpoint taken for a held skip: %+v", hooked)
			}
			if !skip && (len(hooked) != 1 || hooked[0].ID != "p-1") {
				t.Fatalf("hook calls %+v", hooked)
			}
		})
	}
}

func TestExecutePatchInstallRollbackNeverVerifies(t *testing.T) {
	p := newVerifiedMock(func(patching.VerifiedInstallRequest) patching.VerifiedInstallResult {
		t.Fatal("rollback took the verified path")
		return patching.VerifiedInstallResult{}
	})
	h := &Heartbeat{patchMgr: patching.NewPatchManager(p), stopChan: make(chan struct{})}
	defer close(h.stopChan)
	result := h.executePatchInstall("cmd-1", zipPatchPayload(float64(1)), true, nil)
	if result.Status != "completed" || len(p.uninstallIDs) != 1 {
		t.Fatalf("status %s uninstalls %q", result.Status, p.uninstallIDs)
	}
	if _, ok := patchSummary(t, result.Stdout)["outcomeVerification"]; ok {
		t.Fatal("rollback reported outcomeVerification")
	}
}

// Only winget refs take the verified path; another provider's ref in the same
// command keeps the legacy install.
func TestExecutePatchInstallVerifiedOnlyForWingetRefs(t *testing.T) {
	p := newVerifiedMock(updatedResult)
	apt := &heartbeatMockProvider{id: "apt"}
	h := &Heartbeat{patchMgr: patching.NewPatchManager(p, apt), stopChan: make(chan struct{})}
	defer close(h.stopChan)
	payload := zipPatchPayload(float64(1))
	payload["patches"] = append(payload["patches"].([]any), map[string]any{"id": "p-2", "source": "linux", "externalId": "apt:openssl"})
	result := h.executePatchInstall("cmd-1", payload, false, nil)
	if result.Status != "completed" || len(p.requests) != 1 || len(apt.installIDs) != 1 {
		t.Fatalf("status %s verified %d apt %q", result.Status, len(p.requests), apt.installIDs)
	}
	results := patchSummary(t, result.Stdout)["results"].([]any)
	if _, ok := results[1].(map[string]any)["outcome"]; ok {
		t.Fatalf("apt entry got outcome fields: %+v", results[1])
	}
}

// A winget provider that cannot verify keeps the legacy path even with the flag.
func TestExecutePatchInstallFlagWithoutVerifiedInstallerIsLegacy(t *testing.T) {
	p := &heartbeatMockProvider{id: "winget"}
	h := &Heartbeat{patchMgr: patching.NewPatchManager(p), stopChan: make(chan struct{})}
	defer close(h.stopChan)
	result := h.executePatchInstall("cmd-1", zipPatchPayload(float64(1)), false, nil)
	if len(p.installIDs) != 1 {
		t.Fatalf("legacy installs %q", p.installIDs)
	}
	if _, ok := onlyResult(t, patchSummary(t, result.Stdout))["outcome"]; ok {
		t.Fatal("outcome reported by the legacy path")
	}
}

func TestPatchInterruptedResultBodyFromSnapshots(t *testing.T) {
	store := newHeartbeatTestStore(t, t.TempDir(), testOutcomeKey)
	stubPatchOutcomeSnapshots(t, store)
	for _, pkg := range []string{"7zip.7zip", "Zoom.Zoom"} {
		if err := store.Save(patching.OutcomeSnapshot{
			CommandID: "cmd-1", Provider: "winget", PackageID: pkg,
			PatchRef:        map[string]string{"id": "p-" + pkg, "source": "third_party", "externalId": "winget:" + pkg, "title": pkg},
			Before:          patching.PackageRead{State: patching.PackagePresent, InstalledVersion: "1.0", AvailableVersion: "2.0"},
			ExpectedVersion: "2.0", ActedVersion: "2.0", Phase: patching.SnapshotPhaseInstalling,
		}); err != nil {
			t.Fatal(err)
		}
	}
	_ = store.Save(patching.OutcomeSnapshot{CommandID: "cmd-other", Provider: "winget", PackageID: "Git.Git", Phase: patching.SnapshotPhaseInstalling})

	body, ok := patchInterruptedResultBody("cmd-1")
	if !ok {
		t.Fatal("no body for a command with snapshots")
	}
	summary := patchSummary(t, body)
	if summary["outcomeVerification"] != float64(1) || summary["failedCount"] != float64(2) || summary["success"] != false {
		t.Fatalf("summary %+v", summary)
	}
	results := summary["results"].([]any)
	if len(results) != 2 {
		t.Fatalf("results %+v", results)
	}
	for _, r := range results {
		e := r.(map[string]any)
		if e["status"] != "failed" || e["outcome"] != "unverified" || e["interrupted"] != true || e["provider"] != "winget" ||
			e["fromVersion"] != "1.0" || e["actedVersion"] != "2.0" || e["expectedVersion"] != "2.0" ||
			e["externalId"] != "winget:"+e["packageId"].(string) || e["id"] != "p-"+e["packageId"].(string) {
			t.Fatalf("entry %+v", e)
		}
	}
	// It deletes nothing: verify_packages settles the snapshots later.
	if snaps, _ := store.ListByCommand("cmd-1"); len(snaps) != 2 {
		t.Fatalf("snapshots after body: %d", len(snaps))
	}
}

func TestPatchInterruptedResultBodyWithoutSnapshotsIsLegacy(t *testing.T) {
	store := newHeartbeatTestStore(t, t.TempDir(), testOutcomeKey)
	stubPatchOutcomeSnapshots(t, store)
	if body, ok := patchInterruptedResultBody("cmd-1"); ok || body != "" {
		t.Fatalf("got %q, %v", body, ok)
	}
	stubPatchOutcomeSnapshots(t, nil)
	if body, ok := patchInterruptedResultBody("cmd-1"); ok || body != "" {
		t.Fatalf("nil store: got %q, %v", body, ok)
	}
	if interruptedResultBodies["install_patches"] == nil {
		t.Fatal("install_patches has no interrupted body registered")
	}
}

func stubPatchOutcomeSnapshots(t *testing.T, store patching.SnapshotStore) {
	t.Helper()
	prev := patchOutcomeSnapshots
	patchOutcomeSnapshots = func() patching.SnapshotStore { return store }
	t.Cleanup(func() { patchOutcomeSnapshots = prev })
}

type snapshotSettable struct {
	heartbeatMockProvider
	got patching.SnapshotStore
}

func (p *snapshotSettable) SetSnapshotStore(s patching.SnapshotStore) { p.got = s }

func TestAttachPatchOutcomeSnapshotsSetsStoreAndPrunes(t *testing.T) {
	store := newHeartbeatTestStore(t, t.TempDir(), testOutcomeKey)
	stubPatchOutcomeSnapshots(t, store)
	_ = store.Save(patching.OutcomeSnapshot{CommandID: "old", Provider: "winget", PackageID: "7zip.7zip",
		Phase: patching.SnapshotPhaseInstalling, SavedAt: time.Now().Add(-31 * 24 * time.Hour)})
	_ = store.Save(patching.OutcomeSnapshot{CommandID: "new", Provider: "winget", PackageID: "7zip.7zip",
		Phase: patching.SnapshotPhaseInstalling})
	p := &snapshotSettable{heartbeatMockProvider: heartbeatMockProvider{id: "winget"}}
	h := &Heartbeat{patchMgr: patching.NewPatchManager(p)}
	h.attachPatchOutcomeSnapshots()
	if p.got != patching.SnapshotStore(store) {
		t.Fatal("store not attached")
	}
	if old, _ := store.ListByCommand("old"); len(old) != 0 {
		t.Fatal("old snapshot not pruned")
	}
	if kept, _ := store.ListByCommand("new"); len(kept) != 1 {
		t.Fatal("recent snapshot pruned")
	}
}

func TestPatchOutcomeSnapshotKeyIsDerivedFromTheAgentToken(t *testing.T) {
	a := patchOutcomeSnapshotKey(secmem.NewSecureString("token-a"))
	b := patchOutcomeSnapshotKey(secmem.NewSecureString("token-b"))
	if len(a) != 32 || len(b) != 32 || string(a) == string(b) {
		t.Fatalf("keys %x / %x", a, b)
	}
	if string(a) == "token-a" || strings.Contains(string(a), "token-a") {
		t.Fatal("the token itself is the key")
	}
	if string(patchOutcomeSnapshotKey(secmem.NewSecureString("token-a"))) != string(a) {
		t.Fatal("not deterministic")
	}
	if k := patchOutcomeSnapshotKey(nil); k != nil {
		t.Fatalf("nil token gave key %x", k)
	}
	if k := patchOutcomeSnapshotKey(secmem.NewSecureString("")); k != nil {
		t.Fatalf("empty token gave key %x", k)
	}
}
