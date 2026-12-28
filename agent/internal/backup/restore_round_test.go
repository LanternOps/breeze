package backup

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestGuardIndexRefusals(t *testing.T) {
	withWindowsPaths(t)
	for _, fault := range []string{"path", "create", "write"} {
		g := newOriginalsGuardFor(`D:\Restore`, styleWindows)
		files := []SnapshotFile{{SourcePath: `C:\docs\x`}, {SourcePath: `D:\Restore\other`}, {SourcePath: `\\?\c:x`}}
		originals := noteAll(g, files, nil)
		group := entrySpool{dir: t.TempDir()}
		if fault == "create" {
			group.dir = filepath.Join(group.dir, "missing")
		}
		group.add(&files[0])
		result := &RestoreResult{}
		open := newRestoreIndex
		if fault == "write" {
			open = func(dir string) (*restoreIndex, error) {
				index, err := newRestoreIndex(dir)
				if err == nil {
					if e := index.f.Close(); e != nil {
						t.Fatal(e)
					}
				}
				return index, err
			}
		}
		err := guardStagedRestore(t.Context(), g, []*entrySpool{&group}, nil, originals, result, nil, open)
		want := "default staging location"
		if fault != "path" {
			want = "free space"
		}
		if err != nil || result.Status != "failed" || result.Code != ResultCodeRestoreOverwriteCheckFailed || !strings.Contains(result.Error, want) {
			t.Errorf("fault %s: %+v %v", fault, result, err)
		}
	}
}
func TestRestoreDetailCounts(t *testing.T) {
	p := newScriptedDownloadProvider(t, "pilot", 0)
	orig := junctionsSupported
	t.Cleanup(func() { junctionsSupported = orig })
	junctionsSupported = false
	snap := Snapshot{ID: "pilot", Junctions: []SnapshotJunction{{SourcePath: "junction"}}}
	for i := range 1050 {
		snap.Files = append(snap.Files, SnapshotFile{SourcePath: fmt.Sprintf("../f%d", i), BackupPath: fmt.Sprintf("missing%d", i)})
	}
	p.manifest, _ = json.Marshal(snap)
	for _, sample := range []bool{false, true} {
		r, e := RestoreFromSnapshot(p, RestoreConfig{AllowOverwriteOriginals: true, SnapshotID: "pilot", TargetPath: t.TempDir(), SampleFailedFiles: sample}, nil)
		if e != nil || r.FilesFailed != 1050 {
			t.Fatalf("%v %v", e, r.FilesFailed)
		}
		if !strings.Contains(strings.Join(r.Warnings[:min(99, len(r.Warnings))], " "), "junction(s) not recreated") {
			t.Error("missing junction warning")
		}
		if sample {
			if r.FailedFilesOmitted != 26 || r.WarningsOmitted != 26 {
				t.Error(r.FailedFilesOmitted, r.WarningsOmitted)
			}
		}
		for _, list := range [][]string{r.FailedFiles, r.Warnings} {
			if sample && strings.Contains(list[len(list)-1], "more not listed") || !sample && len(list) < 1050 {
				t.Errorf("sample=%t length=%d last=%s", sample, len(list), list[len(list)-1])
			}
		}
	}
	v, e := VerifyIntegrity(p, "pilot")
	if e != nil || v.FilesFailed != 1050 || len(v.FailedFiles) != 1024 || v.FailedFilesOmitted != 26 {
		t.Errorf("verify %v %d %d", e, v.FilesFailed, len(v.FailedFiles))
	}
}
func TestRestoreSweepsOnlyScratch(t *testing.T) {
	cfg := RestoreConfig{WorkRoot: t.TempDir(), SnapshotID: "pilot", TargetPath: t.TempDir()}
	root, _, _ := prepareRestoreWorkRoot(cfg.WorkRoot)
	live, release, e := newRestoreScratch(root)
	if e != nil {
		t.Fatal(e)
	}
	defer release()
	orphan, err := os.MkdirTemp(root, "restore-scratch-*")
	if err != nil {
		t.Fatal(err)
	}
	unlock, err := AcquireFileLock(filepath.Join(orphan, "owner"))
	if err != nil {
		t.Fatal(err)
	}
	unlock()
	if err := os.WriteFile(filepath.Join(orphan, "ready"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(orphan, "data"), []byte("sample"), 0600); err != nil {
		t.Fatal(err)
	}
	empty := filepath.Join(root, "staging", "empty")
	if err := os.MkdirAll(empty, 0700); err != nil {
		t.Fatal(err)
	}
	var logs strings.Builder
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(prev)
	cleanupRestoreScratch(cfg.WorkRoot, t.TempDir())
	if _, err := os.Stat(empty); !os.IsNotExist(err) {
		t.Errorf("empty staging parent remains: %v", err)
	}
	for _, field := range []string{filepath.Base(orphan), "bytes=6", "age="} {
		if !strings.Contains(logs.String(), field) {
			t.Errorf("missing %s in %s", field, logs.String())
		}
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("orphan not removed: %v", err)
	}
	if _, err := os.Stat(live); err != nil {
		t.Fatal(err)
	}
	stage := filepath.Join(root, "staging", "prior", "0123456789abcdef")
	order := filepath.Join(root, "restore-order-123")
	for _, d := range []string{stage, order} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	stale := []string{filepath.Join(root, "restore-entries-123"), filepath.Join(root, "restore-index-123"), filepath.Join(stage, "restore-index-123")}
	keep := []string{filepath.Join(stage, resumeJournalFile), filepath.Join(stage, "staged-data")}
	for _, f := range append(stale, keep...) {
		if err := os.WriteFile(f, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	old := time.Now().Add(-10 * 24 * time.Hour)
	for _, f := range append(stale, order) {
		if err := os.Chtimes(f, old, old); err != nil {
			t.Fatal(err)
		}
	}
	_, err = RestoreFromSnapshot(newScriptedDownloadProvider(t, "pilot", 1), cfg, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range append(stale, order) {
		if _, err := os.Stat(f); !os.IsNotExist(err) {
			t.Errorf("left %s", f)
		}
	}
	for _, f := range keep {
		if _, err := os.Stat(f); err != nil {
			t.Error(err)
		}
	}
}
func TestCancelGuardBeforeInstall(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	g := newOriginalsGuard(t.TempDir())
	s := entrySpool{dir: t.TempDir()}
	for i := range 3 * restoreBatch {
		s.add(&SnapshotFile{SourcePath: fmt.Sprint(i)})
	}
	defer s.close()
	calls := 0
	_ = guardStagedRestore(ctx, g, []*entrySpool{&s}, nil, nil, &RestoreResult{}, func(string, string) { calls++; cancel() }, newRestoreIndex)
	if calls != 1 {
		t.Errorf("checked %d batches", calls)
	}
}

func TestStopDuringResumeCompaction(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	tracker := openResumeTracker(dir, "pilot")
	for i := range resumeMemoryPaths + 100 {
		tracker.markCompleted(fmt.Sprint(i), 1)
	}
	tracker.activity = func(string, string) { cancel() }
	tracker.ctx = ctx
	tracker.records = 0
	tracker.close()
	if ctx.Err() == nil {
		t.Fatal("compaction did not start")
	}
	if _, err := os.Stat(tracker.journalPath()); err != nil {
		t.Fatal("journal should survive cancellation", err)
	}
	again := openResumeTracker(dir, "pilot")
	defer again.close()
	if !again.completed("4195") {
		t.Fatal("lost completed file")
	}
}

func TestStopDuringManifestRescan(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	f, err := os.CreateTemp(t.TempDir(), "manifest")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	if _, err := fmt.Fprint(f, `{"files":[`, strings.Repeat(`{"sourcePath":"x"},`, 5000), `{}]}`); err != nil {
		t.Fatal(err)
	}
	m := retainedManifest{file: f}
	n := 0
	err = m.rescanContext(ctx, func(*SnapshotFile) { n++; cancel() })
	if err == nil || n >= 5000 {
		t.Fatalf("processed %d: %v", n, err)
	}
}

func TestStopDuringDirectoryAttributes(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	p, id := setupRestoreTestSnapshotWithSDEntries(t, nil, []SnapshotFile{{SourcePath: "top", Kind: KindDir, WinAttrs: 2}, {SourcePath: "top/sub", Kind: KindDir, WinAttrs: 2}}, nil)
	orig := restoreApplyWinAttrs
	t.Cleanup(func() { restoreApplyWinAttrs = orig })
	calls := 0
	restoreApplyWinAttrs = func(string, uint32) error { calls++; cancel(); return nil }
	r, e := RestoreFromSnapshotContext(ctx, p, RestoreConfig{SnapshotID: id, TargetPath: t.TempDir(), WorkRoot: t.TempDir()}, nil)
	if e != nil || calls != 1 || r.Status != "partial" {
		t.Fatalf("%d calls, %+v %v", calls, r, e)
	}
}

func TestExistingPlaceholderDidNotInheritPermissions(t *testing.T) {
	orig := restoreAppliesSecurityDescriptors
	t.Cleanup(func() { restoreAppliesSecurityDescriptors = orig })
	restoreAppliesSecurityDescriptors = true
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "existing"), 0700); err != nil {
		t.Fatal(err)
	}
	p, id := setupRestoreTestSnapshotWithSDEntries(t, nil, []SnapshotFile{{SourcePath: "existing", Kind: KindDir, Placeholder: true}, {SourcePath: "created", Kind: KindDir}}, []string{"YQ=="})
	r, e := RestoreFromSnapshot(p, RestoreConfig{SnapshotID: id, TargetPath: dir}, nil)
	if e != nil || !strings.Contains(strings.Join(r.Warnings, " "), "1 item inherited permissions from the restore folder") {
		t.Fatalf("%+v %v", r, e)
	}
}

func TestStopDuringDirectorySecurity(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	orig := restoreAppliesSecurityDescriptors
	t.Cleanup(func() { restoreAppliesSecurityDescriptors = orig })
	restoreAppliesSecurityDescriptors = true
	calls := recordingSecurityApplier(t, func() sdApplyCall { cancel(); return sdApplyCall{} })
	entries := []SnapshotFile{{SourcePath: "top", Kind: KindDir, SDIndex: 1}, {SourcePath: "top/sub", Kind: KindDir, SDIndex: 1}}
	p, id := setupRestoreTestSnapshotWithSDEntries(t, nil, entries, []string{"YQ=="})
	r, err := RestoreFromSnapshotContext(ctx, p, RestoreConfig{SnapshotID: id, TargetPath: t.TempDir(), WorkRoot: t.TempDir()}, nil)
	if err != nil || len(*calls) != 1 || r.Status != "partial" {
		t.Fatalf("applied %d, %+v %v", len(*calls), r, err)
	}
}

func TestScratchPublicationAndAge(t *testing.T) {
	root, _, _ := prepareRestoreWorkRoot(t.TempDir())
	pending := filepath.Join(root, "restore-run-100")
	missing := filepath.Join(root, "restore-scratch-101")
	fresh := filepath.Join(root, "restore-index-42")
	for _, p := range []string{pending, missing} {
		if err := os.Mkdir(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range []string{fresh, filepath.Join(pending, "owner")} {
		if err := os.WriteFile(p, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	old := time.Now().Add(-10 * 24 * time.Hour)
	if err := os.Chtimes(missing, old, old); err != nil {
		t.Fatal(err)
	}
	sweepRestoreScratch(root)
	for _, p := range []string{fresh, pending} {
		if _, err := os.Stat(p); err != nil {
			t.Error(err)
		}
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Error("old ownerless folder retained")
	}
}
func TestScratchOwnerLink(t *testing.T) {
	root, _, _ := prepareRestoreWorkRoot(t.TempDir())
	dir, err := os.MkdirTemp(root, "restore-scratch-*")
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(t.TempDir(), "file")
	if err = os.WriteFile(target, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(dir, "ready"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(target, filepath.Join(dir, "owner")); err != nil {
		t.Skip(err)
	}
	sweepRestoreScratch(root)
	if _, err = os.Stat(dir); err != nil {
		t.Error(err)
	}
}

func TestScratchStagingLink(t *testing.T) {
	root, _, err := prepareRestoreWorkRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	stage := filepath.Join(outside, "snapshot", "stage")
	if err = os.MkdirAll(stage, 0700); err != nil {
		t.Fatal(err)
	}
	index := filepath.Join(stage, "restore-index-123")
	if err = os.WriteFile(index, nil, 0600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-10 * 24 * time.Hour)
	if err = os.Chtimes(index, old, old); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "staging")
	if runtime.GOOS == "windows" {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", link, outside).CombinedOutput(); err != nil {
			t.Fatalf("junction: %v %s", err, out)
		}
	} else if err = os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	sweepRestoreScratch(root)
	if _, err = os.Stat(index); err != nil {
		t.Fatal(err)
	}
}

func TestRestoreScratchRemovalWarning(t *testing.T) {
	var messages strings.Builder
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&messages, nil)))
	defer slog.SetDefault(prev)
	// Removing a nonempty directory as a file fails even for a privileged test runner.
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "entry"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	group := entrySpool{f: f}
	group.close()
	if strings.Count(messages.String(), "could not remove temporary restore files") != 1 {
		t.Fatalf("expected one cleanup warning, got %q", messages.String())
	}
}

func TestStagingParentLock(t *testing.T) {
	root, _, err := prepareRestoreWorkRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(root, "staging", "prior")
	if err := os.MkdirAll(parent, 0700); err != nil {
		t.Fatal(err)
	}
	release, err := AcquireFileLock(filepath.Join(root, "staging.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	sweepRestoreScratch(root)
	if _, err := os.Stat(parent); err != nil {
		t.Fatal(err)
	}
	release()
	sweepRestoreScratch(root)
	if _, err := os.Stat(parent); !os.IsNotExist(err) {
		t.Errorf("unused staging parent remains: %v", err)
	}
}

func TestStagingLockLeavesSnapshotNamesAvailable(t *testing.T) {
	root, _, err := prepareRestoreWorkRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cfg := RestoreConfig{SnapshotID: ".parents.lock", TargetPath: t.TempDir()}
	if err := validateSnapshotID(cfg.SnapshotID); err != nil {
		t.Fatal(err)
	}
	stage, err := restoreStagingDir(cfg, root)
	if err != nil {
		t.Fatal(err)
	}
	if err := ensureRestoreStage(t.Context(), root, stage); err != nil {
		t.Fatal(err)
	}
}
