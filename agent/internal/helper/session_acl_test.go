package helper

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

const (
	testUserSID      = "S-1-5-21-1000000001-1000000002-1000000003-1001"
	testOtherUserSID = "S-1-5-21-1000000001-1000000002-1000000003-1002"
)

// fakeSessionACL records what writeSessionConfig asks of the platform and in
// which order, including whether the config was already in place.
type fakeSessionACL struct {
	sid        string
	sidErr     error
	prepareErr error
	grantErr   error
	calls      []string
}

func (f *fakeSessionACL) userSID(string) (string, error) { return f.sid, f.sidErr }

func (f *fakeSessionACL) prepare(dir, sid string) error {
	f.calls = append(f.calls, "prepare:"+sid)
	return f.prepareErr
}

func (f *fakeSessionACL) grant(dir, sid string) error {
	call := "grant:" + sid
	if _, err := os.Stat(filepath.Join(dir, "helper_config.yaml")); err != nil {
		call += ":before-config"
	}
	f.calls = append(f.calls, call)
	return f.grantErr
}

func (f *fakeSessionACL) take() []string {
	calls := f.calls
	f.calls = nil
	return calls
}

func aclHarness(t *testing.T, acl *fakeSessionACL) (*Manager, *int) {
	t.Helper()
	mgr, _ := brandingHarness(t, "1")
	mgr.sessionACL = acl
	spawns := 0
	mgr.spawnFunc = func(string, string, ...string) (int, error) { spawns++; return 9001, nil }
	return mgr, &spawns
}

func wantCalls(t *testing.T, acl *fakeSessionACL, want ...string) {
	t.Helper()
	if got := acl.take(); !slices.Equal(got, want) {
		t.Fatalf("ACL calls = %q, want %q", got, want)
	}
}

// #14048: the session's user gets access once the config is in place, and a
// heartbeat that writes nothing changes nothing.
func TestApplyGrantsSessionUserOnWrite(t *testing.T) {
	acl := &fakeSessionACL{sid: testUserSID}
	mgr, _ := aclHarness(t, acl)

	apply(mgr, nil)
	wantCalls(t, acl, "prepare:"+testUserSID, "grant:"+testUserSID)

	apply(mgr, nil)
	wantCalls(t, acl)

	apply(mgr, setDecision("s1", "Acme IT"))
	wantCalls(t, acl, "prepare:"+testUserSID, "grant:"+testUserSID)
}

// The existing folders of an upgraded install are repaired by the first
// heartbeat: a new Manager has no record of a grant, so it writes.
func TestApplyGrantsOnFirstHeartbeatAfterRestart(t *testing.T) {
	first := &fakeSessionACL{sid: testUserSID}
	mgr, _ := aclHarness(t, first)
	apply(mgr, nil)

	second := &fakeSessionACL{sid: testUserSID}
	restarted, _ := aclHarness(t, second)
	restarted.baseDir = mgr.baseDir
	apply(restarted, nil)
	wantCalls(t, second, "prepare:"+testUserSID, "grant:"+testUserSID)
}

// The config of the next user of a session key can be the same as the last
// one's, so the user alone must cause a write.
func TestApplyRegrantsWhenSessionUserChanges(t *testing.T) {
	acl := &fakeSessionACL{sid: testUserSID}
	mgr, _ := aclHarness(t, acl)
	apply(mgr, nil)
	acl.take()

	acl.sid = testOtherUserSID
	apply(mgr, nil)
	wantCalls(t, acl, "prepare:"+testOtherUserSID, "grant:"+testOtherUserSID)
}

// An unresolved user is granted nothing, Assist still starts, and the grant
// follows as soon as the user can be identified.
func TestApplyGrantsNothingForUnresolvedUserThenRecovers(t *testing.T) {
	acl := &fakeSessionACL{sidErr: errors.New("no token")}
	mgr, spawns := aclHarness(t, acl)

	apply(mgr, nil)
	wantCalls(t, acl, "prepare:")
	if *spawns != 1 {
		t.Fatalf("spawns = %d, want Assist started with its defaults", *spawns)
	}
	if len(mgr.sessions["1"].aclWarned) != 1 {
		t.Fatal("the missing grant was not logged")
	}
	apply(mgr, nil)
	wantCalls(t, acl)

	acl.sid, acl.sidErr = testUserSID, nil
	apply(mgr, nil)
	wantCalls(t, acl, "prepare:"+testUserSID, "grant:"+testUserSID)
	if len(mgr.sessions["1"].aclWarned) != 0 {
		t.Fatal("the warning must be armed again after a grant")
	}
}

// An Assist that started on its defaults is restarted once its user can read
// the config.
func TestApplyRestartsAssistAfterALateGrant(t *testing.T) {
	acl := &fakeSessionACL{sidErr: errors.New("no token")}
	mgr, _ := aclHarness(t, acl)
	apply(mgr, nil)

	stops := 0
	mgr.stopIfOursFunc = func(int, string) (bool, error) { stops++; return true, nil }
	mgr.isOurProcessFunc = func(int, string) bool { return true }
	apply(mgr, nil)
	if stops != 0 {
		t.Fatalf("Assist stopped %d times while nothing changed", stops)
	}
	acl.sid, acl.sidErr = testUserSID, nil
	apply(mgr, nil)
	if stops == 0 {
		t.Fatal("Assist kept running on its defaults after the grant")
	}
	stops = 0
	apply(mgr, nil)
	if stops != 0 {
		t.Fatalf("Assist stopped %d times after the grant settled", stops)
	}
}

// A folder that could not be secured is reported even when the user could not
// be identified either, and each reason is logged once.
func TestNoGrantWarnsOncePerReason(t *testing.T) {
	acl := &fakeSessionACL{sidErr: errors.New("no token"), prepareErr: errors.New("denied")}
	mgr, _ := aclHarness(t, acl)
	apply(mgr, nil)
	if got := len(mgr.sessions["1"].aclWarned); got != 2 {
		t.Fatalf("%d reasons logged, want both", got)
	}
	apply(mgr, setDecision("s1", "Acme IT"))
	if got := len(mgr.sessions["1"].aclWarned); got != 2 {
		t.Fatalf("%d reasons logged after a second write, want the same two", got)
	}
}

// Only an account is ever granted, whatever the platform reports.
func TestApplyNeverGrantsAGroupOrServiceSID(t *testing.T) {
	for _, sid := range []string{"S-1-1-0", "S-1-5-4", "S-1-5-11", "S-1-5-18", "S-1-5-32-545", "BU", ""} {
		acl := &fakeSessionACL{sid: sid}
		mgr, _ := aclHarness(t, acl)
		apply(mgr, nil)
		wantCalls(t, acl, "prepare:")
	}
}

// A user who cannot be identified for one heartbeat keeps the access already
// granted as long as nothing is written.
func TestApplyKeepsGrantWhenUserBrieflyUnresolved(t *testing.T) {
	acl := &fakeSessionACL{sid: testUserSID}
	mgr, _ := aclHarness(t, acl)
	apply(mgr, nil)
	acl.take()

	acl.sid, acl.sidErr = "", errors.New("no token")
	apply(mgr, nil)
	wantCalls(t, acl)
	acl.sid, acl.sidErr = testUserSID, nil
	apply(mgr, nil)
	wantCalls(t, acl)
}

// A folder that cannot be prepared is not opened to anyone, the failure does
// not stop Assist, and retrying it must not restart Assist every heartbeat.
func TestApplyACLFailuresRetryWithoutRestartingAssist(t *testing.T) {
	for name, tc := range map[string]struct {
		acl   *fakeSessionACL
		calls []string
	}{
		"prepare": {&fakeSessionACL{sid: testUserSID, prepareErr: errors.New("denied")}, []string{"prepare:" + testUserSID}},
		"grant":   {&fakeSessionACL{sid: testUserSID, grantErr: errors.New("denied")}, []string{"prepare:" + testUserSID, "grant:" + testUserSID}},
	} {
		t.Run(name, func(t *testing.T) {
			mgr, spawns := aclHarness(t, tc.acl)
			apply(mgr, nil)
			wantCalls(t, tc.acl, tc.calls...)
			if *spawns != 1 {
				t.Fatalf("spawns = %d, want 1", *spawns)
			}
			apply(mgr, nil)
			wantCalls(t, tc.acl, tc.calls...)
			if mgr.sessions["1"].pendingConfigRestart {
				t.Fatal("a failed grant retry flagged Assist for a restart")
			}

			stops := 0
			mgr.stopIfOursFunc = func(int, string) (bool, error) { stops++; return true, nil }
			mgr.isOurProcessFunc = func(int, string) bool { return true }
			apply(mgr, nil)
			if stops != 0 {
				t.Fatalf("Assist stopped %d times by a failed grant retry", stops)
			}
		})
	}
}

func TestIsUserAccountSID(t *testing.T) {
	for sid, want := range map[string]bool{
		testUserSID:                         true,
		"S-1-12-1-111-222-333-444":          true, // Entra ID account
		"S-1-5-32-545":                      false,
		"S-1-5-32-544":                      false,
		"S-1-5-18":                          false,
		"S-1-5-11":                          false,
		"S-1-5-4":                           false,
		"S-1-1-0":                           false,
		"S-1-5-21-1-2-3":                    false,
		"":                                  false,
		testUserSID + ")(A;;FA;;;WD":        false,
		testUserSID + "\n":                  false,
		"S-1-5-80-956008885-3418522649-1-2": false,
	} {
		if got := isUserAccountSID(sid); got != want {
			t.Errorf("isUserAccountSID(%q) = %v, want %v", sid, got, want)
		}
	}
}

// A write that ran out of time can still land later. The agent must not take
// the last config it saw written for the one on disk.
func TestApplyWritesAgainAfterAFailedWrite(t *testing.T) {
	acl := &fakeSessionACL{sidErr: errors.New("no token")} // no grant is due, so only the config can cause a write
	mgr, _ := aclHarness(t, acl)
	apply(mgr, setDecision("s1", "Acme IT"))
	dir := filepath.Dir(mgr.sessions["1"].configPath)
	acl.take()

	held := make(chan struct{})
	holdFolder(t, dir, held)
	apply(mgr, setDecision("s1", "Other Name")) // fails: the folder is busy
	wantCalls(t, acl)
	close(held)
	waitFolderFree(t, dir)

	apply(mgr, setDecision("s1", "Acme IT"))
	wantCalls(t, acl, "prepare:")
}

// Turning Assist off removes the session folders, so turning it on again must
// write and grant from scratch, with the same settings too.
func TestApplyGrantsAgainAfterAssistWasTurnedOff(t *testing.T) {
	acl := &fakeSessionACL{sid: testUserSID}
	mgr, _ := aclHarness(t, acl)
	origUninstall := uninstallPackageFunc
	uninstallPackageFunc = func() error { return nil }
	t.Cleanup(func() { uninstallPackageFunc = origUninstall })
	apply(mgr, nil)
	config := mgr.sessions["1"].configPath
	acl.take()

	mgr.Apply(&Settings{Enabled: false})
	if _, err := os.Stat(config); !os.IsNotExist(err) {
		t.Fatalf("setup: the config is still there: %v", err)
	}
	apply(mgr, nil)
	wantCalls(t, acl, "prepare:"+testUserSID, "grant:"+testUserSID)
	if _, err := os.Stat(config); err != nil {
		t.Fatalf("no config after turning Assist on again: %v", err)
	}
}
