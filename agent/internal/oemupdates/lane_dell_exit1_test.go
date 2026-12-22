package oemupdates

import (
	"strings"
	"testing"
)

// #14541 item 1. DCU 5.7.2 exits 1 both for "installed, a restart is needed"
// and for "1 of 1 update(s) failed to install." (lab 2026-12-19: a BIOS
// password was set and DCU skipped the BIOS package). The lane mapped every 1
// to success_reboot_required, so Breeze queued a restart for a run that
// installed nothing. The summary lines decide now.

func TestDellExit1AllFailedIsFailedWithNoRestart(t *testing.T) {
	r := applyCaptured(t, []string{CategoryBIOS},
		captureExec(captured(t, "scan-bios.txt"), 0, captured(t, "apply-bios-password-failed.txt"), 1))
	if r.Outcome != OutcomeFailed || r.RebootRequired || errCode(r) != "updates_failed" {
		t.Fatalf("result = %+v; a run where every update failed must fail and ask for no restart", r)
	}
	want := Item{Title: "Dell OptiPlex 7060 System BIOS", Category: CategoryBIOS, Version: "1.32.0", Result: ItemFailed}
	if len(r.Items) != 1 || r.Items[0] != want {
		t.Fatalf("items = %+v, want [%+v]", r.Items, want)
	}
	if r.RawExitCode == nil || *r.RawExitCode != 1 {
		t.Fatalf("rawExitCode = %v", r.RawExitCode)
	}
	if err := r.Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestDellExit1InstalledIsSuccessRebootRequired(t *testing.T) {
	r := applyCaptured(t, []string{CategoryBIOS},
		captureExec(captured(t, "scan-bios.txt"), 0, captured(t, "apply-bios-staged.txt"), 1))
	if r.Outcome != OutcomeSuccessRebootRequired || !r.RebootRequired || r.ErrorCode != nil {
		t.Fatalf("result = %+v", r)
	}
	want := Item{Title: "Dell OptiPlex 7060 System BIOS", Category: CategoryBIOS, Version: "1.32.0", Result: ItemInstalled}
	if len(r.Items) != 1 || r.Items[0] != want {
		t.Fatalf("items = %+v, want [%+v]", r.Items, want)
	}
}

// Partial output was not captured. These follow the captured line formats:
// the "<n> of <m> update(s) failed to install." line, then the failed updates
// listed as "[<n>] <ID>, <title>, <version>".
const dellTwoSelected = "2 updates were selected. Download Size: 40.0 MB\r\n" +
	"[1] MWYXY, Dell OptiPlex 7060 System BIOS, 1.32.0\r\n" +
	"[2] NP58K, Intel Management Engine Components Installer, 2423.6.40.0\r\n" +
	"Finished installing the updates.\r\n"

const dellTwoScan = "MWYXY: Dell OptiPlex 7060 System BIOS - BIOS -- Urgent -- BI\r\n" +
	"NP58K: Intel Management Engine Components Installer - Driver -- Recommended -- CS\r\n" +
	"The program exited with return code: 0\r\n"

func TestDellExit1SomeFailedIsPartial(t *testing.T) {
	for name, summary := range map[string]string{
		"both lines":  "1 of 2 update(s) successfully installed.\r\n1 of 2 update(s) failed to install.\r\n[1] NP58K, Intel Management Engine Components Installer, 2423.6.40.0\r\n",
		"failed only": "1 of 2 update(s) failed to install.\r\n[1] NP58K, Intel Management Engine Components Installer, 2423.6.40.0\r\n",
	} {
		out := dellTwoSelected + summary + "The program exited with return code: 1\r\n"
		r := applyCaptured(t, []string{CategoryBIOS, CategoryDriver}, captureExec([]byte(dellTwoScan), 0, []byte(out), 1))
		if r.Outcome != OutcomePartial || !r.RebootRequired || r.ErrorCode != nil {
			t.Fatalf("%s: result = %+v; one installed and one failed is partial, and the installed one keeps its restart", name, r)
		}
		if len(r.Items) != 2 || r.Items[0].Result != ItemInstalled || r.Items[0].Category != CategoryBIOS ||
			r.Items[1].Result != ItemFailed || r.Items[1].Category != CategoryDriver {
			t.Fatalf("%s: items = %+v", name, r.Items)
		}
	}
}

// Counts alone still decide the outcome when the failed list cannot be read;
// the items are then not claimed.
func TestDellExit1FailedCountWithoutListStillDecides(t *testing.T) {
	out := strings.Replace(string(captured(t, "apply-bios-password-failed.txt")),
		"[1] MWYXY, Dell OptiPlex 7060 System BIOS, 1.32.0\r\nExecution completed.", "Execution completed.", 1)
	r := applyCaptured(t, []string{CategoryBIOS}, captureExec(nil, 1000, []byte(out), 1))
	if r.Outcome != OutcomeFailed || r.RebootRequired {
		t.Fatalf("result = %+v", r)
	}
}

// Exit 1 whose summary cannot be read keeps the restart: DCU suspended
// BitLocker for a BIOS package, and only a restart resumes it.
func TestDellExit1UnreadableKeepsTheRestart(t *testing.T) {
	r := applyCaptured(t, []string{CategoryBIOS}, captureExec(nil, 0, []byte("Checking for updates...\r\n"), 1))
	if r.Outcome != OutcomeSuccessRebootRequired || !r.RebootRequired || errCode(r) != "report_unavailable" {
		t.Fatalf("result = %+v", r)
	}
}
