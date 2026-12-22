package oemupdates

import "testing"

// #14541 follow-up 2: a run where something failed never reads as success.

const followupSelected1 = "1 updates were selected. Download Size: 26.9 MB\r\n" +
	"[1] MWYXY, Dell OptiPlex 7060 System BIOS, 1.32.0\r\n" +
	"Finished installing the updates.\r\n"

func TestDellSuccessLineAloneStillCountsTheFailures(t *testing.T) {
	// "0 of 1 successfully installed" with no failure line: everything failed.
	r := applyCaptured(t, []string{CategoryBIOS}, captureExec(captured(t, "scan-bios.txt"), 0,
		[]byte(followupSelected1+"0 of 1 update(s) successfully installed.\r\nThe program exited with return code: 1\r\n"), 1))
	if r.Outcome != OutcomeFailed || r.RebootRequired || errCode(r) != "updates_failed" {
		t.Fatalf("0 of 1 installed = %+v; want failed with no restart", r)
	}
	// "1 of 2 successfully installed" with no failure line: partial.
	out := dellTwoSelected + "1 of 2 update(s) successfully installed.\r\nThe program exited with return code: 1\r\n"
	r = applyCaptured(t, []string{CategoryBIOS, CategoryDriver}, captureExec([]byte(dellTwoScan), 0, []byte(out), 1))
	if r.Outcome != OutcomePartial || !r.RebootRequired {
		t.Fatalf("1 of 2 installed = %+v; want partial keeping the restart", r)
	}
}

func TestDellContradictoryLinesAreNeverSuccess(t *testing.T) {
	out := dellTwoSelected + "2 of 2 update(s) successfully installed.\r\n1 of 2 update(s) failed to install.\r\n" +
		"[1] NP58K, Intel Management Engine Components Installer, 2423.6.40.0\r\nThe program exited with return code: 1\r\n"
	r := applyCaptured(t, []string{CategoryBIOS, CategoryDriver}, captureExec([]byte(dellTwoScan), 0, []byte(out), 1))
	if r.Outcome != OutcomePartial || !r.RebootRequired {
		t.Fatalf("contradictory summary = %+v; want partial keeping the restart", r)
	}
}

func TestDellExit0WithFailuresIsNotSuccess(t *testing.T) {
	r := applyCaptured(t, []string{CategoryBIOS}, captureExec(captured(t, "scan-bios.txt"), 0,
		[]byte(followupSelected1+"1 of 1 update(s) failed to install.\r\n[1] MWYXY, Dell OptiPlex 7060 System BIOS, 1.32.0\r\nThe program exited with return code: 0\r\n"), 0))
	if r.Outcome != OutcomeFailed || r.RebootRequired || len(r.Items) != 1 || r.Items[0].Result != ItemFailed {
		t.Fatalf("exit 0, all failed = %+v; want failed", r)
	}
	out := dellTwoSelected + "1 of 2 update(s) successfully installed.\r\n1 of 2 update(s) failed to install.\r\n" +
		"[1] NP58K, Intel Management Engine Components Installer, 2423.6.40.0\r\nThe program exited with return code: 0\r\n"
	r = applyCaptured(t, []string{CategoryBIOS, CategoryDriver}, captureExec([]byte(dellTwoScan), 0, []byte(out), 0))
	if r.Outcome != OutcomePartial {
		t.Fatalf("exit 0, one failed = %+v; want partial", r)
	}
}
