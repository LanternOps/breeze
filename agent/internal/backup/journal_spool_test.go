package backup

import (
	"bytes"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
)

func TestJournalCorpus(t *testing.T) {
	for name, data := range corpusJournals(t, 5) {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "checkpoint")
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			j, resumed, err := openSnapshotJournalAt(path, "corpus", time.Hour)
			if err != nil || !resumed {
				t.Fatal(err)
			}
			defer j.Abandon()
			want := map[string]int{"verified": 2, "rollback": 0, "torn": 0, "after rollback": 1, "replaced": 0}
			if len(j.entries) != 2 || len(j.verifications) != want[name] {
				t.Fatalf("%d entries and %d verifications", len(j.entries), len(j.verifications))
			}
			if !reflect.DeepEqual(j.entries["z"].SourcePath, "shadow") || !slices.Contains([]int64{4, 5}, j.entries["a"].Size) {
				t.Fatal(j.entries)
			}
		})
	}
}

func TestReplayJournal(t *testing.T) {
	for name, data := range corpusJournals(t, 9) {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "journal")
			if err := os.WriteFile(path, data, 0600); err != nil {
				t.Fatal(err)
			}
			dir := filepath.Join(t.TempDir(), "spool")
			if _, err := TrustedStateDir(dir); err != nil {
				t.Fatal(err)
			}
			spool, err := replayJournal(path, dir)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := spool.Close(); err != nil {
					t.Error(err)
				}
			}()
			j, ok, err := openSnapshotJournalAt(path, "corpus", time.Hour)
			if err != nil || !ok {
				t.Fatal(err)
			}
			defer j.Abandon()
			var keys []string
			err = spool.Drain(func(e journalEntryLine) error {
				k := journalEntryKey(e.SnapshotFile)
				keys = append(keys, k)
				v, ok := j.verifications[k]
				if !reflect.DeepEqual(e.SnapshotFile, j.entries[k]) || ok != (e.Verification != nil) || ok && !reflect.DeepEqual(*e.Verification, v) {
					t.Fatal(k)
				}
				return nil
			})
			if err != nil || !slices.Equal(keys, []string{"a", "z"}) {
				t.Fatal(keys, err)
			}
		})
	}
}

func TestAppendOnly(t *testing.T) {
	p := filepath.Join(t.TempDir(), "journal")
	j, _, err := openAppendOnlyForTest(t, p, "corpus", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if err := j.Record(SnapshotFile{SourcePath: "a", Size: 3}); err != nil {
		t.Fatal(err)
	}
	j.Abandon()
	r, err := readJournal(p)
	if err != nil || r.entries["a"].Size != 3 || len(j.entries) != 0 {
		t.Fatal(err)
	}
}

func TestReplayDamagedRun(t *testing.T) {
	path := filepath.Join(t.TempDir(), "checkpoint")
	if err := os.WriteFile(path, corpusJournals(t, 3)["after rollback"], 0600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "spool")
	if _, err := TrustedStateDir(dir); err != nil {
		t.Fatal(err)
	}
	spool, err := replayWithBudget(path, dir, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := spool.Close(); err != nil {
			t.Error(err)
		}
	}()
	var keys []string
	if err := spool.Drain(func(e journalEntryLine) error {
		k := journalEntryKey(e.SnapshotFile)
		if (k == "a") != (e.Verification != nil) {
			t.Fatal(k)
		}
		keys = append(keys, k)
		return nil
	}); err != nil || !slices.Equal(keys, []string{"a", "z"}) {
		t.Fatal(keys, err)
	}
	runs, err := filepath.Glob(filepath.Join(dir, ".breeze-run-*"))
	if err != nil || len(runs) != 2 {
		t.Fatal(runs, err)
	}
	if err := os.Truncate(runs[0], 0); err != nil {
		t.Fatal(err)
	}
	if err := spool.Drain(func(journalEntryLine) error { return nil }); err == nil {
		t.Fatal("lost entry treated as unjournaled")
	}
}

// Until H2, forbid even an indirect mode argument in production, including
// calls in journal.go itself and platform files outside the current build.
func TestNoProductionAppendOnly(t *testing.T) {
	files := token.NewFileSet()
	err := filepath.WalkDir("../..", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		src, err := os.ReadFile(path)
		if err != nil || (!bytes.Contains(src, []byte("openSnapshotJournalAt")) && !bytes.Contains(src, []byte("openSpoolingJournal")) && !bytes.Contains(src, []byte("runWithPass")) && !bytes.Contains(src, []byte("runStreamingBackup")) && !bytes.Contains(src, []byte("createStreamingSnapshot"))) {
			return err
		}
		file, err := parser.ParseFile(files, path, src, 0)
		if err != nil {
			return err
		}
		for _, pos := range forbiddenPassReferences(file, filepath.Base(path)) {
			t.Errorf("%s: production must use the original pass", files.Position(pos))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Allow specific identifier occurrences, so taking a function or method
// value cannot bypass the checks on direct calls.
func forbiddenPassReferences(file *ast.File, name string) []token.Pos {
	allowed := make(map[*ast.Ident]bool)
	var modeEntry *ast.FuncDecl
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok {
			continue
		}
		switch fn.Name.Name {
		case "createStreamingSnapshot":
			allowed[fn.Name] = name == "snapshot.go"
		case "runWithPass":
			allowed[fn.Name] = name == "backup.go"
		case "openSpoolingJournal":
			allowed[fn.Name] = name == "journal.go"
		case "openSnapshotJournalAt":
			if name == "journal.go" {
				modeEntry = fn
				allowed[fn.Name] = true
			}
		}
	}
	var bad []token.Pos
	ast.Inspect(file, func(node ast.Node) bool {
		switch n := node.(type) {
		case *ast.CallExpr:
			switch f := n.Fun.(type) {
			case *ast.SelectorExpr:
				if f.Sel.Name == "runWithPass" && len(n.Args) == 3 {
					mode, ok := n.Args[2].(*ast.Ident)
					allowed[f.Sel] = ok && mode.Name == "nil"
				}
			case *ast.Ident:
				switch f.Name {
				case "openSpoolingJournal":
					allowed[f] = modeEntry != nil && n.Pos() > modeEntry.Pos() && n.End() < modeEntry.End()
				case "openSnapshotJournalAt":
					allowed[f] = len(n.Args) == 3
				}
			}
		case *ast.Ident:
			switch n.Name {
			case "runStreamingBackup", "createStreamingSnapshot", "runWithPass", "openSpoolingJournal", "openSnapshotJournalAt":
				if !allowed[n] {
					bad = append(bad, n.Pos())
				}
			}
		}
		return true
	})
	return bad
}

func TestNoProductionAppendOnlyFixtures(t *testing.T) {
	for _, expr := range []string{
		"streamRun{open: openSpoolingJournal}", "m.runWithPass", "(*BackupManager).runWithPass",
		"m.runWithPass(ctx, excludes, stream)", "openSnapshotJournalAt(path, id, age, spool)",
		"createStreamingSnapshot", "runStreamingBackup",
	} {
		file, err := parser.ParseFile(token.NewFileSet(), "bad.go", "package backup; var x = "+expr, 0)
		if err != nil {
			t.Fatal(err)
		}
		if len(forbiddenPassReferences(file, "bad.go")) != 1 {
			t.Errorf("guard missed %s", expr)
		}
	}
}

func TestReplayLastWinsAfterCompaction(t *testing.T) {
	path := filepath.Join(t.TempDir(), "journal")
	func() {
		j, _, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		defer j.Abandon()
		// Put the last update in the unmerged half. A different key triggers compaction.
		for i := range extsort.MaxRuns {
			if err := j.Record(SnapshotFile{SourcePath: "same", Size: int64(i + 1)}); err != nil {
				t.Fatal(err)
			}
		}
		if err := j.Record(SnapshotFile{SourcePath: "trigger"}); err != nil {
			t.Fatal(err)
		}
	}()
	dir := filepath.Join(t.TempDir(), "spool")
	if _, err := TrustedStateDir(dir); err != nil {
		t.Fatal(err)
	}
	spool, err := replayWithBudget(path, dir, 1)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := spool.Close(); err != nil {
			t.Error(err)
		}
	}()
	var got []int64
	err = spool.Drain(func(e journalEntryLine) error {
		if journalEntryKey(e.SnapshotFile) == "same" {
			got = append(got, e.Size)
		}
		return nil
	})
	if err != nil || len(got) != 1 || got[0] != extsort.MaxRuns {
		t.Fatalf("got sizes %v, want only %d, err %v", got, extsort.MaxRuns, err)
	}
}

// Crash between starting the replacement PUT and recording its receipt.
// A previous "ok" must not vouch for whatever the interrupted PUT left.
func TestAppendOnlyOverwriteCrash(t *testing.T) {
	for _, failWrite := range []bool{false, true} {
		t.Run(map[bool]string{false: "retracted", true: "poisoned"}[failWrite], func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "journal")
			j, _, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			entry := SnapshotFile{SourcePath: "shadow", OriginalPath: "live", Size: 7, BackupPath: "object"}
			if err := j.Record(entry); err != nil {
				t.Fatal(err)
			}
			if err := j.recordDigestUpload(entry, "A", "digest"); err != nil {
				t.Fatal(err)
			}
			if err := j.recordVerification(entry, journalVerification{StoredObjectCheck: storedCheckOK, VerifiedAt: time.Now(), BaseGeneration: j.baseGeneration()}); err != nil {
				t.Fatal(err)
			}
			j.Abandon()
			if len(j.entries)+len(j.verifications) != 0 {
				t.Error("append-only retained per-file maps")
			}
			j, resumed, err := openAppendOnlyForTest(t, path, "corpus", time.Hour)
			if err != nil || !resumed {
				t.Fatal("resume", err)
			}
			if j.ResumedBytes() != 7 {
				t.Errorf("last line should count once, got %d", j.ResumedBytes())
			}
			var joined journalEntryLine
			if err := j.replay.Drain(func(line journalEntryLine) error { joined = line; return nil }); err != nil || joined.Verification == nil {
				t.Fatal("missing verification before overwrite", err)
			}
			if failWrite {
				j.Abandon()
				j.file = nil
			}
			if failWrite {
				j.clearVerification("live")
			} else {
				j.clearVerification("live", joined)
			}
			if err := os.WriteFile(filepath.Join(dir, entry.BackupPath), []byte("partial"), 0600); err != nil {
				t.Fatal(err)
			}
			if !failWrite {
				j.Abandon()
			}
			if failWrite {
				if info, err := os.Stat(path); err != nil || info.Size() != 0 {
					t.Fatalf("failed retraction left a trusted journal: %v %v", info, err)
				}
				return
			}
			spoolDir := filepath.Join(dir, "inspect")
			if _, err := TrustedStateDir(spoolDir); err != nil {
				t.Fatal(err)
			}
			s, err := replayJournal(path, spoolDir)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := s.Close(); err != nil {
					t.Error(err)
				}
			}()
			n := 0
			if err := s.Drain(func(line journalEntryLine) error {
				n++
				if line.Verification != nil || !reflect.DeepEqual(line.SnapshotFile, entry) {
					t.Errorf("crash replay returned %+v", line)
				}
				return nil
			}); err != nil || n != 1 {
				t.Fatal(n, err)
			}
		})
	}
}

func TestJournalSpoolFailurePreservesInput(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "journal")
	data := corpusJournals(t, 3)["verified"]
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	free := func(string) (uint64, uint64, error) { return 0, 1 << 32, nil }
	workspace, err := openWalkSpool(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := workspace.Close(); err != nil {
			t.Error(err)
		}
	}()
	d, err := extsort.OpenWithFreeSpace(workspace.path, free)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := d.Close(); err != nil {
			t.Error(err)
		}
	}()
	_, _, err = openJournalFile(path, "corpus", time.Hour, newJournalReplay(d, 1))
	if !errors.Is(err, extsort.ErrDiskFull) {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatal("replay error discarded journal", err)
	}
}

func TestManifestIndexConfirmation(t *testing.T) {
	initial := corpusJournals(t, 42)["verified"]
	files := []SnapshotFile{
		{SourcePath: "shadow", OriginalPath: "z", BackupPath: "snapshots/42/files/z"},
		{SourcePath: "a", BackupPath: "snapshots/42/files/a"},
		{SourcePath: "ref", BackupPath: "snapshots/1/files/ref"},
		{SourcePath: "dir", Kind: "dir"},
	}
	files = append(files, files[0])
	snapshot := &Snapshot{ID: "42", Files: files}
	var buf bytes.Buffer
	sink, err := newManifestSink(&buf, snapshot)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		if err := sink.Append(f); err != nil {
			t.Fatal(err)
		}
	}
	if err := sink.Finish(snapshot); err != nil {
		t.Fatal(err)
	}
	index := sink.index(bytes.NewReader(buf.Bytes()), true)
	var wantErr string
	var wantJournal []byte
	for _, stream := range []bool{false, true} {
		name := filepath.Join(t.TempDir(), "journal")
		synctest.Test(t, func(t *testing.T) {
			if err := os.WriteFile(name, initial, 0600); err != nil {
				t.Fatal(err)
			}
			var j *snapshotJournal
			var err error
			if stream {
				j, _, err = openAppendOnlyForTest(t, name, "corpus", time.Hour)
			} else {
				j, _, err = openSnapshotJournalAt(name, "corpus", time.Hour)
			}
			if err != nil {
				t.Fatal(err)
			}
			defer j.Abandon()
			p := newMockProvider()
			for _, entry := range files[:2] {
				if err := j.Record(entry); err != nil {
					t.Fatal(err)
				}
				p.files[entry.BackupPath] = []byte("present")
			}
			v := newResumeVerifier(j, p, "42")
			v.reliedOnCachedStored = true
			if stream {
				if err := v.confirmManifestIndex(p, snapshot.ID, index); err != nil {
					t.Fatal(err)
				}
				bad := index
				bad.length--
				if err := v.confirmManifestIndex(p, snapshot.ID, bad); err == nil {
					t.Fatal("accepted truncated array")
				}
				bad = index
				bad.count++
				if err := v.confirmManifestIndex(p, snapshot.ID, bad); err == nil {
					t.Fatal("accepted incorrect index count")
				}
				failed := &failingLister{err: errors.New("cannot list")}
				if err := v.confirmManifestIndex(failed, snapshot.ID, index); !errors.Is(err, failed.err) {
					t.Fatalf("listing error lost: %v", err)
				}
				clear(p.files)
				err = v.confirmManifestIndex(p, snapshot.ID, index)
			} else {
				clear(p.files)
				err = v.confirmStoredBeforePublish(p, snapshot)
			}
			if err == nil || !strings.Contains(err.Error(), "3 objects") || !strings.Contains(err.Error(), "first: "+files[0].BackupPath) {
				t.Fatal(err)
			}
			data, readErr := os.ReadFile(name)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if !stream {
				wantErr, wantJournal = err.Error(), data
			} else if wantErr != err.Error() || !bytes.Equal(wantJournal, data) {
				t.Fatal("manifest index changed the missing verdict or journal bytes")
			}
		})
	}
}

func TestJoinNoGoroutines(t *testing.T) {
	fset := token.NewFileSet()
	for _, path := range []string{"stream_pass.go", "decision_spool.go"} {
		f, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(f, func(n ast.Node) bool {
			if g, ok := n.(*ast.GoStmt); ok {
				t.Errorf("%v: join must be single threaded", fset.Position(g.Pos()))
			}
			return true
		})
	}
}
