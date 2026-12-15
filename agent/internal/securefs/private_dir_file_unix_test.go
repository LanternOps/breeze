//go:build linux || darwin

package securefs

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateDirFileInfo(t *testing.T) {
	open := func(t *testing.T, path string) *os.File {
		t.Helper()
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = f.Close() })
		return f
	}
	dir := filepath.Join(t.TempDir(), "private")
	if err := EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	info, err := PrivateDirFileInfo(open(t, dir))
	if err != nil {
		t.Fatal(err)
	}
	want, err := PrivateDirInfo(dir)
	if err != nil || !os.SameFile(info, want) {
		t.Fatalf("handle info does not match the path check: %v", err)
	}

	shared := filepath.Join(t.TempDir(), "shared")
	if err := os.Mkdir(shared, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(shared, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := PrivateDirFileInfo(open(t, shared)); err == nil {
		t.Fatal("accepted a directory other accounts can read")
	}

	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := PrivateDirFileInfo(open(t, file)); err == nil {
		t.Fatal("accepted a regular file")
	}
	if _, err := PrivateDirFileInfo(nil); err == nil {
		t.Fatal("accepted a nil handle")
	}
}
