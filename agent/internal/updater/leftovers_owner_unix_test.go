//go:build !windows

package updater

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLeftoverOwnerIsTheAgentsUser(t *testing.T) {
	path := filepath.Join(t.TempDir(), "breeze-agent-dev-1")
	if err := os.WriteFile(path, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !ownFile(path, info) {
		t.Error("a file of the agent's own user was refused")
	}
	if ownedByUID(info, os.Geteuid()+1) {
		t.Error("a file of another user was accepted")
	}
}
