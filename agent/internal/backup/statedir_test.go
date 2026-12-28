package backup

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// TestTrustedStateDir_CreatesAMissingFolderPrivate runs in Windows CI (ci.yml
// names it): a missing state folder is created, with its missing parents,
// private to its owner (0700 off Windows; SYSTEM, Administrators and the
// agent's account on Windows), and reported as created.
func TestTrustedStateDir_CreatesAMissingFolderPrivate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data", "backup", "hyperv-checkpoints")
	created, err := TrustedStateDir(dir)
	if err != nil || !created {
		t.Fatalf("TrustedStateDir(missing) = %v, %v; want created", created, err)
	}
	fi, err := os.Lstat(dir)
	if err != nil || !fi.IsDir() {
		t.Fatalf("state folder not created: %v %v", fi, err)
	}
	if runtime.GOOS != "windows" {
		if perm := fi.Mode().Perm(); perm != 0o700 {
			t.Fatalf("state folder mode = %o, want 0700", perm)
		}
	}
}

// TestTrustedStateDir_VerifiesAnExistingPrivateFolder runs in Windows CI
// (ci.yml names it): a folder that exists and is private is accepted as it
// is, not created again.
func TestTrustedStateDir_VerifiesAnExistingPrivateFolder(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "hyperv-checkpoints")
	if _, err := TrustedStateDir(dir); err != nil {
		t.Fatalf("first TrustedStateDir: %v", err)
	}
	created, err := TrustedStateDir(dir)
	if err != nil || created {
		t.Fatalf("TrustedStateDir(existing private) = %v, %v; want verified, not created", created, err)
	}
}

// TestTrustedStateDir_RefusesAFileAtTheFolderPath runs in Windows CI (ci.yml
// names it): something that is not a directory at the folder's path is
// refused and left in place.
func TestTrustedStateDir_RefusesAFileAtTheFolderPath(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "hyperv-checkpoints")
	if err := os.WriteFile(dir, []byte("planted"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := TrustedStateDir(dir)
	if !errors.Is(err, ErrUntrustedStateDir) {
		t.Fatalf("TrustedStateDir(file) = %v, want ErrUntrustedStateDir", err)
	}
	var se *StateDirError
	if !errors.As(err, &se) || se.Path != dir || se.Reason == "" {
		t.Fatalf("error %v does not name the folder and a reason", err)
	}
	if b, _ := os.ReadFile(dir); string(b) != "planted" {
		t.Fatalf("the file at the folder path was changed: %q", b)
	}
}

// TestLstatRegularOrMissing runs in Windows CI (ci.yml names it): a missing
// file is (false, nil), a regular file (true, nil), and a directory at the
// path is refused and left in place.
func TestLstatRegularOrMissing(t *testing.T) {
	dir := t.TempDir()
	if exists, err := LstatRegularOrMissing(filepath.Join(dir, "missing.json")); err != nil || exists {
		t.Fatalf("missing = %v, %v; want false, nil", exists, err)
	}
	regular := filepath.Join(dir, "journal.json")
	if err := os.WriteFile(regular, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if exists, err := LstatRegularOrMissing(regular); err != nil || !exists {
		t.Fatalf("regular = %v, %v; want true, nil", exists, err)
	}
	sub := filepath.Join(dir, "journal.json.lock")
	if err := os.Mkdir(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	_, err := LstatRegularOrMissing(sub)
	var se *StateDirError
	if !errors.Is(err, ErrUntrustedStateDir) || !errors.As(err, &se) || se.Path != sub {
		t.Fatalf("directory = %v, want a StateDirError naming it", err)
	}
	if fi, err := os.Lstat(sub); err != nil || !fi.IsDir() {
		t.Fatalf("the directory was removed or replaced: %v %v", fi, err)
	}
}
