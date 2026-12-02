package desktop

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// useWallpaperRecordOwner makes newWallpaperManager resolve the record owner,
// and whether this process can restore, as a Windows process would.
func useWallpaperRecordOwner(t *testing.T, owner string, canRestore bool) {
	t.Helper()
	prev := wallpaperRecordOwner
	wallpaperRecordOwner = func() (string, bool) { return owner, canRestore }
	t.Cleanup(func() { wallpaperRecordOwner = prev })
}

func writeTestRecord(t *testing.T, path string, state WallpaperState) []byte {
	t.Helper()
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return data
}

// #13043: the Windows service runs in session 0, where SPI_SETDESKWALLPAPER
// always fails. It must neither try the restore nor count an attempt, or it
// burns the record before the user's helper can restore it.
func TestWallpaper_ProcessWithoutUserDesktopLeavesRecordAlone(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	useWallpaperRecordOwner(t, "", false)
	legacy := filepath.Join(stateDir, wallpaperRecoveryFile)
	perUser := filepath.Join(stateDir, wallpaperRecordName("S-1-5-21-1-2-3-1001"))
	wantLegacy := writeTestRecord(t, legacy, WallpaperState{WallpaperPath: `C:\Pictures\beach.jpg`, Suppressed: true})
	wantPerUser := writeTestRecord(t, perUser, WallpaperState{WallpaperPath: `C:\Pictures\lake.jpg`, Suppressed: true, RecoveryAttempts: 1})

	for i := 0; i < maxWallpaperRecoveryAttempts+2; i++ {
		backend := &stubWallpaperBackend{}
		mgr := newWallpaperManager(backend)
		if backend.restoreCount != 0 {
			t.Fatalf("start %d: a process with no user desktop called Restore %d times", i, backend.restoreCount)
		}
		if mgr.pendingRecovery != nil {
			t.Fatalf("start %d: pendingRecovery = %+v, want nil", i, mgr.pendingRecovery)
		}
	}
	for path, want := range map[string][]byte{legacy: wantLegacy, perUser: wantPerUser} {
		got, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("record %s removed: %v", path, err)
		}
		if string(got) != string(want) {
			t.Fatalf("record %s rewritten: %s, want %s", path, got, want)
		}
	}
}

// A process that cannot restore must not leave a record behind either: no
// process could act on it, and a later user's helper would adopt it.
func TestWallpaper_ProcessWithoutUserDesktopWritesNoRecord(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	useWallpaperRecordOwner(t, "", false)

	backend := &stubWallpaperBackend{current: &WallpaperState{WallpaperPath: `C:\Pictures\beach.jpg`}}
	mgr := newWallpaperManager(backend)
	if err := mgr.Suppress(); err != nil {
		t.Fatalf("Suppress: %v", err)
	}
	entries, err := os.ReadDir(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("state dir has %d entries after Suppress, want none", len(entries))
	}
	if err := mgr.Restore(); err != nil {
		t.Fatalf("Restore: %v", err)
	}
	if backend.restoreCount != 1 || backend.lastRestored.WallpaperPath != `C:\Pictures\beach.jpg` {
		t.Fatalf("session-end restore = %d calls, %+v", backend.restoreCount, backend.lastRestored)
	}
}

// A restore that fails because the process has no interactive window station
// says nothing about the record: it is not an attempt, however often it
// happens, and the record stays for a process that can restore it.
func TestWallpaper_NoInteractiveDesktopFailureIsNotCounted(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	useWallpaperRecordOwner(t, "S-1-5-21-1-2-3-1001", true)
	recordPath := filepath.Join(stateDir, wallpaperRecordName("S-1-5-21-1-2-3-1001"))
	// Start below the cap but non-zero, so "unchanged" is told apart from
	// "reset" and from "counted".
	const priorAttempts = 2
	writeTestRecord(t, recordPath, WallpaperState{WallpaperPath: `C:\Pictures\beach.jpg`, Suppressed: true, RecoveryAttempts: priorAttempts})

	for i := 0; i < maxWallpaperRecoveryAttempts+2; i++ {
		backend := &noDesktopBackend{}
		mgr := newWallpaperManager(backend)
		if backend.restoreCount != 1 {
			t.Fatalf("start %d: Restore calls = %d, want 1", i, backend.restoreCount)
		}
		// The original is remembered, so a Suppress on this process would
		// keep it rather than capture the black desktop.
		if mgr.pendingRecovery == nil || mgr.pendingRecovery.WallpaperPath != `C:\Pictures\beach.jpg` {
			t.Fatalf("start %d: pendingRecovery = %+v, want the original", i, mgr.pendingRecovery)
		}
	}
	data, err := os.ReadFile(recordPath)
	if err != nil {
		t.Fatalf("record dropped after uncountable failures: %v", err)
	}
	var state WallpaperState
	if err := json.Unmarshal(data, &state); err != nil {
		t.Fatal(err)
	}
	if state.RecoveryAttempts != priorAttempts {
		t.Fatalf("RecoveryAttempts = %d, want the prior %d", state.RecoveryAttempts, priorAttempts)
	}

	ok := &stubWallpaperBackend{}
	_ = newWallpaperManager(ok)
	if ok.restoreCount != 1 || ok.lastRestored.WallpaperPath != `C:\Pictures\beach.jpg` {
		t.Fatalf("helper restore = %d calls, %+v", ok.restoreCount, ok.lastRestored)
	}
	if _, err := os.Stat(recordPath); !os.IsNotExist(err) {
		t.Fatalf("record should be removed after the restore, stat err = %v", err)
	}
}

type noDesktopBackend struct{ restoreCount int }

func (b *noDesktopBackend) GetCurrent() (*WallpaperState, error) {
	return nil, errWallpaperNoInteractiveDesktop
}
func (b *noDesktopBackend) SetSolidBlack() error { return errWallpaperNoInteractiveDesktop }
func (b *noDesktopBackend) Restore(*WallpaperState) error {
	b.restoreCount++
	return fmt.Errorf("SystemParametersInfoW: %w", errWallpaperNoInteractiveDesktop)
}

// Each Windows user's record is their own: one user's helper neither restores
// nor overwrites another user's suppressed wallpaper.
func TestWallpaper_RecordIsPerUser(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	const alice, bob = "S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1002"

	useWallpaperRecordOwner(t, alice, true)
	crashed := newWallpaperManager(&stubWallpaperBackend{current: &WallpaperState{WallpaperPath: `C:\Users\alice\beach.jpg`}})
	if err := crashed.Suppress(); err != nil {
		t.Fatalf("Suppress: %v", err)
	}
	alicePath := filepath.Join(stateDir, wallpaperRecordName(alice))
	if crashed.recoveryPath != alicePath {
		t.Fatalf("recoveryPath = %q, want %q", crashed.recoveryPath, alicePath)
	}

	useWallpaperRecordOwner(t, bob, true)
	bobBackend := &stubWallpaperBackend{current: &WallpaperState{WallpaperPath: `C:\Users\bob\lake.jpg`}}
	bobMgr := newWallpaperManager(bobBackend)
	if bobBackend.restoreCount != 0 {
		t.Fatal("bob's helper restored alice's record")
	}
	if err := bobMgr.Suppress(); err != nil {
		t.Fatalf("Suppress: %v", err)
	}
	if _, err := os.Stat(alicePath); err != nil {
		t.Fatalf("alice's record must survive bob's session: %v", err)
	}

	useWallpaperRecordOwner(t, alice, true)
	aliceBackend := &stubWallpaperBackend{}
	_ = newWallpaperManager(aliceBackend)
	if aliceBackend.restoreCount != 1 || aliceBackend.lastRestored.WallpaperPath != `C:\Users\alice\beach.jpg` {
		t.Fatalf("alice's helper restore = %d calls, %+v", aliceBackend.restoreCount, aliceBackend.lastRestored)
	}
}

// A record written before #13043 has the shared name and no owner. The first
// user's helper adopts and restores it (on a workstation, the user it was
// suppressed for).
func TestWallpaper_LegacyRecordAdoptedByUserHelper(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	legacy := filepath.Join(stateDir, wallpaperRecoveryFile)
	writeTestRecord(t, legacy, WallpaperState{WallpaperPath: `C:\Pictures\beach.jpg`, Suppressed: true, RecoveryAttempts: 2})

	useWallpaperRecordOwner(t, "S-1-5-21-1-2-3-1001", true)
	backend := &stubWallpaperBackend{}
	_ = newWallpaperManager(backend)
	if backend.restoreCount != 1 || backend.lastRestored.WallpaperPath != `C:\Pictures\beach.jpg` {
		t.Fatalf("legacy record restore = %d calls, %+v", backend.restoreCount, backend.lastRestored)
	}
	for _, p := range []string{legacy, filepath.Join(stateDir, wallpaperRecordName("S-1-5-21-1-2-3-1001"))} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s should be gone after the restore, stat err = %v", p, err)
		}
	}
}

// A user's own record wins over a legacy one.
func TestWallpaper_LegacyRecordDoesNotReplaceOwnRecord(t *testing.T) {
	stateDir := t.TempDir()
	useWallpaperStateDir(t, stateDir)
	const owner = "S-1-5-21-1-2-3-1001"
	writeTestRecord(t, filepath.Join(stateDir, wallpaperRecoveryFile), WallpaperState{WallpaperPath: `C:\old.jpg`, Suppressed: true})
	writeTestRecord(t, filepath.Join(stateDir, wallpaperRecordName(owner)), WallpaperState{WallpaperPath: `C:\new.jpg`, Suppressed: true})

	useWallpaperRecordOwner(t, owner, true)
	backend := &stubWallpaperBackend{}
	_ = newWallpaperManager(backend)
	if backend.restoreCount != 1 || backend.lastRestored.WallpaperPath != `C:\new.jpg` {
		t.Fatalf("restore = %d calls, %+v, want the user's own record", backend.restoreCount, backend.lastRestored)
	}
}

// Off Windows nothing changes: no owner, the shared record name, recovery on.
func TestWallpaper_RecordNameWithoutOwnerIsUnchanged(t *testing.T) {
	if got := wallpaperRecordName(""); got != wallpaperRecoveryFile {
		t.Fatalf("wallpaperRecordName(\"\") = %q, want %q", got, wallpaperRecoveryFile)
	}
	if runtime.GOOS != "windows" {
		owner, ok := wallpaperRecordOwner()
		if owner != "" || !ok {
			t.Fatalf("wallpaperRecordOwner() = %q, %v off Windows, want \"\", true", owner, ok)
		}
	}
}
