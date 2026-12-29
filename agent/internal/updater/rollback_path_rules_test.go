package updater

import "testing"

// TestRollbackPathComparisonOnWindows: on Windows a journal path matches the
// derived path only when it is the same string apart from letter case. A
// short (8.3) name, a trailing dot or space, or other separators name the
// same file to Windows but are refused here, because the journal must carry
// exactly the path the agent derives.
func TestRollbackPathComparisonOnWindows(t *testing.T) {
	derived := `C:\Program Files\Breeze\breeze-agent.exe`
	cases := []struct {
		name, journal string
		same          bool
	}{
		{"same path", derived, true},
		{"letter case only", `c:\PROGRAM FILES\breeze\BREEZE-AGENT.EXE`, true},
		{"short name for the folder", `C:\PROGRA~1\Breeze\breeze-agent.exe`, false},
		{"short name for the file", `C:\Program Files\Breeze\BREEZE~1.EXE`, false},
		{"trailing dot", derived + `.`, false},
		{"trailing space", derived + ` `, false},
		{"trailing dot on the folder", `C:\Program Files\Breeze.\breeze-agent.exe`, false},
		{"trailing space on the folder", `C:\Program Files\Breeze \breeze-agent.exe`, false},
		{"forward slashes", `C:/Program Files/Breeze/breeze-agent.exe`, false},
		{"device path prefix", `\\?\C:\Program Files\Breeze\breeze-agent.exe`, false},
		{"alternate data stream", derived + `::$DATA`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := sameRollbackPathFor("windows", tc.journal, derived); got != tc.same {
				t.Fatalf("sameRollbackPathFor(windows, %q) = %v, want %v", tc.journal, got, tc.same)
			}
		})
	}
	if sameRollbackPathFor("linux", "/usr/local/bin/Breeze-Agent", "/usr/local/bin/breeze-agent") {
		t.Fatal("letter case must matter outside Windows")
	}
}

// TestRollbackRecoveryCopiesBackups: which journal states copy a backup over
// a live file, and so need every backup checked first. A Windows prepared
// journal copies nothing (the helper has not run), so its clean-up does not
// depend on the backups; on Unix a prepared journal is restored in process.
func TestRollbackRecoveryCopiesBackups(t *testing.T) {
	cases := []struct {
		goos, state string
		copies      bool
	}{
		{"windows", "prepared", false},
		{"windows", "swapping", true},
		{"windows", "swapped", true},
		{"windows", "committed", false},
		{"linux", "prepared", true},
		{"linux", "swapping", true},
		{"linux", "swapped", true},
		{"linux", "committed", false},
		{"darwin", "prepared", true},
	}
	for _, tc := range cases {
		if got := rollbackRecoveryCopiesBackups(tc.goos, tc.state); got != tc.copies {
			t.Errorf("rollbackRecoveryCopiesBackups(%s, %s) = %v, want %v", tc.goos, tc.state, got, tc.copies)
		}
	}
}
