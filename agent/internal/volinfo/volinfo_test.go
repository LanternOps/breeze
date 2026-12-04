package volinfo

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNearestExistingDir_WalksUpToExistingAncestor(t *testing.T) {
	tmp := t.TempDir()
	got, err := NearestExistingDir(filepath.Join(tmp, "a", "b", "c"))
	if err != nil {
		t.Fatalf("NearestExistingDir: %v", err)
	}
	if got != tmp {
		t.Fatalf("NearestExistingDir = %q, want %q", got, tmp)
	}
}

func TestNearestExistingDir_SkipsAFileComponent(t *testing.T) {
	tmp := t.TempDir()
	file := filepath.Join(tmp, "f")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := NearestExistingDir(filepath.Join(file, "child"))
	if err != nil {
		t.Fatalf("NearestExistingDir: %v", err)
	}
	if got != tmp {
		t.Fatalf("NearestExistingDir = %q, want %q (a regular file is not a directory)", got, tmp)
	}
}

func TestSpace_ReadsTheNearestExistingAncestor(t *testing.T) {
	tmp := t.TempDir()
	info, err := Space(filepath.Join(tmp, "missing", "x"))
	if err != nil {
		t.Fatalf("Space: %v", err)
	}
	if info.Free <= 0 || info.Total < info.Free || info.Root == "" {
		t.Fatalf("Space = %+v, want Free > 0, Total >= Free, Root set", info)
	}
}
