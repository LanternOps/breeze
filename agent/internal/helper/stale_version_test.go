package helper

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// #13141: when Assist's install is deleted out from under a running agent
// (an admin removes C:\Program Files\Breeze Helper, or uninstalls it outside
// the agent), the per-session helper_status.yaml files the dead helper wrote
// survive it. InstalledVersion fell back to them without checking the binary
// was still on disk, so the heartbeat kept reporting the old helper version,
// the server never took its bootstrap-install path, and the device waited for
// an offer that never came.

func writeStaleSessionStatus(t *testing.T, baseDir, key, version string) {
	t.Helper()
	dir := filepath.Join(baseDir, "sessions", key)
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "helper_status.yaml"), []byte("version: "+version+"\npid: 1234\n"), 0644); err != nil {
		t.Fatal(err)
	}
}

func TestInstalledVersionEmptyWhenBinaryDeletedDespiteSessionStatus(t *testing.T) {
	tmpDir := t.TempDir()
	writeStaleSessionStatus(t, tmpDir, "100", "0.113.0")
	mgr := newInstallTestManager(t, tmpDir) // binary path does not exist
	mgr.sessions["100"] = newSessionState("100", tmpDir)

	if got := mgr.InstalledVersion(); got != "" {
		t.Fatalf("InstalledVersion() with the binary deleted = %q, want \"\" (the status file outlives the install)", got)
	}
}

func TestInstalledVersionEmptyWhenBinaryDeletedDespiteLegacyStatus(t *testing.T) {
	tmpDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(tmpDir, "helper_status.yaml"), []byte("version: 0.111.1\npid: 5678\n"), 0644); err != nil {
		t.Fatal(err)
	}
	mgr := newInstallTestManager(t, tmpDir)

	if got := mgr.InstalledVersion(); got != "" {
		t.Fatalf("InstalledVersion() with the binary deleted = %q, want \"\" (legacy root status must not resurrect it)", got)
	}
}

// The status-file fallback stays for an install whose binary version cannot
// be read (Linux has no version metadata; #6252 on Windows/macOS).
func TestInstalledVersionStatusFallbackWhenBinaryPresent(t *testing.T) {
	tmpDir := t.TempDir()
	writeStaleSessionStatus(t, tmpDir, "100", "0.113.0")
	mgr := newInstallTestManager(t, tmpDir)
	if err := os.WriteFile(mgr.binaryPath, []byte("bin"), 0755); err != nil {
		t.Fatal(err)
	}
	mgr.sessions["100"] = newSessionState("100", tmpDir)

	if got := mgr.InstalledVersion(); got != "0.113.0" {
		t.Fatalf("InstalledVersion() with the binary present but unversioned = %q, want the status version 0.113.0", got)
	}
}

// The downgrade guard still sees the last known version after a deletion, so
// a replayed older signed release is refused while a reinstall of the same or
// a newer version is not.
func TestDowngradeFloorVersionKeepsStaleVersionWhenBinaryDeleted(t *testing.T) {
	tmpDir := t.TempDir()
	writeStaleSessionStatus(t, tmpDir, "100", "0.113.0")
	mgr := newInstallTestManager(t, tmpDir)
	mgr.sessions["100"] = newSessionState("100", tmpDir)

	if got := mgr.DowngradeFloorVersion(); got != "0.113.0" {
		t.Fatalf("DowngradeFloorVersion() with the binary deleted = %q, want 0.113.0", got)
	}
}

func newReinstallTestManager(t *testing.T, tmpDir string) (*Manager, *int) {
	t.Helper()
	origRemove := removeAutoStartFunc
	origStopLegacy := stopHelperLegacyFunc
	origUninstall := uninstallPackageFunc
	t.Cleanup(func() {
		removeAutoStartFunc = origRemove
		stopHelperLegacyFunc = origStopLegacy
		uninstallPackageFunc = origUninstall
	})
	removeAutoStartFunc = func() error { return nil }
	stopHelperLegacyFunc = func() {}
	// The disabled path runs uninstallLocked; never let a test reach the
	// real package removal on the host running it.
	uninstallPackageFunc = func() error { return nil }
	withInstallRecorder(t)

	mgr := newInstallTestManager(t, tmpDir)
	// A platform that reads the binary's stamped version (Windows, macOS):
	// the fake binary's content is its version.
	mgr.binaryVersionFunc = func(p string) (string, error) {
		b, err := os.ReadFile(p)
		return string(b), err
	}
	downloads := 0
	mgr.downloadFunc = func(version string) (string, error) {
		downloads++
		if err := os.WriteFile(mgr.binaryPath, []byte(version), 0755); err != nil {
			return "", err
		}
		pkg := filepath.Join(t.TempDir(), "verified"+packageExtension())
		return pkg, os.WriteFile(pkg, []byte("VERIFIED"), 0600)
	}
	return mgr, &downloads
}

// End to end through the heartbeat call order: the deleted install is
// reported as absent (no contradiction with awaiting_server_offer), and an
// offer of the very version the stale status names is installed.
func TestDeletedInstallReportsAbsentAndReinstallsSameVersion(t *testing.T) {
	tmpDir := t.TempDir()
	writeStaleSessionStatus(t, tmpDir, "100", "0.116.0")
	mgr, downloads := newReinstallTestManager(t, tmpDir)
	mgr.sessions["100"] = newSessionState("100", tmpDir)

	heartbeatTick(mgr, "")
	if got := mgr.InstallIssue(); got != InstallIssueAwaitingServerOffer {
		t.Fatalf("InstallIssue = %q, want %q", got, InstallIssueAwaitingServerOffer)
	}
	if got := mgr.InstalledVersion(); got != "" {
		t.Fatalf("InstalledVersion() while awaiting an offer = %q, want \"\"", got)
	}

	heartbeatTick(mgr, "0.116.0")
	if *downloads != 1 {
		t.Fatalf("downloads = %d after the server offered 0.116.0, want 1", *downloads)
	}
	if !mgr.IsInstalled() {
		t.Fatal("helper not installed after the offered reinstall")
	}
	if got := mgr.InstallIssue(); got != "" {
		t.Fatalf("InstallIssue after reinstall = %q, want empty", got)
	}
}

// Assist disabled by policy is a distinct state from "deleted": nothing is
// installed, no install issue is reported, and an offer is not acted on.
func TestDisabledWithDeletedInstallIsNotReportedAsMissing(t *testing.T) {
	tmpDir := t.TempDir()
	writeStaleSessionStatus(t, tmpDir, "100", "0.116.0")
	mgr, downloads := newReinstallTestManager(t, tmpDir)
	mgr.sessions["100"] = newSessionState("100", tmpDir)

	for i := 0; i < 3; i++ {
		mgr.CheckUpdate("0.116.0")
		mgr.Apply(&Settings{Enabled: false})
	}
	if *downloads != 0 {
		t.Fatalf("downloads = %d with Assist disabled, want 0", *downloads)
	}
	if got := mgr.InstallIssue(); got != "" {
		t.Fatalf("InstallIssue with Assist disabled = %q, want empty", got)
	}
	if got := mgr.InstalledVersion(); got != "" {
		t.Fatalf("InstalledVersion() with Assist disabled and nothing installed = %q, want \"\"", got)
	}
}

// An install that rewrites the binary in place (Linux O_TRUNC, msiexec
// remove-then-copy) leaves a window where the path is absent. A heartbeat
// read during that window must wait for the install, not report "".
func TestInstalledVersionDoesNotReportAbsentMidInstall(t *testing.T) {
	tmpDir := t.TempDir()
	mgr := newInstallTestManager(t, tmpDir)
	if err := os.WriteFile(mgr.binaryPath, []byte("0.116.0"), 0755); err != nil {
		t.Fatal(err)
	}
	mgr.binaryVersionFunc = func(p string) (string, error) {
		b, err := os.ReadFile(p)
		return string(b), err
	}
	mgr.downloadFunc = func(string) (string, error) {
		pkg := filepath.Join(t.TempDir(), "verified"+packageExtension())
		return pkg, os.WriteFile(pkg, []byte("VERIFIED"), 0600)
	}

	started := make(chan struct{})
	orig := installPackageFunc
	t.Cleanup(func() { installPackageFunc = orig })
	installPackageFunc = func(_, binaryPath, version string) error {
		if err := os.Remove(binaryPath); err != nil {
			return err
		}
		close(started)
		time.Sleep(150 * time.Millisecond) // the window a concurrent read would hit
		return os.WriteFile(binaryPath, []byte(version), 0755)
	}

	got := make(chan string, 1)
	go func() {
		<-started
		got <- mgr.InstalledVersion()
	}()

	mgr.mu.Lock()
	err := mgr.downloadAndInstall("0.117.0")
	mgr.mu.Unlock()
	if err != nil {
		t.Fatalf("downloadAndInstall: %v", err)
	}
	select {
	case v := <-got:
		if v != "0.117.0" {
			t.Fatalf("InstalledVersion() read during the install = %q, want 0.117.0 (never the transient absence)", v)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("InstalledVersion() did not return after the install finished")
	}
}
