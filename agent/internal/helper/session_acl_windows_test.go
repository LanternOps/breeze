//go:build windows

package helper

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/breeze-rmm/agent/internal/atomicrename"
)

// These tests read real access lists back. The code under test makes
// Administrators the folder owner, which takes an elevated runner; without one
// they fail, they do not skip.

const (
	// hardenedRootSDDL is the shape of the agent's config folder: protected,
	// with a Users entry that is not inherited (config/permissions_windows.go).
	hardenedRootSDDL = `O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;FRFX;;;BU)`

	systemSIDString = "S-1-5-18"
	adminsSIDString = "S-1-5-32-544"

	inheritToAll   = uint8(windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE)
	inheritToFiles = uint8(windows.OBJECT_INHERIT_ACE | windows.INHERIT_ONLY_ACE)
)

func allow(sid string, flags uint8, mask uint32) aclEntry {
	return aclEntry{kind: windows.ACCESS_ALLOWED_ACE_TYPE, flags: flags, mask: mask, sid: sid}
}

func closedFolderEntries() []aclEntry {
	return []aclEntry{allow(systemSIDString, inheritToAll, 0x1f01ff), allow(adminsSIDString, inheritToAll, 0x1f01ff)}
}

func openFolderEntries(sid string) []aclEntry {
	return append(closedFolderEntries(), allow(sid, 0, 0x1200ab), allow(sid, inheritToFiles, 0x13019f))
}

func configEntries(reader string) []aclEntry {
	entries := []aclEntry{allow(systemSIDString, 0, 0x1f01ff), allow(adminsSIDString, 0, 0x1f01ff)}
	if reader != "" {
		entries = append(entries, allow(reader, 0, 0x120089))
	}
	return entries
}

func readSecurity(t *testing.T, path string) objectSecurity {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatalf("read security of %s: %v", path, err)
	}
	sec, err := describeSecurity(sd)
	if err != nil {
		t.Fatalf("describe security of %s: %v", path, err)
	}
	return sec
}

func assertSecurity(t *testing.T, path string, want []aclEntry) {
	t.Helper()
	sec := readSecurity(t, path)
	if !sec.protected {
		t.Errorf("%s still inherits from its parent", path)
	}
	if !slices.Equal(sec.entries, want) {
		t.Errorf("%s access list = %+v, want %+v", path, sec.entries, want)
	}
}

// assertFolder also checks the owner, who could otherwise change the list.
func assertFolder(t *testing.T, path string, want []aclEntry) {
	t.Helper()
	assertSecurity(t, path, want)
	if owner := readSecurity(t, path).owner; owner != adminsSIDString {
		t.Errorf("%s owner = %s, want Administrators", path, owner)
	}
}

func applySecurity(t *testing.T, path, sddl string) {
	t.Helper()
	h, err := openSessionFolder(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = windows.CloseHandle(h) }()
	if err := setSecurity(h, sddl); err != nil {
		t.Fatalf("set security of %s: %v", path, err)
	}
}

// windowsSession is a hardened base folder with a Manager and one session.
func windowsSession(t *testing.T) (*Manager, *sessionState, string) {
	t.Helper()
	mgr, base := brandingHarness(t, "7")
	applySecurity(t, base, hardenedRootSDDL)
	state := newSessionState("7", base)
	return mgr, state, filepath.Dir(state.configPath)
}

func writeFor(t *testing.T, mgr *Manager, state *sessionState, sid string) {
	t.Helper()
	state.userSID = sid
	if err := mgr.writeSessionConfig(state, helperConfigFixtureValue(), SessionInfo{Key: state.key}); err != nil {
		t.Fatal(err)
	}
	assertFileBytes(t, state.configPath, helperConfigFixture)
	assertNoTempLeftovers(t, filepath.Dir(state.configPath))
	if state.grantedSID != sid {
		t.Fatalf("granted %q, want %q", state.grantedSID, sid)
	}
}

func TestWindowsSessionFolderOpensToItsUserOnly(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	base := filepath.Dir(filepath.Dir(dir))
	rootBefore := readSecurity(t, base)

	for range 2 { // a repeated write must settle on the same lists
		writeFor(t, mgr, state, testUserSID)
		assertFolder(t, dir, openFolderEntries(testUserSID))
		assertSecurity(t, state.configPath, configEntries(testUserSID))
	}

	if after := readSecurity(t, base); !slices.Equal(after.entries, rootBefore.entries) || after.owner != rootBefore.owner {
		t.Errorf("config root changed: %+v, was %+v", after, rootBefore)
	}
	for _, e := range readSecurity(t, filepath.Dir(dir)).entries {
		if e.sid != systemSIDString && e.sid != adminsSIDString {
			t.Errorf("sessions folder grants %s", e.sid)
		}
	}
}

// Installs from before this change, and ones where an administrator granted
// Users read on the sessions folder by hand, are repaired by one write.
func TestWindowsSessionFolderRepairsExistingInstall(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	if err := os.Mkdir(filepath.Dir(dir), 0o755); err != nil {
		t.Fatal(err)
	}
	applySecurity(t, filepath.Dir(dir), `O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FRFX;;;BU)`)
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(state.configPath, []byte("show_open_portal: true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{dir, state.configPath} {
		if !slices.ContainsFunc(readSecurity(t, path).entries, func(e aclEntry) bool { return e.sid == "S-1-5-32-545" }) {
			t.Fatalf("setup: %s does not inherit the Users entry", path)
		}
	}

	writeFor(t, mgr, state, testUserSID)

	assertFolder(t, dir, openFolderEntries(testUserSID))
	assertSecurity(t, state.configPath, configEntries(testUserSID))
}

// A folder its user created keeps answering to that user until the owner is
// replaced too.
func TestWindowsSessionFolderTakesOwnership(t *testing.T) {
	user := processUserSID(t)
	dir := filepath.Join(t.TempDir(), "7")
	asSessionUser(t, func() {
		if err := os.Mkdir(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	})
	if owner := readSecurity(t, dir).owner; owner != user {
		t.Fatalf("setup: owner = %s, want %s", owner, user)
	}
	// The folder itself changes hands before it is replaced.
	if ready, err := closeUnlessOpenTo(dir, testUserSID); err != nil || ready {
		t.Fatalf("ready = %v, err = %v", ready, err)
	}
	assertFolder(t, dir, closedFolderEntries())
	if err := (windowsSessionACL{}).prepare(dir, testUserSID); err != nil {
		t.Fatal(err)
	}
	assertFolder(t, dir, closedFolderEntries())
}

func processUserSID(t *testing.T) string {
	t.Helper()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	return user.User.Sid.String()
}

func TestWindowsSessionFolderPassesToTheNextUser(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, testUserSID)
	for _, name := range []string{"helper_status.yaml", "helper_status.yaml.tmp"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("pid: 1\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	writeFor(t, mgr, state, testOtherUserSID)

	assertFolder(t, dir, openFolderEntries(testOtherUserSID))
	assertSecurity(t, state.configPath, configEntries(testOtherUserSID))
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != sessionConfigName {
		t.Errorf("files of the previous user remain: %v", entries)
	}
}

func TestWindowsSessionFolderUnresolvedUserGrantsNothing(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, "")
	assertFolder(t, dir, closedFolderEntries())
	assertSecurity(t, state.configPath, configEntries(""))

	writeFor(t, mgr, state, testUserSID)
	writeFor(t, mgr, state, "")
	assertFolder(t, dir, closedFolderEntries())
	assertSecurity(t, state.configPath, configEntries(""))
}

// leaveFolderStream makes the session's user write a named stream on the folder
// itself, which the right to add files allows. No directory listing shows it.
func leaveFolderStream(t *testing.T, dir string) (stream string) {
	t.Helper()
	stream = dir + ":note"
	name, err := windows.UTF16PtrFromString(stream)
	if err != nil {
		t.Fatal(err)
	}
	asSessionUser(t, func() {
		// Only the right to write data: os.WriteFile also asks to write
		// attributes, which the user may not do to the folder.
		h, err := windows.CreateFile(name, windows.FILE_WRITE_DATA, shareAll, nil, windows.CREATE_NEW, 0, 0)
		if err != nil {
			t.Fatalf("setup: the user cannot create a stream on the folder: %v", err)
		}
		defer func() { _ = windows.CloseHandle(h) }()
		var n uint32
		if err := windows.WriteFile(h, []byte("left behind"), &n, nil); err != nil {
			t.Fatalf("setup: the user cannot write the stream: %v", err)
		}
	})
	assertFileBytes(t, stream, "left behind")
	return stream
}

// Nothing of the previous user may reach the next one, including what is
// attached to the folder rather than listed in it.
func TestWindowsSessionFolderHandoverDropsFolderStreams(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, processUserSID(t))
	stream := leaveFolderStream(t, dir)

	writeFor(t, mgr, state, testOtherUserSID)

	if got, err := os.ReadFile(stream); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("stream of the previous user = %q, %v; want it gone", got, err)
	}
	assertFolder(t, dir, openFolderEntries(testOtherUserSID))
	assertSecurity(t, state.configPath, configEntries(testOtherUserSID))
}

func TestWindowsSessionFolderClosingDropsFolderStreams(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, processUserSID(t))
	stream := leaveFolderStream(t, dir)

	writeFor(t, mgr, state, "")

	if got, err := os.ReadFile(stream); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("stream of the previous user = %q, %v; want it gone", got, err)
	}
	assertFolder(t, dir, closedFolderEntries())
	assertSecurity(t, state.configPath, configEntries(""))
}

// A process of the previous user may still hold the folder open with the right
// to add files. That handle must lead nowhere once the folder is handed over. A
// folder left over from an interrupted handover is cleared on the way.
func TestWindowsSessionFolderHandoverCutsOffOldHandles(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, processUserSID(t))
	if err := os.MkdirAll(filepath.Join(dir+retiredSuffix, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		t.Fatal(err)
	}
	var old windows.Handle
	asSessionUser(t, func() {
		old, err = windows.CreateFile(name, windows.FILE_WRITE_DATA|windows.FILE_TRAVERSE, shareAll, nil,
			windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	})
	if err != nil {
		t.Fatalf("setup: the user cannot open the folder: %v", err)
	}
	release := sync.OnceFunc(func() { _ = windows.CloseHandle(old) })
	defer release()
	if err := createThrough(old, "before.txt"); err != nil {
		t.Fatalf("setup: the handle cannot add files: %v", err)
	}

	writeFor(t, mgr, state, testOtherUserSID)

	_ = createThrough(old, "late.txt") // refused or not, it must not land here
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != sessionConfigName {
		t.Errorf("new folder holds %v, want only the config", entries)
	}
	assertFolder(t, dir, openFolderEntries(testOtherUserSID))
	release()
	if _, err := os.Lstat(dir + retiredSuffix); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("old folder remains: %v", err)
	}
}

// createThrough creates an empty file in the folder an open handle refers to.
func createThrough(folder windows.Handle, name string) error {
	objectName, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return err
	}
	attrs := windows.OBJECT_ATTRIBUTES{RootDirectory: folder, ObjectName: objectName, Attributes: windows.OBJ_CASE_INSENSITIVE}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	var (
		h    windows.Handle
		iosb windows.IO_STATUS_BLOCK
	)
	if err := windows.NtCreateFile(&h, windows.FILE_WRITE_DATA|windows.SYNCHRONIZE, &attrs, &iosb, nil, 0, shareAll,
		windows.FILE_CREATE, windows.FILE_SYNCHRONOUS_IO_NONALERT|windows.FILE_NON_DIRECTORY_FILE, 0, 0); err != nil {
		return err
	}
	return windows.CloseHandle(h)
}

// A config its user holds open without sharing must not read as the agent's own
// failure, which is logged as an error.
func TestWindowsSessionHeldConfigIsNotAnAgentFailure(t *testing.T) {
	mgr, state, _ := windowsSession(t)
	writeFor(t, mgr, state, testUserSID)
	name, err := windows.UTF16PtrFromString(state.configPath)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	release := sync.OnceFunc(func() { _ = windows.CloseHandle(h) })
	defer release()
	err = mgr.writeSessionConfig(state, helperConfigFixtureValue(), SessionInfo{Key: state.key})
	if err == nil || !heldByAnotherProcess(err) {
		t.Fatalf("err = %v, want one that counts as held", err)
	}
	if heldByAnotherProcess(windows.ERROR_ACCESS_DENIED) {
		t.Error("access denied counts as held")
	}
	release()
	writeFor(t, mgr, state, testUserSID)
}

// A folder that cannot be replaced stays closed with its config, nobody is
// granted access, and the next write succeeds once it is let go.
func TestWindowsSessionFolderHandoverFailsClosed(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, testUserSID)
	// Sharing no delete is what keeps the folder from being moved.
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		t.Fatal(err)
	}
	h, err := windows.CreateFile(name, windows.FILE_LIST_DIRECTORY, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil,
		windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		t.Fatal(err)
	}
	release := sync.OnceFunc(func() { _ = windows.CloseHandle(h) })
	defer release()

	if err := (windowsSessionACL{}).prepare(dir, testOtherUserSID); err == nil {
		t.Fatal("prepare replaced a folder that cannot be moved")
	}
	assertFolder(t, dir, closedFolderEntries())
	assertFileBytes(t, state.configPath, helperConfigFixture)
	state.userSID = testOtherUserSID
	if err := mgr.writeSessionConfig(state, helperConfigFixtureValue(), SessionInfo{Key: state.key}); err != nil {
		t.Fatal(err)
	}
	if state.grantedSID != "" {
		t.Fatalf("granted %q on a folder that was not replaced", state.grantedSID)
	}
	assertFolder(t, dir, closedFolderEntries())
	assertSecurity(t, state.configPath, configEntries(""))

	release()
	// The config survives the replacement itself, not only the write after it:
	// the stored branding lives there.
	if err := (windowsSessionACL{}).prepare(dir, testOtherUserSID); err != nil {
		t.Fatal(err)
	}
	assertFolder(t, dir, closedFolderEntries())
	assertFileBytes(t, state.configPath, helperConfigFixture)
	assertSecurity(t, state.configPath, configEntries(""))
	writeFor(t, mgr, state, testOtherUserSID)
	assertFolder(t, dir, openFolderEntries(testOtherUserSID))
	if entries, err := os.ReadDir(filepath.Dir(dir)); err != nil || len(entries) != 1 {
		t.Errorf("sessions folder = %v, %v; want only the session", entries, err)
	}
}

// The status file Assist wrote must survive a settings change for the same
// user: it says whether a chat is active.
func TestWindowsSessionFolderKeepsStatusForTheSameUser(t *testing.T) {
	mgr, state, _ := windowsSession(t)
	writeFor(t, mgr, state, testUserSID)
	if err := os.WriteFile(state.statusPath, []byte("pid: 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeFor(t, mgr, state, testUserSID)
	assertFileBytes(t, state.statusPath, "pid: 1\n")
}

// A folder whose config is gone is closed before the next write.
func TestWindowsSessionFolderWithoutConfigIsClosedFirst(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, testUserSID)
	if err := os.Remove(state.configPath); err != nil {
		t.Fatal(err)
	}
	if err := (windowsSessionACL{}).prepare(dir, testUserSID); err != nil {
		t.Fatal(err)
	}
	assertFolder(t, dir, closedFolderEntries())
}

func TestWindowsSessionFolderRefusesGroups(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, "")
	for _, sid := range []string{"S-1-1-0", "S-1-5-4", "S-1-5-11", "S-1-5-32-545", "BU"} {
		if err := (windowsSessionACL{}).prepare(dir, sid); !errors.Is(err, errNotUserAccount) {
			t.Errorf("prepare(%s) = %v", sid, err)
		}
		if err := (windowsSessionACL{}).grant(dir, sid); !errors.Is(err, errNotUserAccount) {
			t.Errorf("grant(%s) = %v", sid, err)
		}
		if err := grantConfigReader(state.configPath, sid); !errors.Is(err, errNotUserAccount) {
			t.Errorf("grantConfigReader(%s) = %v", sid, err)
		}
	}
	assertFolder(t, dir, closedFolderEntries())
	assertSecurity(t, state.configPath, configEntries(""))
}

// The rename must work on a file the user was never given: the temp file is
// closed to them, and only the finished config is opened, read only.
func TestWindowsSessionTempConfigIsClosedToTheUser(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	user := processUserSID(t)
	writeFor(t, mgr, state, user)

	f, err := createConfigTemp(dir)
	if err != nil {
		t.Fatal(err)
	}
	tmp := f.Name()
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	assertSecurity(t, tmp, configEntries(""))
	asSessionUser(t, func() {
		if _, err := os.ReadFile(tmp); !errors.Is(err, fs.ErrPermission) {
			t.Errorf("the user reads the temp file: %v, want access denied", err)
		}
	})
	if err := os.Remove(tmp); err != nil {
		t.Fatal(err)
	}

	if err := replaceHelperConfig(state.configPath, []byte(helperConfigFixture), 0o600); err != nil {
		t.Fatal(err)
	}
	assertSecurity(t, state.configPath, configEntries(""))
	if err := grantConfigReader(state.configPath, user); err != nil {
		t.Fatal(err)
	}
	assertSecurity(t, state.configPath, configEntries(user))
}

func TestWindowsSessionUserSIDNeedsASignedInUser(t *testing.T) {
	for _, key := range []string{"65000", "0", "", "x"} {
		if sid, err := (windowsSessionACL{}).userSID(key); err == nil || sid != "" {
			t.Errorf("userSID(%q) = %q, %v; want an error", key, sid, err)
		}
	}
}

// Re-enrollment rewrites the config outside the heartbeat.
func TestWindowsSessionFolderClearBrandingKeepsTheReader(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, testUserSID)
	if err := ClearBranding(filepath.Dir(filepath.Dir(dir))); err != nil {
		t.Fatal(err)
	}
	if b, err := readBranding(state.configPath); err != nil || b != nil {
		t.Fatalf("branding = %+v, %v", b, err)
	}
	assertFolder(t, dir, openFolderEntries(testUserSID))
	assertSecurity(t, state.configPath, configEntries(testUserSID))
}

// The end-to-end check: with the real access lists, a non-administrator token
// can do exactly what Assist does in the folder and nothing to the config.
func TestWindowsSessionFolderAsTheSessionUser(t *testing.T) {
	mgr, state, dir := windowsSession(t)
	user := processUserSID(t)
	writeFor(t, mgr, state, user)
	// Denied, not failed for some other reason.
	refused := func(what string, err error) {
		if !errors.Is(err, fs.ErrPermission) {
			t.Errorf("%s = %v, want access denied", what, err)
		}
	}

	asSessionUser(t, func() {
		if got, err := os.ReadFile(state.configPath); err != nil || string(got) != helperConfigFixture {
			t.Errorf("read config: %q, %v", got, err)
		}
		// write_status_file: temp file, then rename, on every refresh.
		tmp := state.statusPath + ".tmp"
		for i := range 2 {
			body := fmt.Sprintf("version: 1.2.3\nchat_active: false\npid: %d\n", i+1)
			if err := os.WriteFile(tmp, []byte(body), 0o600); err != nil {
				t.Errorf("write status temp: %v", err)
			}
			// Both rename calls Windows has; which one Rust uses depends on its version.
			rename := []func(string, string) error{os.Rename, atomicrename.Replace}[i]
			if err := rename(tmp, state.statusPath); err != nil {
				t.Errorf("rename status: %v", err)
			}
		}

		refused("write the config", os.WriteFile(state.configPath, []byte("x: 1\n"), 0o600))
		if err := os.WriteFile(tmp, []byte("x: 1\n"), 0o600); err != nil {
			t.Errorf("write status temp: %v", err)
		}
		refused("replace the config", os.Rename(tmp, state.configPath))
		refused("replace the config (POSIX rename)", atomicrename.Replace(tmp, state.configPath))
		refused("move the config", os.Rename(state.configPath, filepath.Join(dir, "moved")))
		refused("delete the config", os.Remove(state.configPath))
		refused("create a folder", os.Mkdir(filepath.Join(dir, "sub"), 0o700))
		refused("move the session folder", os.Rename(dir, dir+"-moved"))
		for _, above := range []string{filepath.Dir(dir), filepath.Dir(filepath.Dir(dir))} {
			refused("write to "+above, os.WriteFile(filepath.Join(above, "user.txt"), []byte("x"), 0o600))
		}
		h, err := openSessionFolder(dir)
		if err == nil {
			_ = windows.CloseHandle(h)
		}
		refused("change the folder's access list", err)
		for what, access := range map[string]uint32{
			"extended attributes": windows.FILE_WRITE_EA,
			"attributes":          windows.FILE_WRITE_ATTRIBUTES,
		} {
			refused("write the folder's "+what, openFolderFor(dir, access))
		}
	})

	assertFileBytes(t, state.configPath, helperConfigFixture)
	status, err := ReadStatus(state.configPath)
	if err != nil || status.PID != 2 || status.Version != "1.2.3" {
		t.Fatalf("agent reads status %+v, %v", status, err)
	}
	asSessionUser(t, func() { lockDown(t, state.statusPath) })
	// And the agent can still replace the config in the opened folder.
	writeFor(t, mgr, state, user)
	// The next user takes over even from files whose owner locked them down.
	writeFor(t, mgr, state, testOtherUserSID)
	assertFolder(t, dir, openFolderEntries(testOtherUserSID))
	if _, err := os.Lstat(state.statusPath); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("status file of the previous user remains: %v", err)
	}
}

// openFolderFor opens the folder itself with the given access and closes it.
func openFolderFor(dir string, access uint32) error {
	name, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return err
	}
	h, err := windows.CreateFile(name, access, shareAll, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return err
	}
	return windows.CloseHandle(h)
}

// lockDown makes a file the caller owns inaccessible to everyone else.
func lockDown(t *testing.T, path string) {
	t.Helper()
	sd, err := windows.SecurityDescriptorFromString(`D:P(D;;FA;;;SY)(D;;FA;;;BA)`)
	if err != nil {
		t.Fatal(err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		t.Fatalf("lock down %s: %v", path, err)
	}
}

// The user can add files to the folder, so the agent must not follow a link
// planted there.
func TestWindowsUntrustedReadsRefuseSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(t.TempDir(), "elsewhere.yaml")
	if err := os.WriteFile(target, []byte("pid: 7\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, "helper_status.yaml")); err != nil {
		t.Fatal(err)
	}
	if s, err := ReadStatus(filepath.Join(dir, sessionConfigName)); !errors.Is(err, errNotRegularFile) {
		t.Fatalf("ReadStatus = %+v, %v; want a refused link", s, err)
	}
}

// The reads and the config write run with Manager.mu held, so a process that
// holds an oplock and never releases it must not stall them.
func TestWindowsSessionFilesNeverWaitForAnOplock(t *testing.T) {
	for name, call := range map[string]func(path string) error{
		"read":  func(path string) error { _, err := readUntrustedFile(path); return err },
		"write": func(path string) error { return writeHelperConfigFile(path, []byte("a: 2\n"), 0o600) },
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), sessionConfigName)
			if err := os.WriteFile(path, []byte("a: 1\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			release := holdOplock(t, path)
			defer release()

			done := make(chan error, 1)
			go func() { done <- call(path) }()
			select {
			case err := <-done:
				if !errors.Is(err, errFileBusy) {
					t.Fatalf("err = %v, want errFileBusy", err)
				}
			case <-time.After(5 * time.Second):
				release()
				<-done
				t.Fatal("blocked on an oplock holder")
			}
			assertNoTempLeftovers(t, filepath.Dir(path))
		})
	}
}

// What the check before the rename cannot cover, the time limit does. Here a
// process holds a file of the previous user, which the folder cleanup deletes.
func TestWindowsSessionWriteIsBoundedByAnOplock(t *testing.T) {
	shortFolderWait(t, 2*time.Second)
	mgr, state, dir := windowsSession(t)
	writeFor(t, mgr, state, testUserSID)
	if err := os.WriteFile(state.statusPath, []byte("pid: 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	release := holdOplock(t, state.statusPath)
	defer release()

	state.userSID = testOtherUserSID
	done := make(chan error, 1)
	go func() {
		done <- mgr.writeSessionConfig(state, helperConfigFixtureValue(), SessionInfo{Key: state.key})
	}()
	select {
	case err := <-done:
		if !errors.Is(err, errFolderBusy) {
			t.Fatalf("err = %v, want errFolderBusy", err)
		}
	case <-time.After(20 * time.Second):
		release()
		<-done
		t.Fatal("blocked on an oplock holder")
	}
	if state.grantedSID != "" {
		t.Fatalf("granted %q while the folder was busy", state.grantedSID)
	}

	release()
	waitFolderFree(t, dir)
	folderOpWait = 30 * time.Second // the time limit has been shown; do not race it
	writeFor(t, mgr, state, testOtherUserSID)
	assertFolder(t, dir, openFolderEntries(testOtherUserSID))
}

func TestWindowsSessionReadsMissingAndLongPaths(t *testing.T) {
	for in, want := range map[string]string{
		`C:\ProgramData\Breeze\x`: `\??\C:\ProgramData\Breeze\x`,
		`\\?\C:\x`:                `\??\C:\x`,
		`\\server\share\x`:        `\??\UNC\server\share\x`,
	} {
		if got := ntPath(in); got != want {
			t.Errorf("ntPath(%s) = %s, want %s", in, got, want)
		}
	}
	missing := filepath.Join(t.TempDir(), "no", "such", "file")
	if _, err := readUntrustedFile(missing); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("missing folder: %v, want not exist", err)
	}
}

const fsctlRequestBatchOplock = 0x00090008

// holdOplock takes a batch oplock on path and never acknowledges a break until
// the returned function closes the handle. The oplock is granted only while no
// one else has the file open, so a scanner looking at the new file is waited out.
func holdOplock(t *testing.T, path string) func() {
	t.Helper()
	var lastErr error
	for range 20 {
		release, err := requestOplock(path)
		if err == nil {
			return release
		}
		lastErr = err
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("oplock not granted: %v", lastErr)
	return nil
}

func requestOplock(path string) (func(), error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ, shareAll, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return nil, err
	}
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		_ = windows.CloseHandle(h)
		return nil, err
	}
	ov := &windows.Overlapped{HEvent: event}
	var n uint32
	// Pending means granted: the request completes when the oplock breaks.
	if err := windows.DeviceIoControl(h, fsctlRequestBatchOplock, nil, 0, nil, 0, &n, ov); !errors.Is(err, windows.ERROR_IO_PENDING) {
		_ = windows.CloseHandle(h)
		_ = windows.CloseHandle(event)
		return nil, fmt.Errorf("request oplock: %w", err)
	}
	return sync.OnceFunc(func() {
		_ = windows.CloseHandle(h)
		// ov stays in use until the request completes, on the break or the close.
		_, _ = windows.WaitForSingleObject(event, 5000)
		runtime.KeepAlive(ov)
		_ = windows.CloseHandle(event)
	}), nil
}

var procCreateRestrictedToken = windows.NewLazySystemDLL("advapi32.dll").NewProc("CreateRestrictedToken")

// asSessionUser runs fn on this OS thread with a filtered copy of the process
// token: Administrators is deny-only and every privilege except
// SeChangeNotify is gone, as for a user's unelevated processes.
func asSessionUser(t *testing.T, fn func()) {
	t.Helper()
	admins, err := windows.CreateWellKnownSid(windows.WinBuiltinAdministratorsSid)
	if err != nil {
		t.Fatal(err)
	}
	var proc windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(),
		windows.TOKEN_DUPLICATE|windows.TOKEN_QUERY|windows.TOKEN_ASSIGN_PRIMARY|windows.TOKEN_IMPERSONATE, &proc); err != nil {
		t.Fatalf("open process token: %v", err)
	}
	defer func() { _ = proc.Close() }()

	const disableMaxPrivilege = 0x1
	disable := []windows.SIDAndAttributes{{Sid: admins}}
	var restricted windows.Token
	r, _, callErr := procCreateRestrictedToken.Call(
		uintptr(proc), disableMaxPrivilege,
		uintptr(len(disable)), uintptr(unsafe.Pointer(&disable[0])),
		0, 0, 0, 0,
		uintptr(unsafe.Pointer(&restricted)),
	)
	if r == 0 {
		t.Fatalf("CreateRestrictedToken: %v", callErr)
	}
	defer func() { _ = restricted.Close() }()

	var imp windows.Token
	if err := windows.DuplicateTokenEx(restricted, windows.TOKEN_IMPERSONATE|windows.TOKEN_QUERY,
		nil, windows.SecurityImpersonation, windows.TokenImpersonation, &imp); err != nil {
		t.Fatalf("duplicate impersonation token: %v", err)
	}
	defer func() { _ = imp.Close() }()

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.SetThreadToken(nil, imp); err != nil {
		t.Fatalf("impersonate filtered token: %v", err)
	}
	defer func() {
		if err := windows.RevertToSelf(); err != nil {
			panic("RevertToSelf failed; the test thread would keep the filtered token: " + err.Error())
		}
	}()
	if member, err := windows.Token(0).IsMember(admins); err != nil || member {
		t.Fatalf("impersonation did not take effect: member=%v err=%v", member, err)
	}
	fn()
}
