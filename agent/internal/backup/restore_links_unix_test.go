//go:build !windows

package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func restoreLinkSnapshot(t *testing.T, provider providers.BackupProvider, cfg RestoreConfig) *RestoreResult {
	t.Helper()
	cfg.SnapshotID = linkSnapshotID
	if cfg.WorkRoot == "" {
		cfg.WorkRoot = t.TempDir()
	}
	res, err := RestoreFromSnapshot(provider, cfg, nil)
	if err != nil {
		t.Fatalf("restore: %v", err)
	}
	return res
}

// rewriteManifest changes the manifest of writeLinkSnapshot.
func rewriteManifest(t *testing.T, provider *providers.LocalProvider, change func(*Snapshot)) {
	t.Helper()
	key, local := path.Join("snapshots", linkSnapshotID, "manifest.json"), filepath.Join(t.TempDir(), "manifest")
	if err := provider.Download(key, local); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(local)
	if err != nil {
		t.Fatal(err)
	}
	var snap Snapshot
	if err := json.Unmarshal(data, &snap); err != nil {
		t.Fatal(err)
	}
	change(&snap)
	if data, err = json.Marshal(snap); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(local, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := provider.Upload(local, key); err != nil {
		t.Fatal(err)
	}
}

func wantRegularFile(t *testing.T, name, content string) {
	t.Helper()
	info, err := os.Lstat(name)
	if err != nil {
		t.Fatalf("content not restored: %v", err)
	}
	if !info.Mode().IsRegular() {
		t.Fatalf("%s is %v, want a regular file", name, info.Mode())
	}
	if data, err := os.ReadFile(name); err != nil || string(data) != content {
		t.Fatalf("%s = %q %v, want %q", name, data, err, content)
	}
}

func wantLink(t *testing.T, name, target string) {
	t.Helper()
	if got, err := os.Readlink(name); err != nil || got != target {
		t.Fatalf("link %s = %q %v, want %q", name, got, err, target)
	}
}

// The fault as a customer meets it: a real backup of a folder plus items
// reached through links inside that folder, restored and verified.
func TestRestoreLinks_BackupOfSelectedLinksRestoresCompletely(t *testing.T) {
	root := t.TempDir()
	createTempFile(t, root, "real.txt", "real")
	conf := filepath.Join(root, "v1", "conf")
	if err := os.MkdirAll(conf, 0o755); err != nil {
		t.Fatal(err)
	}
	createTempFile(t, conf, "app.conf", "conf")
	fileLink, dirLink := filepath.Join(root, "file-link"), filepath.Join(root, "current")
	for link, target := range map[string]string{fileLink: "real.txt", dirLink: "v1", filepath.Join(root, "other"): "real.txt"} {
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}

	provider := privateTestLocalProvider(t, t.TempDir())
	job, err := NewBackupManager(BackupConfig{
		Provider: provider, StagingDir: t.TempDir(),
		Paths: []string{root, fileLink, filepath.Join(dirLink, "conf")},
	}).RunBackupContext(context.Background(), nil)
	if err != nil {
		t.Fatalf("backup: %v", err)
	}
	// The premise: both entries are in the manifest under one path.
	kinds := map[string]int{}
	for _, f := range manifestFiles(t, provider, job.Snapshot.ID) {
		kinds[f.SourcePath+"|"+f.Kind]++
	}
	if kinds[fileLink+"|"] != 1 || kinds[fileLink+"|"+KindSymlink] != 1 || kinds[dirLink+"|"+KindSymlink] != 1 {
		t.Fatalf("manifest entries = %v", kinds)
	}

	target := t.TempDir()
	res, err := RestoreFromSnapshot(provider, RestoreConfig{SnapshotID: job.Snapshot.ID, TargetPath: target}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != "completed" || res.FilesFailed != 0 || len(res.FailedFiles) != 0 {
		t.Fatalf("result = %+v", res)
	}
	wantRegularFile(t, filepath.Join(target, fileLink), "real")
	wantRegularFile(t, filepath.Join(target, dirLink, "conf", "app.conf"), "conf")
	wantLink(t, filepath.Join(target, root, "other"), "real.txt")
	wantLinkNotes(t, res, []string{fileLink}, []string{dirLink})

	v, err := VerifyIntegrity(provider, job.Snapshot.ID)
	if err != nil || v.Status != "passed" || v.FilesFailed != 0 {
		t.Fatalf("verify = %+v %v", v, err)
	}
	tr, err := TestRestore(provider, job.Snapshot.ID, t.TempDir(), nil)
	if err != nil || tr.Status != "passed" || tr.FilesFailed != 0 {
		t.Fatalf("test restore = %+v %v", tr, err)
	}
}

// Every order of the entries gives the same tree and the same counts, one
// download at a time and in parallel (in turn, to keep the test short).
func TestRestoreLinks_OrderOfEntriesDoesNotMatter(t *testing.T) {
	entries := []linkEntry{
		{path: "/data/link.txt", content: "one"},
		{path: "/data/link.txt", link: "real.txt"},
		{path: "/data/cur/sub/a.txt", content: "two"},
		{path: "/data/cur", link: "v1"},
		{path: "/data/cur/sub", link: "elsewhere"}, // a link below a link
	}
	orders := 0
	var permute func(rest, done []linkEntry)
	permute = func(rest, done []linkEntry) {
		if len(rest) > 0 {
			for i := range rest {
				permute(append(slices.Clone(rest[:i]), rest[i+1:]...), append(slices.Clone(done), rest[i]))
			}
			return
		}
		provider := writeLinkSnapshot(t, done, nil)
		workers := 1 + 7*(orders%2)
		orders++
		defer setRestoreConcurrencyForTest(workers)()
		target := t.TempDir()
		res := restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: target})
		if res.Status != "completed" || res.FilesRestored != 2 || res.FilesFailed != 0 {
			t.Fatalf("order %+v, %d workers: result = %+v", done, workers, res)
		}
		wantRegularFile(t, filepath.Join(target, "data/link.txt"), "one")
		wantRegularFile(t, filepath.Join(target, "data/cur/sub/a.txt"), "two")
		wantLinkNotes(t, res, []string{"/data/link.txt"}, []string{"/data/cur", "/data/cur/sub"})
	}
	permute(entries, nil)
}

// Only what the restore itself writes counts: a selection that holds the
// link alone gets the link, one that holds the content gets the content.
func TestRestoreLinks_SelectionDecides(t *testing.T) {
	provider := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/cur", link: "v1"},
		{path: "/data/cur/sub/a.txt", content: "a"},
		{path: "/data/link.txt", content: "one"},
		{path: "/data/link.txt", link: "real.txt"},
		{path: "/data/only", link: "real.txt"},
		{path: "/data/only-one/x.txt", content: "x"},
	}, nil)

	target := t.TempDir()
	res := restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: target, SelectedPaths: []string{"/data/only"}})
	if res.Status != "completed" || res.FilesRestored != 1 || len(res.Warnings) != 0 {
		t.Fatalf("link only: %+v", res)
	}
	wantLink(t, filepath.Join(target, "data/only"), "real.txt")

	target = t.TempDir()
	res = restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: target, SelectedPaths: []string{"/data/cur/sub"}})
	if res.Status != "completed" || res.FilesRestored != 1 || len(res.Warnings) != 0 {
		t.Fatalf("content only: %+v", res)
	}
	wantRegularFile(t, filepath.Join(target, "data/cur/sub/a.txt"), "a")

	target = t.TempDir()
	res = restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: target, SelectedPaths: []string{"/data/link.txt"}})
	if res.Status != "completed" || res.FilesRestored != 1 {
		t.Fatalf("both: %+v", res)
	}
	wantRegularFile(t, filepath.Join(target, "data/link.txt"), "one")
	wantLinkNotes(t, res, []string{"/data/link.txt"}, nil)
}

// A name that merely starts like the link's is not below it, and a link with
// no content stays a link.
func TestRestoreLinks_NeighboursAreNotContent(t *testing.T) {
	provider := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/link", link: "v1"},
		{path: "/data/link2/a.txt", content: "a"},
		{path: "/data/link.txt", content: "b"},
		{path: "/data/twice", link: "v1"},
		{path: "/data/twice", link: "v1"},
	}, nil)
	target := t.TempDir()
	res := restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: target})
	if res.Status != "completed" || res.FilesRestored != 5 || len(res.Warnings) != 0 {
		t.Fatalf("result = %+v", res)
	}
	wantLink(t, filepath.Join(target, "data/link"), "v1")
	wantLink(t, filepath.Join(target, "data/twice"), "v1")
}

// A link below a link needs a real folder above it, in either order.
func TestRestoreLinks_LinkBelowALink(t *testing.T) {
	entries := []linkEntry{{path: "/data/cur", link: "v1"}, {path: "/data/cur/inner", link: "x"}}
	for range 2 {
		target := t.TempDir()
		res := restoreLinkSnapshot(t, writeLinkSnapshot(t, entries, nil), RestoreConfig{TargetPath: target})
		if res.Status != "completed" || res.FilesRestored != 1 || res.FilesFailed != 0 {
			t.Fatalf("result = %+v", res)
		}
		wantLink(t, filepath.Join(target, "data/cur/inner"), "x")
		wantLinkNotes(t, res, nil, []string{"/data/cur"})
		slices.Reverse(entries)
	}
}

// An empty folder below the link is content too, though it is written after
// the links.
func TestRestoreLinks_EmptyFolderBelowALink(t *testing.T) {
	provider := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/cur", link: "v1"},
		{path: "/data/cur/empty"},
	}, nil)
	target := t.TempDir()
	res := restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: target})
	if res.Status != "completed" || res.FilesRestored != 1 || res.FilesFailed != 0 {
		t.Fatalf("result = %+v", res)
	}
	if info, err := os.Lstat(filepath.Join(target, "data/cur/empty")); err != nil || !info.IsDir() {
		t.Fatalf("empty folder = %v %v", info, err)
	}
	wantLinkNotes(t, res, nil, []string{"/data/cur"})
}

// Content that cannot be downloaded is the one failure. The link must not
// take its place: the retry could then never write below it.
func TestRestoreLinks_FailedContentThenRetry(t *testing.T) {
	base := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/cur", link: "v1"},
		{path: "/data/cur/a.txt", content: "a"},
		{path: "/data/link.txt", link: "real.txt"},
		{path: "/data/link.txt", content: "one"},
		{path: "/data/z.txt", content: "z"},
	}, nil)
	gate := newGatedProvider(base)
	gate.fail = func(key string) error {
		if strings.HasSuffix(key, "/1.gz") || strings.HasSuffix(key, "/3.gz") {
			return errors.New("synthetic download failure")
		}
		return nil
	}
	target, work := t.TempDir(), t.TempDir()
	res := restoreLinkSnapshot(t, gate, RestoreConfig{TargetPath: target, WorkRoot: work})
	if res.Status != "partial" || res.FilesRestored != 1 || !slices.Equal(res.FailedFiles, []string{"/data/cur/a.txt", "/data/link.txt"}) {
		t.Fatalf("first run = %+v", res)
	}
	wantLinkNotes(t, res, nil, nil)
	wantUnrestoredNote(t, res, "/data/cur (led to v1)", "/data/link.txt (led to real.txt)")
	for _, name := range []string{"data/cur", "data/link.txt"} {
		if _, err := os.Lstat(filepath.Join(target, name)); !os.IsNotExist(err) {
			t.Fatalf("%s: %v, want nothing there", name, err)
		}
	}
	res = restoreLinkSnapshot(t, base, RestoreConfig{TargetPath: target, WorkRoot: work})
	if res.Status != "completed" || res.FilesRestored != 3 || res.FilesFailed != 0 {
		t.Fatalf("retry = %+v", res)
	}
	wantRegularFile(t, filepath.Join(target, "data/cur/a.txt"), "a")
	wantRegularFile(t, filepath.Join(target, "data/link.txt"), "one")
}

// Stopped at every file, then run again: the same end state each time.
func TestRestoreLinks_ResumeAfterInterruption(t *testing.T) {
	provider := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/cur", link: "v1"},
		{path: "/data/link.txt", link: "real.txt"},
		{path: "/data/cur/a.txt", content: "a"},
		{path: "/data/link.txt", content: "one"},
		{path: "/data/z.txt", content: "z"},
	}, nil)
	for stopAfter := 1; stopAfter <= 3; stopAfter++ {
		target, work := t.TempDir(), t.TempDir()
		cfg := RestoreConfig{SnapshotID: linkSnapshotID, TargetPath: target, WorkRoot: work}
		ctx, cancel := context.WithCancel(context.Background())
		seen := 0
		res, err := RestoreFromSnapshotContext(ctx, provider, cfg, func(phase string, _, total int64, _ string) {
			if total != 3 {
				t.Errorf("progress total = %d, want 3: links left out are not work", total)
			}
			if phase == "restoring" {
				if seen++; seen == stopAfter {
					cancel()
				}
			}
		})
		cancel()
		if err != nil || res.Status != "partial" || res.FilesFailed != 0 {
			t.Fatalf("stopped after %d: %+v %v", stopAfter, res, err)
		}
		res = restoreLinkSnapshot(t, provider, cfg)
		if res.Status != "completed" || res.FilesRestored != 3 || res.FilesFailed != 0 {
			t.Fatalf("resumed after %d: %+v", stopAfter, res)
		}
		wantRegularFile(t, filepath.Join(target, "data/cur/a.txt"), "a")
		wantRegularFile(t, filepath.Join(target, "data/link.txt"), "one")
		wantLinkNotes(t, res, []string{"/data/link.txt"}, []string{"/data/cur"})
	}
}

// The link already stands in the target and points outside it. Content at
// its path replaces the link by name. Content below it is refused. Neither
// is written through the link.
func TestRestoreLinks_NeverWritesThroughAnExistingLink(t *testing.T) {
	outside := t.TempDir()
	createTempFile(t, outside, "file.txt", "untouched")
	provider := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/link.txt", content: "one"},
		{path: "/data/link.txt", link: filepath.Join(outside, "file.txt")},
		{path: "/data/cur/a.txt", content: "a"},
		{path: "/data/cur", link: outside},
	}, nil)
	target := t.TempDir()
	if err := os.Mkdir(filepath.Join(target, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, dest := range map[string]string{"link.txt": filepath.Join(outside, "file.txt"), "cur": outside} {
		if err := os.Symlink(dest, filepath.Join(target, "data", name)); err != nil {
			t.Fatal(err)
		}
	}
	res := restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: target})
	if res.Status != "partial" || !slices.Equal(res.FailedFiles, []string{"/data/cur/a.txt"}) {
		t.Fatalf("result = %+v", res)
	}
	wantRegularFile(t, filepath.Join(target, "data/link.txt"), "one")
	wantRegularFile(t, filepath.Join(outside, "file.txt"), "untouched")
	wantLinkNotes(t, res, []string{"/data/link.txt"}, nil)
	wantUnrestoredNote(t, res, "/data/cur") // no folder was made of it
	if left, err := os.ReadDir(outside); err != nil || len(left) != 1 {
		t.Fatalf("the restore wrote through the link: %v %v", left, err)
	}
}

// Two drives restored into one folder can put a link and unrelated content
// under one name. The content is not what the link stood for, so the link
// that could not be restored stays a reported failure.
func TestRestoreLinks_OtherVolumeIsNotItsContent(t *testing.T) {
	withWindowsVolumeName(t)
	provider := writeLinkSnapshot(t, []linkEntry{
		{path: "C:/data/x", link: "real.txt"},
		{path: "D:/data/x", content: "from D"},
	}, nil)
	res := restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: t.TempDir(), AllowOverwriteOriginals: true})
	if res.Status != "partial" || !slices.Equal(res.FailedFiles, []string{"C:/data/x"}) {
		t.Fatalf("result = %+v", res)
	}
}

// Names that differ only by case are one item where the target volume says
// so, and two where it does not.
func TestRestoreLinks_CaseFollowsTheTargetVolume(t *testing.T) {
	if restoreNameFold == nil { // Linux: still test what the volume answers
		restoreNameFold = foldObjectKey
		t.Cleanup(func() { restoreNameFold = nil })
	}

	probe := t.TempDir()
	createTempFile(t, probe, "case", "")
	_, err := os.Lstat(filepath.Join(probe, "CASE"))
	folds := err == nil
	t.Logf("target ignores case: %v", folds)

	provider := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/Link.txt", link: "real.txt"},
		{path: "/DATA/link.txt", content: "one"},
		{path: "/data/Cur", link: "v1"},
		{path: "/data/cur/a.txt", content: "a"},
		{path: "/data/Empty", link: "v1"},
		{path: "/data/empty/dir"},
	}, nil)
	target := t.TempDir()
	res := restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: target})
	if res.Status != "completed" || res.FilesFailed != 0 {
		t.Fatalf("result = %+v", res)
	}
	wantRegularFile(t, filepath.Join(target, "DATA/link.txt"), "one")
	wantRegularFile(t, filepath.Join(target, "data/cur/a.txt"), "a")
	if folds {
		wantLinkNotes(t, res, []string{"/data/Link.txt"}, []string{"/data/Cur", "/data/Empty"})
		return
	}
	wantLink(t, filepath.Join(target, "data/Link.txt"), "real.txt")
	wantLink(t, filepath.Join(target, "data/Cur"), "v1")
	wantLink(t, filepath.Join(target, "data/Empty"), "v1")
	if len(res.Warnings) != 0 {
		t.Fatalf("warnings = %q", res.Warnings)
	}
}

// A file that failed is not there to compare, so a link spelled in another
// case is restored. The retry then replaces it with the file.
func TestRestoreLinks_FailedContentInOtherCaseThenRetry(t *testing.T) {
	base := writeLinkSnapshot(t, []linkEntry{
		{path: "/data/Link.txt", link: "real.txt"},
		{path: "/data/link.txt", content: "one"},
		{path: "/data/z.txt", content: "z"},
	}, nil)
	gate := newGatedProvider(base)
	gate.fail = func(key string) error {
		if strings.HasSuffix(key, "/1.gz") {
			return errors.New("synthetic download failure")
		}
		return nil
	}
	target, work := t.TempDir(), t.TempDir()
	res := restoreLinkSnapshot(t, gate, RestoreConfig{TargetPath: target, WorkRoot: work})
	if res.Status != "partial" || !slices.Equal(res.FailedFiles, []string{"/data/link.txt"}) {
		t.Fatalf("first run = %+v", res)
	}
	res = restoreLinkSnapshot(t, base, RestoreConfig{TargetPath: target, WorkRoot: work})
	if res.Status != "completed" || res.FilesFailed != 0 {
		t.Fatalf("retry = %+v", res)
	}
	wantRegularFile(t, filepath.Join(target, "data/link.txt"), "one")
}

// A whole-machine rebuild needs every link: the content is restored, and the
// link that gave way to it is a named failure.
func TestRestoreLinks_RebuildFailsOnALinkLeftOut(t *testing.T) {
	for _, entries := range [][]linkEntry{
		{{path: "/lib", link: "usr/lib"}, {path: "/lib/modules/a.ko", content: "a"}},
		{{path: "/lib", link: "usr/lib"}, {path: "/lib/empty"}},
		{{path: "/lib", content: "a"}, {path: "/lib", link: "usr/lib"}},
	} {
		target := t.TempDir()
		res := restoreLinkSnapshot(t, writeLinkSnapshot(t, entries, nil), RestoreConfig{TargetPath: target, EveryLinkRequired: true})
		if res.Status != "partial" || res.FilesRestored != 1 || !slices.Equal(res.FailedFiles, []string{"/lib"}) {
			t.Fatalf("%+v: result = %+v", entries, res)
		}
		if len(res.Warnings) != 1 || !strings.Contains(res.Warnings[0], "could not recreate the link /lib:") {
			t.Fatalf("warnings = %q", res.Warnings)
		}
		if info, err := os.Lstat(filepath.Join(target, "lib")); err != nil || info.Mode()&os.ModeSymlink != 0 {
			t.Fatalf("content = %v %v, want it to stay", info, err)
		}
	}
}

// The notes come first and are not cut with the other warnings.
func TestRestoreLinks_NotesSurviveTheWarningLimit(t *testing.T) {
	entries := []linkEntry{
		{path: "/data/link", content: "x"}, {path: "/data/link", link: "real"},
		{path: "/data/cur/a", content: "x"}, {path: "/data/cur", link: "real"},
	}
	provider := writeLinkSnapshot(t, entries, nil)
	rewriteManifest(t, provider, func(snap *Snapshot) {
		for i := range maxRestoreDetails + 50 {
			f := snap.Files[0]
			f.SourcePath, f.Size = fmt.Sprintf("/data/bad/f%04d", i), 99
			snap.Files = append(snap.Files, f)
		}
	})
	res := restoreLinkSnapshot(t, provider, RestoreConfig{TargetPath: t.TempDir(), SampleFailedFiles: true})
	if res.WarningsOmitted == 0 || len(res.Warnings) > maxRestoreDetails+2 {
		t.Fatalf("%d warnings, %d omitted: the limit was not reached", len(res.Warnings), res.WarningsOmitted)
	}
	wantLinkNotes(t, res, []string{"/data/link"}, []string{"/data/cur"})
	if !strings.Contains(res.Warnings[0], "link(s) not recreated") || !strings.Contains(res.Warnings[1], "link(s) not recreated") {
		t.Fatalf("first warnings = %q", res.Warnings[:2])
	}
}

// Many links share one note.
func TestRestoreLinks_OneNoteForManyLinks(t *testing.T) {
	var entries []linkEntry
	var names []string
	for i := range 40 {
		name := fmt.Sprintf("/data/link-%02d", i)
		names = append(names, name)
		entries = append(entries, linkEntry{path: name, content: "x"}, linkEntry{path: name, link: "real"})
	}
	res := restoreLinkSnapshot(t, writeLinkSnapshot(t, entries, nil), RestoreConfig{TargetPath: t.TempDir(), SampleFailedFiles: true})
	if res.Status != "completed" || res.FilesRestored != 40 || len(res.Warnings) != 1 {
		t.Fatalf("result = %+v", res)
	}
	wantLinkNotes(t, res, names, nil)
	if !strings.Contains(res.Warnings[0], "(+35 more)") {
		t.Fatalf("note = %q", res.Warnings[0])
	}
}
