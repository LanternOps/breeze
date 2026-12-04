package helper

import (
	"fmt"
	"testing"
)

const noDesktopSessionLog = "breeze assist not started: no desktop session for the user"

// #13216: a Linux launch refused for want of a desktop session was logged at
// ERROR every heartbeat and reported nothing, so the device page showed
// Assist as "Not deployed". It is now reported as no_desktop_session, warned
// once per episode, and cleared once Assist runs.
func TestApplyReportsNoDesktopSessionUntilAssistRuns(t *testing.T) {
	buf := captureLogs(t)
	mgr, _ := newNotInstalledManager(t)
	t.Cleanup(mgr.Shutdown)
	alive := false
	_, spawns := crashingAssist(t, mgr, &alive, 0)
	mgr.spawnFunc = func(string, string, ...string) (int, error) {
		*spawns++
		return 0, fmt.Errorf("%w for uid 1001", errNoDesktopSession)
	}

	for i := 0; i < 3; i++ {
		mgr.Apply(&Settings{Enabled: true})
	}

	if issue := mgr.InstallIssue(); issue != InstallIssueNoDesktopSession {
		t.Fatalf("InstallIssue = %q, want %q", issue, InstallIssueNoDesktopSession)
	}
	if warns := linesContaining(buf, noDesktopSessionLog); len(warns) != 1 {
		t.Fatalf("want one warning across 3 heartbeats, got %v", warns)
	}
	if errs := linesContaining(buf, "failed to start breeze assist"); len(errs) != 0 {
		t.Fatalf("a refused launch must not also log the generic error, got %v", errs)
	}

	// The desktop session appears: Assist starts and the issue clears.
	mgr.mu.Lock()
	mgr.spawnFunc = func(string, string, ...string) (int, error) { alive = true; return 777, nil }
	mgr.mu.Unlock()
	mgr.Apply(&Settings{Enabled: true})
	if issue := mgr.InstallIssue(); issue != "" {
		t.Fatalf("InstallIssue after Assist started = %q, want none", issue)
	}
}
