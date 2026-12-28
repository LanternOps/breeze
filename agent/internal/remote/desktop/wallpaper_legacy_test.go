package desktop

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

const (
	legacyTestOwner   = "S-1-5-21-1-2-3-1001"
	legacyTestProfile = `C:\Users\ann`
	legacyTestWinDir  = `C:\Windows`
)

// useLegacyWallpaperScope makes legacy-record adoption see profileDir as the
// starting user's profile and C:\Windows as the shared system location,
// comparing lexically (no link resolution).
func useLegacyWallpaperScope(t *testing.T, profileDir string) {
	t.Helper()
	useLegacyWallpaperScopeValue(t, legacyWallpaperScope{profileDir: profileDir, sharedDirs: []string{legacyTestWinDir}})
}

func useLegacyWallpaperScopeValue(t *testing.T, scope legacyWallpaperScope) {
	t.Helper()
	prev := wallpaperLegacyScope
	wallpaperLegacyScope = func(string) legacyWallpaperScope { return scope }
	t.Cleanup(func() { wallpaperLegacyScope = prev })
}

func readTestRecord(t *testing.T, path string) WallpaperState {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read record %s: %v", path, err)
	}
	var state WallpaperState
	if err := json.Unmarshal(data, &state); err != nil {
		t.Fatal(err)
	}
	return state
}

func assertGone(t *testing.T, paths ...string) {
	t.Helper()
	for _, p := range paths {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s should be gone, stat err = %v", p, err)
		}
	}
}

// A record written before #13043 has the shared name and no owner. A user's
// helper adopts and restores it when its wallpaper is in that user's own
// profile (or a shared system location): on a single-user PC this is the only
// way back from a wallpaper the old version left black.
func TestWallpaper_LegacyRecordAdopted(t *testing.T) {
	for _, tt := range []struct{ name, wallpaper string }{
		{"in the user's profile", `C:\Users\ann\Pictures\beach.jpg`},
		{"in the user's profile, other case and separators", `c:/USERS/Ann/AppData/Roaming/Microsoft/Windows/Themes/TranscodedWallpaper`},
		{"in the Windows directory", `C:\Windows\Web\Wallpaper\Windows\img0.jpg`},
		{"no image (solid colour)", ``},
	} {
		t.Run(tt.name, func(t *testing.T) {
			stateDir := t.TempDir()
			useWallpaperStateDir(t, stateDir)
			useLegacyWallpaperScope(t, legacyTestProfile)
			legacy := filepath.Join(stateDir, wallpaperRecoveryFile)
			writeTestRecord(t, legacy, WallpaperState{WallpaperPath: tt.wallpaper, Suppressed: true, RecoveryAttempts: 2})

			useWallpaperRecordOwner(t, legacyTestOwner, true)
			backend := &stubWallpaperBackend{}
			_ = newWallpaperManager(backend)
			if backend.restoreCount != 1 || backend.lastRestored.WallpaperPath != tt.wallpaper {
				t.Fatalf("legacy record restore = %d calls, %+v, want %q", backend.restoreCount, backend.lastRestored, tt.wallpaper)
			}
			assertGone(t, legacy, filepath.Join(stateDir, wallpaperRecordName(legacyTestOwner)))
		})
	}
}

// An adopted record is stamped with its new owner, so a failed restore keeps
// a record the owner's next start still accepts.
func TestWallpaper_AdoptedLegacyRecordCarriesOwner(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	useLegacyWallpaperScope(t, legacyTestProfile)
	legacy := filepath.Join(stateDir, wallpaperRecoveryFile)
	writeTestRecord(t, legacy, WallpaperState{WallpaperPath: `C:\Users\ann\beach.jpg`, Suppressed: true})

	useWallpaperRecordOwner(t, legacyTestOwner, true)
	_ = newWallpaperManager(&stubWallpaperBackend{failRestore: true})
	own := filepath.Join(stateDir, wallpaperRecordName(legacyTestOwner))
	got := readTestRecord(t, own)
	if got.OwnerSID != legacyTestOwner || got.RecoveryAttempts != 1 || got.WallpaperPath != `C:\Users\ann\beach.jpg` {
		t.Fatalf("kept record = %+v, want the adopted wallpaper owned by %s with 1 attempt", got, legacyTestOwner)
	}
	assertGone(t, legacy)

	backend := &stubWallpaperBackend{}
	_ = newWallpaperManager(backend)
	if backend.restoreCount != 1 || backend.lastRestored.WallpaperPath != `C:\Users\ann\beach.jpg` {
		t.Fatalf("retry restore = %d calls, %+v", backend.restoreCount, backend.lastRestored)
	}
	assertGone(t, own)
}

// A legacy record that names another user's profile, or a path that cannot be
// established as this user's, is removed and never restored: the helper must
// not set this user's wallpaper from someone else's file.
func TestWallpaper_LegacyRecordNotAdopted(t *testing.T) {
	for _, tt := range []struct {
		name      string
		wallpaper string
		scope     legacyWallpaperScope
	}{
		{name: "another user's profile", wallpaper: `C:\Users\bob\Pictures\beach.jpg`},
		{name: "another user whose name extends this one", wallpaper: `C:\Users\anna\Pictures\beach.jpg`},
		{name: "escapes the profile with ..", wallpaper: `C:\Users\ann\..\bob\beach.jpg`},
		{name: "relative path", wallpaper: `Pictures\beach.jpg`},
		{name: "drive-relative path", wallpaper: `C:beach.jpg`},
		{name: "network share", wallpaper: `\\server\share\beach.jpg`},
		{name: "outside the profile and the Windows directory", wallpaper: `D:\Pictures\beach.jpg`},
		{name: "profile unknown", wallpaper: `C:\Users\ann\Pictures\beach.jpg`, scope: legacyWallpaperScope{sharedDirs: []string{legacyTestWinDir}}},
		{name: "path cannot be resolved", wallpaper: `C:\Users\ann\Pictures\gone.jpg`, scope: legacyWallpaperScope{
			profileDir: legacyTestProfile, sharedDirs: []string{legacyTestWinDir},
			resolve: func(p string) (string, error) {
				if p == `C:\Users\ann\Pictures\gone.jpg` {
					return "", errors.New("the system cannot find the file specified")
				}
				return p, nil
			},
		}},
		{name: "resolves into another user's profile", wallpaper: `C:\Users\ann\Pictures\link.jpg`, scope: legacyWallpaperScope{
			profileDir: legacyTestProfile, sharedDirs: []string{legacyTestWinDir},
			resolve: func(p string) (string, error) {
				if p == `C:\Users\ann\Pictures\link.jpg` {
					return `C:\Users\bob\Pictures\beach.jpg`, nil
				}
				return p, nil
			},
		}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			stateDir := t.TempDir()
			useWallpaperStateDir(t, stateDir)
			scope := tt.scope
			if scope.profileDir == "" && scope.sharedDirs == nil {
				scope = legacyWallpaperScope{profileDir: legacyTestProfile, sharedDirs: []string{legacyTestWinDir}}
			}
			useLegacyWallpaperScopeValue(t, scope)
			legacy := filepath.Join(stateDir, wallpaperRecoveryFile)
			writeTestRecord(t, legacy, WallpaperState{WallpaperPath: tt.wallpaper, Suppressed: true})

			useWallpaperRecordOwner(t, legacyTestOwner, true)
			backend := &stubWallpaperBackend{}
			mgr := newWallpaperManager(backend)
			if backend.restoreCount != 0 {
				t.Fatalf("restored %+v from a legacy record that is not this user's", backend.lastRestored)
			}
			if mgr.pendingRecovery != nil {
				t.Fatalf("pendingRecovery = %+v, want nil: a later Suppress must not keep it", mgr.pendingRecovery)
			}
			assertGone(t, legacy, filepath.Join(stateDir, wallpaperRecordName(legacyTestOwner)))
		})
	}
}

// A user's own record wins over a legacy one, which stays untouched.
func TestWallpaper_LegacyRecordDoesNotReplaceOwnRecord(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	useLegacyWallpaperScope(t, legacyTestProfile)
	writeTestRecord(t, filepath.Join(stateDir, wallpaperRecoveryFile), WallpaperState{WallpaperPath: `C:\Users\ann\old.jpg`, Suppressed: true})
	writeTestRecord(t, filepath.Join(stateDir, wallpaperRecordName(legacyTestOwner)), WallpaperState{WallpaperPath: `C:\Users\ann\new.jpg`, Suppressed: true, OwnerSID: legacyTestOwner})

	useWallpaperRecordOwner(t, legacyTestOwner, true)
	backend := &stubWallpaperBackend{}
	_ = newWallpaperManager(backend)
	if backend.restoreCount != 1 || backend.lastRestored.WallpaperPath != `C:\Users\ann\new.jpg` {
		t.Fatalf("restore = %d calls, %+v, want the user's own record", backend.restoreCount, backend.lastRestored)
	}
}

// Records written now carry their owner's SID.
func TestWallpaper_RecordCarriesOwnerSID(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	useWallpaperRecordOwner(t, legacyTestOwner, true)

	mgr := newWallpaperManager(&stubWallpaperBackend{current: &WallpaperState{WallpaperPath: `C:\Users\ann\beach.jpg`}})
	if err := mgr.Suppress(); err != nil {
		t.Fatalf("Suppress: %v", err)
	}
	if got := readTestRecord(t, mgr.recoveryPath); got.OwnerSID != legacyTestOwner {
		t.Fatalf("record OwnerSID = %q, want %q", got.OwnerSID, legacyTestOwner)
	}
}

// Off Windows a record has no owner, and none is written into it.
func TestWallpaper_RecordWithoutOwnerHasNoSID(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	useWallpaperRecordOwner(t, "", true)

	mgr := newWallpaperManager(&stubWallpaperBackend{current: &WallpaperState{WallpaperPath: "/home/ann/beach.jpg"}})
	if err := mgr.Suppress(); err != nil {
		t.Fatalf("Suppress: %v", err)
	}
	data, err := os.ReadFile(mgr.recoveryPath)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	if _, ok := raw["ownerSid"]; ok {
		t.Fatalf("ownerless record carries an ownerSid: %s", data)
	}
}

// A record whose stored SID is not the user it would be restored for is
// removed, not restored; so is a per-user record with no SID at all.
func TestWallpaper_RecordForAnotherSIDNotRestored(t *testing.T) {
	for _, tt := range []struct{ name, stored string }{
		{"different SID", "S-1-5-21-1-2-3-1002"},
		{"no SID", ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			stateDir := t.TempDir()
			useWallpaperStateDir(t, stateDir)
			own := filepath.Join(stateDir, wallpaperRecordName(legacyTestOwner))
			writeTestRecord(t, own, WallpaperState{WallpaperPath: `C:\Users\bob\beach.jpg`, Suppressed: true, OwnerSID: tt.stored})

			useWallpaperRecordOwner(t, legacyTestOwner, true)
			backend := &stubWallpaperBackend{}
			mgr := newWallpaperManager(backend)
			if backend.restoreCount != 0 {
				t.Fatalf("restored %+v from a record owned by %q", backend.lastRestored, tt.stored)
			}
			if mgr.pendingRecovery != nil {
				t.Fatalf("pendingRecovery = %+v, want nil", mgr.pendingRecovery)
			}
			assertGone(t, own)
		})
	}
}

// The path comparison behind adoption: case, separators, .. segments and a
// profile whose name is a prefix of another's must not fool it, and anything
// Windows would read differently from how it is spelled is refused.
func TestLegacyWallpaperPathAdoptable(t *testing.T) {
	scope := legacyWallpaperScope{profileDir: legacyTestProfile, sharedDirs: []string{legacyTestWinDir}}
	tests := []struct {
		path string
		want bool
	}{
		{`C:\Users\ann\Pictures\a.jpg`, true},
		{`c:\users\ANN\pictures\a.jpg`, true},
		{`C:/Users/ann/Pictures/a.jpg`, true},
		{`C:\Users\ann\Pictures\..\Desktop\a.jpg`, true},
		{`C:\Users\ann\.\a.jpg`, true},
		{`C:\Users\ann\\a.jpg`, true},
		{`C:\Windows\Web\Wallpaper\img0.jpg`, true},
		{`C:\WINDOWS\web\a.jpg`, true},
		{``, true},

		{`C:\Users\anna\a.jpg`, false},
		{`C:\Users\ann.bak\a.jpg`, false},
		{`C:\Users\ann`, false},
		{`C:\Users\ann\..\bob\a.jpg`, false},
		{`C:\Users\ann\..\..\Users\bob\a.jpg`, false},
		{`C:\Users\ann\..\..\..\..\Users\bob\a.jpg`, false},
		{`C:\Users\bob\a.jpg`, false},
		{`C:\WindowsApps\a.jpg`, false},
		{`D:\Users\ann\a.jpg`, false},
		{`Users\ann\a.jpg`, false},
		{`\Users\ann\a.jpg`, false},
		{`C:Users\ann\a.jpg`, false},
		{`\\server\share\Users\ann\a.jpg`, false},
		{`\\?\C:\Users\ann\a.jpg`, false},
		{`\\.\C:\Users\ann\a.jpg`, false},
		{`C:\Users\ann\.. \bob\a.jpg`, false},
		{`C:\Users\ann.\a.jpg`, false},
		{`C:\Users\ann \a.jpg`, false},
		{`C:\Users\ann\a.jpg:stream`, false},
		{`C:\Users\ann\a*.jpg`, false},
		{"C:\\Users\\ann\\a\x00.jpg", false},
	}
	for _, tt := range tests {
		got, reason := legacyWallpaperPathAdoptable(tt.path, scope)
		if got != tt.want {
			t.Errorf("legacyWallpaperPathAdoptable(%q) = %v (%s), want %v", tt.path, got, reason, tt.want)
		}
		if reason == "" {
			t.Errorf("legacyWallpaperPathAdoptable(%q) gave no reason", tt.path)
		}
	}

	// A profile path that is itself spelled oddly is compared after cleaning.
	odd := legacyWallpaperScope{profileDir: `c:/users/ANN/`}
	if ok, reason := legacyWallpaperPathAdoptable(`C:\Users\ann\a.jpg`, odd); !ok {
		t.Errorf("profile %q should contain C:\\Users\\ann\\a.jpg: %s", odd.profileDir, reason)
	}
	// An unusable profile path contains nothing.
	for _, bad := range []string{``, `Users\ann`, `\\server\profiles\ann`} {
		s := legacyWallpaperScope{profileDir: bad}
		if ok, _ := legacyWallpaperPathAdoptable(`C:\Users\ann\a.jpg`, s); ok {
			t.Errorf("profile %q should contain nothing", bad)
		}
	}
}
