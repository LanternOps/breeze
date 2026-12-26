//go:build windows

package backup

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// A backup through a junction and through a file link, each selected in
// another case than the disk has, comes back complete on NTFS: the content
// stands where the links were, and a junction without content is recreated.
func TestRestoreLinks_ContentBehindLinksOnWindows(t *testing.T) {
	root := t.TempDir()
	conf := filepath.Join(root, "v1", "conf")
	if err := os.MkdirAll(conf, 0o755); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, conf, "app.conf", "conf")
	createTempFile(t, root, "real.txt", "real")
	makeJunction(t, filepath.Join(root, "Current"), filepath.Join(root, "v1"))
	makeJunction(t, filepath.Join(root, "Plain"), filepath.Join(root, "v1"))
	fileLink := filepath.Join(root, "File Link.txt")
	if err := os.Symlink(filepath.Join(root, "real.txt"), fileLink); err != nil {
		t.Skipf("cannot create symlink on this host: %v", err)
	}

	provider := privateTestLocalProvider(t, t.TempDir())
	job, err := NewBackupManager(BackupConfig{
		Provider: provider, StagingDir: t.TempDir(),
		Paths: []string{root, strings.ToUpper(fileLink), strings.ToUpper(filepath.Join(root, "Current", "conf"))},
	}).RunBackupContext(context.Background(), nil)
	if err != nil {
		t.Fatalf("backup: %v", err)
	}
	if job.Snapshot == nil || len(job.Snapshot.Junctions) != 2 {
		t.Fatalf("snapshot = %+v", job.Snapshot)
	}

	target := t.TempDir()
	res, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: job.Snapshot.ID, TargetPath: target}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != "completed" || res.FilesFailed != 0 {
		t.Fatalf("result = %+v", res)
	}
	wantLinkNotes(t, res, []string{"File Link.txt"}, []string{"Current"})
	under := func(p string) string { return filepath.Join(target, stripVolumeAndLeadingSeparators(p)) }
	if info, err := os.Lstat(under(fileLink)); err != nil || !info.Mode().IsRegular() {
		t.Fatalf("file behind the link = %v %v, want a regular file", info, err)
	}
	if info, err := os.Lstat(under(filepath.Join(root, "Current"))); err != nil || !info.IsDir() {
		t.Fatalf("folder behind the junction = %v %v, want a real folder", info, err)
	}
	if data, err := os.ReadFile(under(filepath.Join(root, "Current", "conf", "app.conf"))); err != nil || string(data) != "conf" {
		t.Fatalf("content behind the junction = %q %v", data, err)
	}
	plain := under(filepath.Join(root, "Plain"))
	info, err := os.Lstat(plain)
	if err != nil {
		t.Fatal(err)
	}
	if sp, ok := platformSkippedReparsePoint(plain, info); !ok || sp.kind != reparseKindJunction {
		t.Fatalf("junction without content = %+v, want it recreated", sp)
	}
}

// A junction that already stands in the target and points outside it is
// never written through.
func TestRestoreLinks_NeverWritesThroughAnExistingJunctionOnWindows(t *testing.T) {
	provider := writeLinkSnapshot(t, []linkEntry{{path: `C:\data\cur\a.txt`, content: "a"}},
		[]SnapshotJunction{{SourcePath: `C:\data\cur`, Target: `C:\data\v1`}})
	target, outside := t.TempDir(), t.TempDir()
	if err := os.Mkdir(filepath.Join(target, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	makeJunction(t, filepath.Join(target, "data", "cur"), outside)
	res, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: linkSnapshotID, TargetPath: target}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != "failed" || !slices.Equal(res.FailedFiles, []string{`C:\data\cur\a.txt`}) {
		t.Fatalf("result = %+v", res)
	}
	if left, err := os.ReadDir(outside); err != nil || len(left) != 0 {
		t.Fatalf("the restore wrote through the junction: %v %v", left, err)
	}
}
