package helper

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
)

func wantLogged(t *testing.T, got, text string, times int) {
	t.Helper()
	if n := strings.Count(got, text); n != times {
		t.Fatalf("%q logged %d times, want %d:\n%s", text, n, times, got)
	}
}

// The session's user can keep the files in their folder open for as long as
// they like, so a hold is one line when it starts and one when it ends.
func TestApplyLogsAHeldFolderOncePerHold(t *testing.T) {
	acl := &fakeSessionACL{sid: testUserSID}
	mgr, _ := aclHarness(t, acl)
	apply(mgr, setDecision("s1", "one"))
	dir := filepath.Dir(mgr.sessions["1"].configPath)
	buf := captureLogs(t)

	for _, name := range []string{"two", "three"} {
		buf.Reset()
		held := make(chan struct{})
		holdFolder(t, dir, held)
		for range 3 {
			apply(mgr, setDecision("s1", name))
		}
		wantLogged(t, buf.String(), "level=ERROR", 0)
		wantLogged(t, buf.String(), "settings not updated", 1)
		wantLogged(t, buf.String(), "settings written after earlier failures", 0)

		close(held)
		waitFolderFree(t, dir)
		for range 2 {
			apply(mgr, setDecision("s1", name))
		}
		wantLogged(t, buf.String(), "settings written after earlier failures", 1)
		wantBranding(t, mgr.sessions["1"].configPath, "s1", name)
	}
}

// A write that fails for any other reason is still an error, once for as long
// as the reason is the same.
func TestApplyLogsOtherWriteFailuresAsErrors(t *testing.T) {
	mgr, _ := aclHarness(t, &fakeSessionACL{sid: testUserSID})
	apply(mgr, nil)
	state := mgr.sessions["1"]
	buf := captureLogs(t)
	state.noteWriteFailure(errors.New("disk full"))
	state.noteWriteFailure(errors.New("disk full"))
	wantLogged(t, buf.String(), "level=ERROR", 1)
	state.noteWriteFailure(errors.New("denied"))
	wantLogged(t, buf.String(), "level=ERROR", 2)
	state.noteWriteFailure(errFolderBusy)
	wantLogged(t, buf.String(), "level=ERROR", 2)
	wantLogged(t, buf.String(), "level=WARN", 1)
}

// A busy folder that is already open to its user takes nothing away from
// Assist, so the log must not say it falls back to defaults.
func TestApplyBusyFolderKeepsPreviousSettings(t *testing.T) {
	const defaults, keeps = "will use defaults", "the previous settings stay in use"
	acl := &fakeSessionACL{sid: testUserSID}
	mgr, _ := aclHarness(t, acl)
	apply(mgr, setDecision("s1", "one"))
	dir := filepath.Dir(mgr.sessions["1"].configPath)
	buf := captureLogs(t)

	held := make(chan struct{})
	holdFolder(t, dir, held)
	for range 3 {
		apply(mgr, setDecision("s1", "two"))
	}
	wantLogged(t, buf.String(), defaults, 0)
	wantLogged(t, buf.String(), "session folder is busy; "+keeps, 1)

	// The next user of the key has no previous settings here.
	acl.sid = testOtherUserSID
	apply(mgr, setDecision("s1", "two"))
	wantLogged(t, buf.String(), defaults, 1)

	// Nor does the first one any more, once the folder may have been taken over.
	mgr.sessions["1"].logged = nil
	buf.Reset()
	acl.sid = testUserSID
	apply(mgr, setDecision("s1", "two"))
	wantLogged(t, buf.String(), keeps, 0)
	wantLogged(t, buf.String(), defaults, 1)
	close(held)
	waitFolderFree(t, dir)
}
