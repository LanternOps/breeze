//go:build !windows

package updater

import (
	"os"
	"path/filepath"
	"testing"
)

// TestReplaceBinary_PreservesRootOwnershipWhenPrivileged proves that when
// the updater is actually running as root (a privileged self-update),
// replaceBinary explicitly (re-)asserts root:wheel/root ownership on the
// installed binary rather than trusting whatever creating the file happened
// to leave it as, and does so before the binary goes live. It uses injected geteuidFn/chownBinaryFn seams so this is
// verifiable without real root.
func TestReplaceBinary_PreservesRootOwnershipWhenPrivileged(t *testing.T) {
	stubStagedSignatureCheck(t, func(string) error { return nil })

	prevGeteuid, prevChown := geteuidFn, chownBinaryFn
	t.Cleanup(func() { geteuidFn, chownBinaryFn = prevGeteuid, prevChown })

	geteuidFn = func() int { return 0 }
	tmpDir := t.TempDir()
	binaryPath := filepath.Join(tmpDir, "breeze-agent")
	newBinaryPath := filepath.Join(tmpDir, "new-binary")
	var owned os.FileInfo
	var gotUID, gotGID int
	chownCalled := false
	chownBinaryFn = func(path string, uid, gid int) error {
		chownCalled = true
		gotUID, gotGID = uid, gid
		if live, err := os.ReadFile(binaryPath); err != nil || string(live) != "old" {
			t.Errorf("installed binary = %q, %v while the new one has no owner yet, want the old one", live, err)
		}
		var err error
		owned, err = os.Stat(path)
		return err
	}

	if err := os.WriteFile(binaryPath, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newBinaryPath, []byte("new version"), 0644); err != nil {
		t.Fatal(err)
	}

	u := New(&Config{BinaryPath: binaryPath})
	if err := u.replaceBinary(newBinaryPath); err != nil {
		t.Fatalf("replaceBinary() error = %v, want nil", err)
	}

	if !chownCalled {
		t.Fatal("replaceBinary() did not call chownBinaryFn while running privileged (geteuidFn == 0)")
	}
	installed, err := os.Stat(binaryPath)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(owned, installed) {
		t.Error("the file whose owner was set is not the one that was installed")
	}
	if gotUID != 0 || gotGID != 0 {
		t.Errorf("chown owner = (%d,%d), want (0,0) — root:wheel/root", gotUID, gotGID)
	}
}

// TestReplaceBinary_SkipsChownWhenUnprivileged proves replaceBinary does not
// attempt to chown when not running as root — an unprivileged dev/test
// invocation would otherwise fail with EPERM on every replace.
func TestReplaceBinary_SkipsChownWhenUnprivileged(t *testing.T) {
	stubStagedSignatureCheck(t, func(string) error { return nil })

	prevGeteuid, prevChown := geteuidFn, chownBinaryFn
	t.Cleanup(func() { geteuidFn, chownBinaryFn = prevGeteuid, prevChown })

	geteuidFn = func() int { return 501 }
	chownBinaryFn = func(path string, uid, gid int) error {
		t.Fatalf("chownBinaryFn called while unprivileged (path=%s uid=%d gid=%d)", path, uid, gid)
		return nil
	}

	tmpDir := t.TempDir()
	binaryPath := filepath.Join(tmpDir, "breeze-agent")
	newBinaryPath := filepath.Join(tmpDir, "new-binary")
	if err := os.WriteFile(binaryPath, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newBinaryPath, []byte("new version"), 0644); err != nil {
		t.Fatal(err)
	}

	u := New(&Config{BinaryPath: binaryPath})
	if err := u.replaceBinary(newBinaryPath); err != nil {
		t.Fatalf("replaceBinary() error = %v, want nil", err)
	}
}
