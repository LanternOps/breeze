package cmdstore

import (
	"os"
	"path/filepath"
	"testing"
)

func reserveSize(t *testing.T, root string) int64 {
	t.Helper()
	info, err := os.Stat(filepath.Join(root, dirName, reserveName))
	if os.IsNotExist(err) {
		return -1
	}
	must(t, err)
	return info.Size()
}

func TestOpenRestoresAMissingOrShortReserve(t *testing.T) {
	root, c := t.TempDir(), newClocks()
	s, _ := mustOpen(t, root, testAgent, c.options())
	if got := reserveSize(t, root); got != 1<<20 {
		t.Fatalf("reserve = %d bytes, want 1 MiB", got)
	}
	path := filepath.Join(root, dirName, reserveName)
	must(t, os.Truncate(path, 10))
	s, _ = reopen(t, s, root, testAgent, c.options())
	if got := reserveSize(t, root); got != 1<<20 {
		t.Fatalf("short reserve became %d bytes, want 1 MiB", got)
	}
	must(t, os.Remove(path))
	reopen(t, s, root, testAgent, c.options())
	if got := reserveSize(t, root); got != 1<<20 {
		t.Fatalf("missing reserve became %d bytes, want 1 MiB", got)
	}
}
