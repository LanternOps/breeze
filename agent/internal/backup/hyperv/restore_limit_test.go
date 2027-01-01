package hyperv

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/securefs"
)

// An object in a local store that unpacks to more than its entry says fails
// its file, unless the file was changing during the backup.
func TestRestoreManifestFiles_LocalObjectLargerThanItsEntry(t *testing.T) {
	base := t.TempDir()
	if err := securefs.EnsurePrivateDir(base); err != nil {
		t.Fatal(err)
	}
	store := providers.NewLocalProvider(base)
	src := filepath.Join(t.TempDir(), "src")
	if err := os.WriteFile(src, []byte("far too much"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := store.Upload(src, "k.gz"); err != nil {
		t.Fatal(err)
	}
	plain := vssEntry(1, `C:\a\plain.txt`, "k.gz", []byte("far"))
	changing := vssEntry(1, `C:\a\changing.txt`, "k.gz", []byte("far"))
	changing.Volatile = true
	root := t.TempDir()
	tally := restoreManifestFiles(context.Background(), []vmRestoreManifFile{plain, changing}, store, root, t.TempDir(), nil)
	if tally.Restored != 1 || tally.Failed != 1 || !strings.Contains(strings.Join(tally.Warnings, "\n"), "size differs from the manifest") {
		t.Fatalf("%+v", tally)
	}
	if got, err := os.ReadFile(filepath.Join(root, "a", "changing.txt")); err != nil || string(got) != "far too much" {
		t.Fatalf("%q %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(root, "a", "plain.txt")); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}
