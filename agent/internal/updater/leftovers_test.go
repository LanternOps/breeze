package updater

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

// #14382: every self-update left its download in the temp folder.
func TestSweepLeftoversRemovesOnlyOldDownloads(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	write := func(name string, age time.Duration) string {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
		return path
	}
	gone := []string{
		write("breeze-agent-dev-123", 2*time.Hour),
		write("breeze-agent-456.pkg", 48*time.Hour),
	}
	kept := []string{
		write("breeze-agent-dev-789", time.Minute), // may still be in use
		write("breeze-agent-789.pkg", time.Minute),
		write("breeze-agent-notes.txt", 48*time.Hour),
		write("somebody-elses.pkg", 48*time.Hour),
		// The package people download from a release.
		write("breeze-agent-darwin-arm64.pkg", 48*time.Hour),
		write("breeze-agent-dev-build", 48*time.Hour),
	}
	folder := filepath.Join(dir, "breeze-agent-dev-111")
	if err := os.Mkdir(folder, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(folder, now.Add(-48*time.Hour), now.Add(-48*time.Hour)); err != nil {
		t.Fatal(err)
	}
	kept = append(kept, folder)

	if runtime.GOOS != "windows" {
		// Its age does not protect it on the second pass below.
		target := write("target", 48*time.Hour)
		link := filepath.Join(dir, "breeze-agent-dev-222")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		kept = append(kept, target, link)
	}

	sweepLeftoversIn(dir, now)
	for _, path := range gone {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Errorf("%s was left behind", filepath.Base(path))
		}
	}
	for _, path := range kept {
		if _, err := os.Lstat(path); err != nil {
			t.Errorf("%s must be kept: %v", filepath.Base(path), err)
		}
	}

	// An hour later the download of the last update goes too; a link and a
	// folder never do.
	sweepLeftoversIn(dir, now.Add(2*time.Hour))
	for _, name := range []string{"breeze-agent-dev-789", "breeze-agent-789.pkg"} {
		if _, err := os.Lstat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Errorf("%s was left behind on the second pass", name)
		}
	}
	for _, path := range kept[2:] {
		if _, err := os.Lstat(path); err != nil {
			t.Errorf("%s must be kept on the second pass: %v", filepath.Base(path), err)
		}
	}
}
