package oemupdates

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/procident"
)

// #14541 item 2. The lab stopped the agent during a Dell driver run; dcu-cli
// ran on, finished the installs, and no result reached Breeze. The installs
// run under Dell's own service, not under dcu-cli (process tree, 2026-12-19),
// so ending dcu-cli's tree would not stop them, and a BIOS or firmware package
// must never be cut. The tool is left to finish; its stdout goes to a file, and
// the next agent start reads the finished run from it.

// orphanFixture is a marker for a Dell run whose tool outlived the agent, with
// the tool's output files in the store's work directory.
func orphanFixture(t *testing.T, scan, apply []byte, alive bool) (*memStore, Marker, Deps) {
	t.Helper()
	store := newMemStore()
	dir, err := store.Dir(workDir)
	if err != nil {
		t.Fatal(err)
	}
	if scan != nil {
		if err := os.WriteFile(filepath.Join(dir, dellScanOut), scan, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if apply != nil {
		if err := os.WriteFile(filepath.Join(dir, dellApplyOut), apply, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	tool := procident.Ref{PID: 4242, CreatedMs: 9}
	m := Marker{CommandID: testCommandID, Lane: LaneDell, Trigger: TriggerOnDemand, StartedAt: time.Now().Add(-20 * time.Minute),
		Stage: StageInstalling, ToolVersion: "5.7.2", ToolProcess: &tool, ToolOutput: filepath.Join(dir, dellApplyOut)}
	if err := WriteMarker(store, m); err != nil {
		t.Fatal(err)
	}
	deps := Deps{Store: store, ProcessAlive: func(procident.Ref) (bool, error) { return alive, nil }}
	return store, m, deps
}

func TestAFinishedOrphanRunIsReadFromItsOutput(t *testing.T) {
	store, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), captured(t, "apply-bios-password-failed.txt"), false)
	res, ok := FinishedRun(deps, m)
	if !ok {
		t.Fatal("the finished run was not read")
	}
	if res.Outcome != OutcomeFailed || res.RebootRequired || res.RawExitCode == nil || *res.RawExitCode != 1 ||
		len(res.Items) != 1 || res.Items[0].Result != ItemFailed || res.ToolVersion == nil || *res.ToolVersion != "5.7.2" {
		t.Fatalf("result = %+v", res)
	}
	if err := res.Validate(); err != nil {
		t.Fatal(err)
	}
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	ended, err := ReadMarker(store)
	if err != nil || ended.EndedAt == nil || ended.Outcome != OutcomeFailed || ended.RebootRequired {
		t.Fatalf("marker = %+v, %v; closed with the tool's own outcome", ended, err)
	}
}

func TestAStillRunningOrphanKeepsItsMarkerOpen(t *testing.T) {
	store, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), nil, true)
	if !OrphanStillRunning(deps, m) {
		t.Fatal("a live tool must read as still running")
	}
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	open, err := ReadMarker(store)
	if err != nil || open.EndedAt != nil {
		t.Fatalf("marker = %+v, %v; must stay open until the tool exits", open, err)
	}
}

// Output that never reached the tool's own last line was cut short: the run is
// interrupted, not guessed.
func TestAnOrphanWithoutItsReturnCodeIsInterrupted(t *testing.T) {
	cut := []byte("Checking for updates...\r\n1 updates were selected. Download Size: 26.9 MB\r\n[1] MWYXY, Dell OptiPlex 7060 System BIOS, 1.32.0\r\n")
	store, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), cut, false)
	if _, ok := FinishedRun(deps, m); ok {
		t.Fatal("a cut report was read as a finished run")
	}
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	if ended, _ := ReadMarker(store); ended.Outcome != OutcomeInterrupted {
		t.Fatalf("marker = %+v", ended)
	}
}

// The agent died during the scan: the apply never ran.
func TestAnOrphanScanIsNotAFinishedRun(t *testing.T) {
	_, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), captured(t, "apply-bios-staged.txt"), false)
	m.ToolOutput = filepath.Join(filepath.Dir(m.ToolOutput), dellScanOut)
	if _, ok := FinishedRun(deps, m); ok {
		t.Fatal("a scan was read as the apply")
	}
}

// A recovered BIOS stage keeps its post-restart verification, measured from
// when the tool was found finished.
func TestARecoveredStageKeepsItsVerification(t *testing.T) {
	store, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), captured(t, "apply-bios-staged.txt"), false)
	m.FlashStarted = true
	if err := WriteMarker(store, m); err != nil {
		t.Fatal(err)
	}
	if err := addPendingVerification(store, PendingVerification{CommandID: testCommandID, VerifyAfter: m.StartedAt, CreatedAt: m.StartedAt, BiosVersionBefore: "1.17.0"}); err != nil {
		t.Fatal(err)
	}
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	ended, _ := ReadMarker(store)
	if ended.Outcome != OutcomeSuccessRebootRequired || !ended.RebootRequired {
		t.Fatalf("marker = %+v", ended)
	}
	list, _ := readPendingVerifications(store)
	if len(list) != 1 || !list[0].VerifyAfter.After(m.StartedAt) || list[0].BiosVersionBefore != "1.17.0" {
		t.Fatalf("pending = %+v", list)
	}
}

// A recovered run that installed nothing owes no verification.
func TestARecoveredFailureDropsItsVerification(t *testing.T) {
	store, m, deps := orphanFixture(t, captured(t, "scan-bios.txt"), captured(t, "apply-bios-password-failed.txt"), false)
	m.FlashStarted = true
	if err := WriteMarker(store, m); err != nil {
		t.Fatal(err)
	}
	if err := addPendingVerification(store, PendingVerification{CommandID: testCommandID, VerifyAfter: m.StartedAt, CreatedAt: m.StartedAt}); err != nil {
		t.Fatal(err)
	}
	if err := RecoverInterrupted(deps); err != nil {
		t.Fatal(err)
	}
	// A failed run may still have written firmware for all Breeze can tell, so
	// failed keeps the check; only outcomes where nothing ran drop it.
	if list, _ := readPendingVerifications(store); len(list) != 1 {
		t.Fatalf("pending = %+v", list)
	}
}

// Between the tool exiting and the watcher reporting it, a new run waits
// rather than overwrite the marker the report is read from.
func TestRunWaitsForAnUnreportedOrphan(t *testing.T) {
	f := newRunFixture(t)
	dead := procident.Ref{PID: 4242, CreatedMs: 9}
	f.deps.ProcessAlive = func(procident.Ref) (bool, error) { return false, nil }
	earlier := Marker{CommandID: "11111111-2222-4333-8444-555555555555", Lane: LaneDell, Trigger: TriggerOnDemand,
		StartedAt: f.clock.Now(), Stage: StageInstalling, ToolProcess: &dead}
	if err := WriteMarker(f.store, earlier); err != nil {
		t.Fatal(err)
	}
	r := f.run()
	if r.Outcome != OutcomeRetryLater || errCode(r) != "previous_run_unreported" || len(f.lane.Applied()) != 0 {
		t.Fatalf("result = %+v", r)
	}
	if m, _ := ReadMarker(f.store); m.CommandID != earlier.CommandID {
		t.Fatalf("marker = %+v", m)
	}
}
