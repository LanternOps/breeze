//go:build unix

package backup

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// The command result cuts a long warning at its end. The console takes the
// note on skipped reparse points out of the text and shows what is left.
func TestLinkedRootNoteComesBeforeTheReparseNote(t *testing.T) {
	base := t.TempDir()
	settledFile(t, mkdirs(t, filepath.Join(base, "real")), "f", "data")
	other := mkdirs(t, filepath.Join(base, "other"))
	mustKind(t, syscall.Mkfifo(filepath.Join(other, "mount"), 0o600))
	prev := skippedReparsePointFor
	t.Cleanup(func() { skippedReparsePointFor = prev })
	skippedReparsePointFor = func(path string, _ os.FileInfo) (skippedReparsePoint, bool) {
		return skippedReparsePoint{path: path, kind: reparseKindMountPoint}, true
	}
	link := linkTo(t, "real", base, "docs")
	runSelection(t, BackupConfig{Paths: []string{other, link}}, nil, func(t *testing.T, job *BackupJob, _ *Snapshot) {
		if !strings.HasPrefix(job.Warning, "1"+linkedRootNote+leads(t, link)+"; 1 reparse point(s) were not backed up") {
			t.Errorf("warning %q", job.Warning)
		}
	})
}
