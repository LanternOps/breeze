package heartbeat

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/patching"
	"github.com/breeze-rmm/agent/internal/remote/tools"
)

// fakeVerifier is a "winget" provider implementing patching.PackageVerifier.
type fakeVerifier struct {
	heartbeatMockProvider
	store     patching.SnapshotStore
	reads     map[string]patching.PackageRead
	settled   []patching.OutcomeSnapshot
	settleErr error
	repairs   [][3]any
	repair    patching.VerifiedInstallResult
	discarded []string
}

func (f *fakeVerifier) ReadPackage(id string) patching.PackageRead {
	if r, ok := f.reads[id]; ok {
		return r
	}
	return patching.PackageRead{State: patching.PackageUnknown}
}

func (f *fakeVerifier) SettleSnapshot(s patching.OutcomeSnapshot) patching.VerifiedInstallResult {
	f.settled = append(f.settled, s)
	if f.settleErr != nil {
		return patching.VerifiedInstallResult{Err: f.settleErr, Outcome: patching.OutcomeUnverified}
	}
	return patching.VerifiedInstallResult{
		Outcome: patching.OutcomeUpdated, FromVersion: s.Before.InstalledVersion, ExpectedVersion: s.ExpectedVersion,
		ActedVersion: s.ActedVersion, ToVersion: "26.06",
	}
}

func (f *fakeVerifier) RepairPackage(id, version string, held []string) patching.VerifiedInstallResult {
	f.repairs = append(f.repairs, [3]any{id, version, held})
	return f.repair
}

func (f *fakeVerifier) DiscardSnapshot(s patching.OutcomeSnapshot) error {
	f.discarded = append(f.discarded, s.CommandID)
	return f.store.Delete(s.CommandID, s.Provider, s.PackageID)
}

func (f *fakeVerifier) Snapshots() patching.SnapshotStore { return f.store }

func newFakeVerifier(t *testing.T) (*fakeVerifier, *Heartbeat) {
	t.Helper()
	f := &fakeVerifier{
		heartbeatMockProvider: heartbeatMockProvider{id: "winget"},
		store:                 patching.NewFileSnapshotStore(t.TempDir()),
		reads: map[string]patching.PackageRead{
			"7zip.7zip": {State: patching.PackagePresent, Name: "7-Zip 26.06 (x64)", InstalledVersion: "26.06", WingetCode: "0x00000000"},
			"Git.Git":   {State: patching.PackageAbsent, WingetCode: "0x8A150014"},
		},
	}
	return f, &Heartbeat{patchMgr: patching.NewPatchManager(f)}
}

func verifyPayload(ids ...string) map[string]any {
	pkgs := make([]any, 0, len(ids))
	for _, id := range ids {
		pkgs = append(pkgs, map[string]any{"provider": "winget", "packageId": id})
	}
	return map[string]any{"outcomeVerification": float64(1), "packages": pkgs}
}

func resultEntries(t *testing.T, stdout string) []map[string]any {
	t.Helper()
	var body struct {
		OutcomeVerification int              `json:"outcomeVerification"`
		Results             []map[string]any `json:"results"`
	}
	if err := json.Unmarshal([]byte(stdout), &body); err != nil {
		t.Fatalf("stdout %q: %v", stdout, err)
	}
	if body.OutcomeVerification != 1 {
		t.Fatalf("outcomeVerification %d", body.OutcomeVerification)
	}
	return body.Results
}

func TestVerifyPackagesPlainRead(t *testing.T) {
	_, h := newFakeVerifier(t)
	res := handleVerifyPackages(h, Command{ID: "v-1", Type: tools.CmdVerifyPackages, Payload: verifyPayload("7zip.7zip", "Git.Git", "Zoom.Zoom")})
	if res.Status != "completed" {
		t.Fatalf("status %s (%s)", res.Status, res.Error)
	}
	got := resultEntries(t, res.Stdout)
	if len(got) != 3 {
		t.Fatalf("results %+v", got)
	}
	want := []map[string]any{
		{"provider": "winget", "packageId": "7zip.7zip", "state": "present", "installedVersion": "26.06", "availableVersion": ""},
		{"provider": "winget", "packageId": "Git.Git", "state": "absent", "installedVersion": "", "availableVersion": ""},
		{"provider": "winget", "packageId": "Zoom.Zoom", "state": "unknown", "installedVersion": "", "availableVersion": ""},
	}
	for i := range want {
		for k, v := range want[i] {
			if got[i][k] != v {
				t.Errorf("result %d %s = %#v, want %#v", i, k, got[i][k], v)
			}
		}
		if _, ok := got[i]["settled"]; ok {
			t.Errorf("result %d settled without a snapshot", i)
		}
	}
}

func TestVerifyPackagesSettlesSnapshotAndDeletesIt(t *testing.T) {
	f, h := newFakeVerifier(t)
	base := time.Now().Add(-time.Hour)
	for i, cmd := range []string{"old-cmd", "new-cmd"} {
		if err := f.store.Save(patching.OutcomeSnapshot{
			CommandID: cmd, Provider: "winget", PackageID: "7zip.7zip",
			PatchRef:        map[string]string{"id": "p-1", "source": "third_party", "externalId": "winget:7zip.7zip", "title": "7-Zip"},
			Before:          patching.PackageRead{State: patching.PackagePresent, InstalledVersion: "24.09", AvailableVersion: "26.06"},
			ExpectedVersion: "26.06", ActedVersion: "26.06", Phase: patching.SnapshotPhaseInstalling,
			SavedAt: base.Add(time.Duration(i) * time.Minute),
		}); err != nil {
			t.Fatal(err)
		}
	}
	res := handleVerifyPackages(h, Command{ID: "v-1", Type: tools.CmdVerifyPackages, Payload: verifyPayload("7zip.7zip")})
	if res.Status != "completed" {
		t.Fatalf("status %s (%s)", res.Status, res.Error)
	}
	if len(f.settled) != 1 || f.settled[0].CommandID != "new-cmd" {
		t.Fatalf("settled %+v", f.settled)
	}
	if left, _ := f.store.ListByPackage("winget", "7zip.7zip"); len(left) != 0 {
		t.Fatalf("snapshots left: %+v", left)
	}
	entry := resultEntries(t, res.Stdout)[0]
	settled, _ := entry["settled"].(map[string]any)
	if d, _ := settled["discardedCommandIds"].([]any); len(d) != 1 || d[0] != "old-cmd" {
		t.Fatalf("discarded %+v", settled["discardedCommandIds"])
	}
	if settled["commandId"] != "new-cmd" || settled["outcome"] != "updated" || settled["fromVersion"] != "24.09" ||
		settled["toVersion"] != "26.06" || settled["actedVersion"] != "26.06" || settled["id"] != "p-1" || settled["externalId"] != "winget:7zip.7zip" {
		t.Fatalf("settled %+v", settled)
	}
	if entry["state"] != "present" || entry["installedVersion"] != "26.06" {
		t.Fatalf("current read %+v", entry)
	}
}

// A snapshot whose install is still running in this process is left alone and
// not reported as settled.
func TestVerifyPackagesLeavesInFlightSnapshot(t *testing.T) {
	for _, sentinel := range []error{patching.ErrSnapshotInFlight, patching.ErrSnapshotTooYoung} {
		t.Run(sentinel.Error(), func(t *testing.T) {
			f, h := newFakeVerifier(t)
			f.settleErr = fmt.Errorf("%w: 7zip.7zip", sentinel)
			_ = f.store.Save(patching.OutcomeSnapshot{CommandID: "running", Provider: "winget", PackageID: "7zip.7zip", Phase: patching.SnapshotPhaseInstalling})
			_ = f.store.Save(patching.OutcomeSnapshot{CommandID: "older", Provider: "winget", PackageID: "7zip.7zip", Phase: patching.SnapshotPhaseInstalling,
				SavedAt: time.Now().Add(-time.Hour)})
			res := handleVerifyPackages(h, Command{ID: "v-1", Type: tools.CmdVerifyPackages, Payload: verifyPayload("7zip.7zip")})
			entry := resultEntries(t, res.Stdout)[0]
			if _, ok := entry["settled"]; ok {
				t.Fatalf("snapshot reported settled: %+v", entry)
			}
			if left, _ := f.store.ListByPackage("winget", "7zip.7zip"); len(left) != 2 || len(f.discarded) != 0 {
				t.Fatalf("snapshots touched: %d left, discarded %v", len(left), f.discarded)
			}
		})
	}
}

func TestVerifyPackagesRejectsTooMany(t *testing.T) {
	f, h := newFakeVerifier(t)
	ids := make([]string, 51)
	for i := range ids {
		ids[i] = fmt.Sprintf("Vendor.App%d", i)
	}
	res := handleVerifyPackages(h, Command{ID: "v-1", Payload: verifyPayload(ids...)})
	if res.Status != "failed" || !strings.Contains(res.Error, "50") {
		t.Fatalf("status %s error %q", res.Status, res.Error)
	}
	if len(f.settled) != 0 {
		t.Fatal("ran anything")
	}
	if res := handleVerifyPackages(h, Command{ID: "v-1", Payload: verifyPayload(ids[:50]...)}); res.Status != "completed" {
		t.Fatalf("50 packages rejected: %s", res.Error)
	}
}

func TestVerifyPackagesRejectsBadInput(t *testing.T) {
	_, h := newFakeVerifier(t)
	cases := map[string]map[string]any{
		"no packages":    {"outcomeVerification": float64(1), "packages": []any{}},
		"bad id":         verifyPayload("7zip.7zip", "bad id; x"),
		"other provider": {"outcomeVerification": float64(1), "packages": []any{map[string]any{"provider": "chocolatey", "packageId": "git"}}},
		"not an object":  {"outcomeVerification": float64(1), "packages": []any{"7zip.7zip"}},
	}
	for name, payload := range cases {
		t.Run(name, func(t *testing.T) {
			if res := handleVerifyPackages(h, Command{ID: "v-1", Payload: payload}); res.Status != "failed" {
				t.Fatalf("status %s", res.Status)
			}
		})
	}
}

func TestVerifyPackagesWithoutVerifierFails(t *testing.T) {
	h := &Heartbeat{patchMgr: patching.NewPatchManager(&heartbeatMockProvider{id: "winget"})}
	if res := handleVerifyPackages(h, Command{ID: "v-1", Payload: verifyPayload("7zip.7zip")}); res.Status != "failed" {
		t.Fatalf("status %s", res.Status)
	}
	if res := handleVerifyPackages(&Heartbeat{}, Command{ID: "v-1", Payload: verifyPayload("7zip.7zip")}); res.Status != "failed" {
		t.Fatalf("no manager: status %s", res.Status)
	}
}

func TestRepairPackageHandlerReportsOutcome(t *testing.T) {
	f, h := newFakeVerifier(t)
	exit := 0
	f.repair = patching.VerifiedInstallResult{
		InstallResult: patching.InstallResult{PatchID: "7zip.7zip", Provider: "winget", Message: "ok"},
		Outcome:       patching.OutcomeUpdated, ActedVersion: "24.09", ToVersion: "24.09",
		WingetCode: "0x00000000", InstallerExitCode: &exit,
	}
	res := handleRepairPackage(h, Command{ID: "r-1", Payload: map[string]any{
		"outcomeVerification": float64(1), "provider": "winget", "packageId": "7zip.7zip", "version": "24.09",
		"heldVersions": []any{"26.06"},
	}})
	if res.Status != "completed" {
		t.Fatalf("status %s (%s)", res.Status, res.Error)
	}
	if len(f.repairs) != 1 || f.repairs[0][0] != "7zip.7zip" || f.repairs[0][1] != "24.09" {
		t.Fatalf("repairs %+v", f.repairs)
	}
	if held := f.repairs[0][2].([]string); len(held) != 1 || held[0] != "26.06" {
		t.Fatalf("held %+v", held)
	}
	entry := resultEntries(t, res.Stdout)[0]
	want := map[string]any{"provider": "winget", "packageId": "7zip.7zip", "status": "installed", "outcome": "updated",
		"actedVersion": "24.09", "toVersion": "24.09", "wingetCode": "0x00000000", "installerExitCode": float64(0), "timedOut": false}
	for k, v := range want {
		if entry[k] != v {
			t.Errorf("%s = %#v, want %#v", k, entry[k], v)
		}
	}
}

func TestRepairPackageHandlerFailureAndSkip(t *testing.T) {
	f, h := newFakeVerifier(t)
	f.repair = patching.VerifiedInstallResult{Err: errors.New("winget install failed (exit 1)"), Outcome: patching.OutcomeMissing}
	payload := map[string]any{"outcomeVerification": float64(1), "provider": "winget", "packageId": "7zip.7zip"}
	res := handleRepairPackage(h, Command{ID: "r-1", Payload: payload})
	if res.Status != "failed" || res.ExitCode != 1 {
		t.Fatalf("status %s", res.Status)
	}
	if entry := resultEntries(t, res.Stdout)[0]; entry["status"] != "failed" || entry["outcome"] != "missing" || entry["error"] == nil {
		t.Fatalf("entry %+v", entry)
	}
	f.repair = patching.VerifiedInstallResult{InstallResult: patching.InstallResult{Skipped: true, SkipReason: patching.SkipReasonVersionHeld}, Outcome: patching.OutcomeUnverified}
	res = handleRepairPackage(h, Command{ID: "r-2", Payload: payload})
	if entry := resultEntries(t, res.Stdout)[0]; res.Status != "completed" || entry["status"] != "skipped" || entry["skipReason"] != "version_held" {
		t.Fatalf("status %s entry %+v", res.Status, entry)
	}
}

func TestRepairPackageHandlerRejectsBadInput(t *testing.T) {
	f, h := newFakeVerifier(t)
	for name, payload := range map[string]map[string]any{
		"bad id":         {"provider": "winget", "packageId": "bad id"},
		"other provider": {"provider": "chocolatey", "packageId": "git"},
		"missing id":     {"provider": "winget"},
	} {
		if res := handleRepairPackage(h, Command{ID: "r-1", Payload: payload}); res.Status != "failed" {
			t.Errorf("%s: status %s", name, res.Status)
		}
	}
	if len(f.repairs) != 0 {
		t.Fatalf("repaired on bad input: %+v", f.repairs)
	}
}
