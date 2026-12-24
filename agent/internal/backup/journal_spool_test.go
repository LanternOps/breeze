package backup

import (
	"bytes"
	"errors"
	"go/ast"
	"go/format"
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
			j, resumed, err := openSnapshotJournalAt(testJournalPath(t, path), "corpus", time.Hour)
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
			j, ok, err := openSnapshotJournalAt(testJournalPath(t, path), "corpus", time.Hour)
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

// Forbid bypassing the selector even through a method value, including
// calls in journal.go itself and platform files outside the current build.
func TestProductionPassGuard(t *testing.T) {
	files := token.NewFileSet()
	err := filepath.WalkDir("../..", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		src, err := os.ReadFile(path)
		if err != nil || (!bytes.Contains(src, []byte("openSnapshotJournalAt")) && !bytes.Contains(src, []byte("openSpoolingJournal")) && !bytes.Contains(src, []byte("runWithPass")) && !bytes.Contains(src, []byte("runPassAttempt")) && !bytes.Contains(src, []byte("runStreamingBackup")) && !bytes.Contains(src, []byte("createStreamingSnapshot")) && !bytes.Contains(src, []byte("createSnapshotWithProgress")) && !bytes.Contains(src, []byte("fallbackOnWorkspaceError")) && !bytes.Contains(src, []byte("CreateSnapshot"))) {
			return err
		}
		file, err := parser.ParseFile(files, path, src, 0)
		if err != nil {
			return err
		}
		for _, pos := range forbiddenPassReferences(file, filepath.Base(path)) {
			t.Errorf("%s: production must select the pass once before opening the journal", files.Position(pos))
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
	var bad []token.Pos
	render := func(n ast.Node) string {
		var b bytes.Buffer
		if err := format.Node(&b, token.NewFileSet(), n); err != nil {
			panic(err)
		}
		return b.String()
	}
	for _, decl := range file.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if !ok {
			continue
		}
		id := fn.Name.Name
		switch id {
		case "createSnapshotWithProgress", "createStreamingSnapshot", "CreateSnapshot", "CreateSnapshotContext":
			allowed[fn.Name] = name == "snapshot.go"
		case "runWithPass", "runPassAttempt":
			allowed[fn.Name] = name == "backup.go"
		case "fallbackOnWorkspaceError":
			allowed[fn.Name] = name == "spool_dir.go"
		case "openSpoolingJournal", "openSnapshotJournalAt":
			allowed[fn.Name] = name == "journal.go"
		}
		var boundary token.Pos
		var fallback *ast.BlockStmt
		var override *ast.BlockStmt
		var memory *ast.BlockStmt
		var streaming ast.Stmt
		var assignments int
		inside := func(b *ast.BlockStmt, n ast.Node) bool { return b != nil && n.Pos() > b.Pos() && n.End() < b.End() }
		ast.Inspect(fn.Body, func(n ast.Node) bool {
			switch x := n.(type) {
			case *ast.IfStmt:
				if id == "RunBackupContext" && render(x.Cond) == `os.Getenv("BREEZE_BACKUP_FILE_PASS") == "inmemory"` {
					override = x.Body
				}
				if id == "runPassAttempt" && boundary == 0 && x.Init != nil && render(x.Init) == "fallback = fallbackOnWorkspaceError(selectionErr)" && render(x.Cond) == "fallback" {
					fallback = x.Body
				}
				if id == "runPassAttempt" && render(x.Cond) == "stream == nil" {
					memory = x.Body
					streaming = x.Else
				}
			case *ast.AssignStmt:
				if id == "runWithPass" || id == "runPassAttempt" || id == "RunBackupContext" {
					for _, v := range x.Lhs {
						if render(v) == "stream" || render(v) == "run" {
							assignments++
							isFallback := id == "runPassAttempt" && inside(fallback, x) && boundary == 0 && render(x) == "stream = nil"
							isDefault := id == "RunBackupContext" && render(x) == "run := &streamRun{}"
							if assignments > 1 || !isFallback && !isDefault {
								bad = append(bad, x.Pos())
							}
						}
					}
				}
			case *ast.CallExpr:
				if f, ok := x.Fun.(*ast.Ident); ok {
					switch f.Name {
					case "openRunJournal":
						boundary = x.Pos()
					case "openSnapshotJournalAt":
						allowed[f] = len(x.Args) == 3 && name == "journal.go"
					case "openSpoolingJournal":
						allowed[f] = (id == "openSnapshotJournalAt" || id == "openRunJournal") && name == "journal.go"
					case "fallbackOnWorkspaceError":
						allowed[f] = name == "backup.go" && id == "runPassAttempt" && fallback != nil && boundary == 0
					case "createStreamingSnapshot":
						allowed[f] = name == "backup.go" && id == "runPassAttempt" && streaming != nil && x.Pos() > streaming.Pos() && x.End() < streaming.End()
					case "createSnapshotWithProgress":
						allowed[f] = name == "backup.go" && id == "runPassAttempt" && inside(memory, x) || name == "snapshot.go" && id == "CreateSnapshotContext"
					case "CreateSnapshotContext":
						allowed[f] = name == "snapshot.go" && id == "CreateSnapshot"
					}
				}
				if f, ok := x.Fun.(*ast.SelectorExpr); ok && f.Sel.Name == "runPassAttempt" {
					allowed[f.Sel] = name == "backup.go" && id == "runWithPass" && (render(x) == "m.runPassAttempt(runCtx, excludes, stream, false)" || render(x) == "m.runPassAttempt(runCtx, excludes, retry, true)")
				}
				if f, ok := x.Fun.(*ast.SelectorExpr); ok && f.Sel.Name == "runWithPass" {
					allowed[f.Sel] = name == "backup.go" && id == "RunBackupContext" && (render(x) == "m.runWithPass(ctx, excludes, run)" && assignments == 1 || render(x) == "m.runWithPass(ctx, excludes, nil)" && inside(override, x))
				}
			}
			return true
		})
	}
	ast.Inspect(file, func(node ast.Node) bool {
		if n, ok := node.(*ast.Ident); ok {
			switch n.Name {
			case "CreateSnapshot", "CreateSnapshotContext", "createSnapshotWithProgress", "runStreamingBackup", "createStreamingSnapshot", "runWithPass", "runPassAttempt", "openSpoolingJournal", "openSnapshotJournalAt", "fallbackOnWorkspaceError":
				if !allowed[n] {
					bad = append(bad, n.Pos())
				}
			}
		}
		return true
	})
	return bad
}

func TestProductionPassGuardFixtures(t *testing.T) {
	src, err := os.ReadFile("backup.go")
	if err != nil {
		t.Fatal(err)
	}
	// Each @ marks the exact source position the guard must reject.
	check := func(marked string) {
		t.Helper()
		parts := strings.Split(marked, "@")
		var want []token.Pos
		code := parts[0]
		for _, part := range parts[1:] {
			want = append(want, token.Pos(len(code)+1))
			code += part
		}
		file, err := parser.ParseFile(token.NewFileSet(), "backup.go", code, 0)
		if err != nil {
			t.Fatal(err)
		}
		got := forbiddenPassReferences(file, "backup.go")
		slices.Sort(got)
		if len(want) == 0 {
			t.Fatal("fixture has no marked violation")
		}
		if !slices.Equal(got, want) {
			t.Errorf("guard violations %v, want %v near %.90s", got, want, marked[strings.Index(marked, "@"):])
		}
	}
	for _, mutation := range [][2]string{
		{"var fileCount int", "var fileCount int;@stream=nil"},
		{`os.Getenv("BREEZE_BACKUP_FILE_PASS") == "inmemory" {` + "\n\t\treturn m.runWithPass", "true { return m.@runWithPass"},
		{"m.runWithPass(ctx, excludes, run)", "m.@runWithPass(ctx, excludes, nil)"},
	} {
		if !strings.Contains(string(src), mutation[0]) {
			t.Fatalf("missing mutation target %q", mutation[0])
		}
		check(strings.Replace(string(src), mutation[0], mutation[1], 1))
	}
	for _, stmt := range []string{
		"m.@runPassAttempt(runCtx,excludes,nil,true)", "_ = streamRun{open:@openSpoolingJournal}", "_=m.@runWithPass", "_=(*BackupManager).@runWithPass",
		"m.@runWithPass(ctx, excludes, stream)", "m.@runWithPass(ctx,excludes,nil)", "@openSnapshotJournalAt(path,id,age,spool)",
		"_=@createStreamingSnapshot", "_=@runStreamingBackup", "_=@createSnapshotWithProgress", "_=@CreateSnapshotContext",
		"@stream=nil", "openRunJournal(); if fallback=@fallbackOnWorkspaceError(selectionErr);fallback{@stream=nil}",
	} {
		check("package backup; func runWithPass(){" + stmt + "}")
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
	_, _, err = openJournalFile(testJournalPath(t, path), "corpus", time.Hour, newJournalReplay(d, 1))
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
				j, _, err = openSnapshotJournalAt(testJournalPath(t, name), "corpus", time.Hour)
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

// replayJournal expects the caller to hold the journal lock and supply a
// dedicated private workspace. The returned spool
// owns its directory lock until Close, including when Drain is stopped early.
func replayJournal(path, spoolDir string) (*journalSpool, error) {
	return replayWithBudget(path, spoolDir, extsort.DefaultBudget)
}

func replayWithBudget(path, spoolDir string, budget int) (_ *journalSpool, err error) {
	if _, err := LstatRegularOrMissing(path); err != nil {
		return nil, err
	}
	dir, err := extsort.Open(spoolDir)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, dir.Close())
		}
	}()
	builder := newJournalReplay(dir, budget)
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	r, err := scanJournal(journalPath{root, filepath.Base(path)}, builder.add)
	if err != nil {
		return nil, err
	}
	spool, err := builder.finish(r)
	if err != nil {
		return nil, err
	}
	spool.ownedDir = dir
	return spool, nil
}
