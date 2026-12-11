//go:build unix

package backup

import (
	"context"
	"os"
	pathpkg "path/filepath"
	"testing"
)

// A nested root whose path runs through a symlink is not reached by the outer
// root's walk (the walk records the link and does not follow it), so it must
// be kept: dropping it would lose every file under it.
func TestRunBackupContext_CoveredRootThroughSymlinkIsKept(t *testing.T) {
	provider := newMockProvider()
	root := t.TempDir()
	elsewhere := t.TempDir()
	if err := os.MkdirAll(pathpkg.Join(elsewhere, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, pathpkg.Join(elsewhere, "sub"), "far.txt", "far")
	link := pathpkg.Join(root, "link")
	if err := os.Symlink(elsewhere, link); err != nil {
		t.Fatal(err)
	}

	mgr := NewBackupManager(BackupConfig{
		Provider:   provider,
		Paths:      []string{root, pathpkg.Join(link, "sub")},
		StagingDir: t.TempDir(),
	})
	job, err := mgr.RunBackupContext(context.Background(), nil)
	if err != nil {
		t.Fatalf("RunBackupContext: %v", err)
	}
	found := false
	for _, f := range job.Snapshot.Files {
		if pathpkg.Base(f.SourcePath) == "far.txt" {
			found = true
		}
	}
	if !found {
		t.Fatalf("the root reached through a symlink was dropped: %+v", job.Snapshot.Files)
	}
}

func TestOuterWalkReaches(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(pathpkg.Join(root, "a", "b"), 0o755); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, pathpkg.Join(root, "a"), "f.txt", "x")
	if err := os.Symlink(pathpkg.Join(root, "a"), pathpkg.Join(root, "ln")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, pathpkg.Join(t.TempDir(), "rootlink")); err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name  string
		outer string
		rel   []string
		want  bool
	}{
		{"plain directories", root, []string{"a", "b"}, true},
		{"a regular file root", root, []string{"a", "f.txt"}, true},
		{"through a symlink", root, []string{"ln", "b"}, false},
		{"the symlink itself", root, []string{"ln"}, false},
		{"a missing path", root, []string{"nope"}, false},
		{"a file in the middle", root, []string{"a", "f.txt", "x"}, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := outerWalkReaches(tt.outer, tt.rel); got != tt.want {
				t.Fatalf("outerWalkReaches(%q, %q) = %v, want %v", tt.outer, tt.rel, got, tt.want)
			}
		})
	}
}
