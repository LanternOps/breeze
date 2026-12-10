package agentfile

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// TestOpenRefusesAFolder: a folder at the path is not the agent's file, on
// every platform. It is refused (so callers set it aside), not reported as
// a read failure to retry. On Windows a folder cannot be opened as a file at
// all, so the open fails with an access error that must be told apart.
func TestOpenRefusesAFolder(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	f, _, err := Open(path)
	if f != nil {
		_ = f.Close()
	}
	if !errors.Is(err, ErrRefused) {
		t.Fatalf("Open = %v, want a refusal", err)
	}
}
