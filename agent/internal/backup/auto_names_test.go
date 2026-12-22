package backup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func windowsSelection(t *testing.T, roots ...string) *autoSelection {
	t.Helper()
	a := &autoSelection{ctx: t.Context()}
	a.setWindowsRoots(roots, func(p string) string {
		if len(p) >= 2 && p[1] == ':' {
			return p[:2]
		}
		if strings.HasPrefix(p, `\\?\`) && len(p) >= 6 && p[5] == ':' {
			return p[:6]
		}
		return ""
	})
	return a
}

func TestAutoNameRootIdentity(t *testing.T) {
	// Two different file IDs even on a case-insensitive host.
	first, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := windowsSelection(t, "Data")
	a.stat = func(p string) (os.FileInfo, error) {
		if p == "Data" {
			return first, nil
		}
		return second, nil
	}
	name := filepath.Join("DATA", "file")
	if got := a.liveKey(name); got != name {
		t.Fatalf("distinct folders joined: %q", got)
	}

	root := filepath.Join("U", "R1", "c")
	old := filepath.Join("U", "r1", "c", "e25")
	a = windowsSelection(t, "U", root)
	a.stat = func(string) (os.FileInfo, error) { return first, nil }
	c := newSeedCheckpoint(testSpool(t), 64, []string{"U", root}, []string{"c"})
	defer closeDecisionTest(t, c.entries)
	if got := a.liveKey(old); got != filepath.Join(root, "e25") || c.excluded(got, "") {
		t.Fatalf("lost selected child %q", got)
	}
}

// A selected link whose target is gone is still one link under both
// spellings, so that its old entry does not stay beside the link itself.
func TestAutoNameLinkWithoutTarget(t *testing.T) {
	dir := t.TempDir()
	root, old := filepath.Join(dir, "single"), filepath.Join(dir, "SINGLE")
	if err := os.Symlink(filepath.Join(dir, "gone"), root); err != nil {
		t.Skipf("cannot create link: %v", err)
	}
	a := windowsSelection(t, root)
	if _, err := os.Lstat(old); err != nil {
		// Where case matters, a second name of the same link stands in. Until
		// it exists there is no answer.
		if got := a.liveKey(old); got != old || !a.unanswered {
			t.Errorf("missing spelling joined: %q", got)
		}
		if err := os.Link(root, old); err != nil {
			t.Skipf("cannot link a link: %v", err)
		}
		a = windowsSelection(t, root)
	}
	if got := a.liveKey(old); got != root || a.unanswered {
		t.Errorf("key %q, unanswered %t", got, a.unanswered)
	}
	// Another failure says nothing about the link.
	a = windowsSelection(t, root)
	a.stat = func(string) (os.FileInfo, error) { return nil, os.ErrDeadlineExceeded }
	if got := a.liveKey(old); got != old || !a.unanswered {
		t.Errorf("key %q after a failed lookup, unanswered %t", got, a.unanswered)
	}
}

func TestAutoNameUnavailable(t *testing.T) {
	for _, cancelled := range []bool{false, true} {
		t.Run(fmt.Sprintf("cancel=%t", cancelled), func(t *testing.T) {
			a := windowsSelection(t, "Data")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			a.ctx = ctx
			info, err := os.Stat(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			calls := 0
			a.stat = func(p string) (os.FileInfo, error) {
				calls++
				if cancelled {
					cancel()
					return info, nil
				}
				return nil, os.ErrNotExist
			}
			for i := range 100 {
				name := filepath.Join("DATA", fmt.Sprint(i))
				if got := a.liveKey(name); got != name {
					t.Fatalf("unexpected rename %q", got)
				}
			}
			if calls != 1 {
				t.Fatalf("stat calls %d", calls)
			}
		})
	}
}

func TestAutoNameMixedDrives(t *testing.T) {
	for _, shadow := range []bool{false, true} {
		for _, letter := range []string{"C:", "c:"} {
			t.Run(fmt.Sprintf("shadow=%t/base=%s", shadow, letter[:1]), func(t *testing.T) {
				dir := testSpool(t)
				roots := []string{"C:/Users", "c:/Data", "D:/Other"}
				a := windowsSelection(t, roots...)
				info, err := os.Stat(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				a.stat = func(string) (os.FileInfo, error) { return info, nil }
				builder := baseSpoolOptions{auto: a, dir: dir, checkpoint: true, ordinaryOrder: true, budget: 64}.builder()
				walk := newWalkSink(dir, 64)
				defer closeDecisionTest(t, walk.sorted)
				for i, root := range roots {
					live := filepath.Join(root, "f")
					prior := live
					if i == 1 {
						prior = letter + live[2:]
						if shadow {
							live = "C:" + live[2:]
						}
					}
					f := backupFile{sourcePath: live, snapshotPath: fmt.Sprintf("path_%d/f", i), size: 1, modTime: info.ModTime()}
					if shadow {
						f.sourcePath, f.originalPath = "shadow"+live[2:], live
					}
					if err := walk.add(f); err != nil {
						t.Fatal(err)
					}
					builder.keep(&SnapshotFile{SourcePath: prior, BackupPath: fmt.Sprintf("obj%d", i), Size: 1, ModTime: info.ModTime()})
				}
				base, _, err := builder.finish(&Snapshot{ID: "base"}, "", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer closeDecisionTest(t, base)
				pass := streamPass{dir: dir, budget: 64, id: "new", provider: newMockProvider()}
				s, err := pass.join(t.Context(), walk, base)
				if err != nil {
					t.Fatal(err)
				}
				defer closeDecisionTest(t, s)
				n := 0
				if err := s.emit(t.Context(), func(d fileDecision) error {
					if d.kind != slotReference || d.base.BackupPath != fmt.Sprintf("obj%d", n) {
						t.Errorf("expected reference for %q", journalLookupKey(d.file))
					}
					n++
					return nil
				}); err != nil || n != 3 {
					t.Fatalf("entries %d: %v", n, err)
				}
				if err := base.Drain(func(f SnapshotFile) error {
					if f.BackupPath == "obj1" && !strings.HasPrefix(f.SourcePath, letter) {
						t.Errorf("changed stored path %q", f.SourcePath)
					}
					return nil
				}); err != nil {
					t.Fatal(err)
				}
			})
		}
	}
}

func TestAutoNameCheckpoint(t *testing.T) {
	dir := testSpool(t)
	roots := []string{"c:/Data", "D:/Other"}
	a := windowsSelection(t, roots...)
	info, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a.stat = func(string) (os.FileInfo, error) { return info, nil }
	b := baseSpoolOptions{auto: a, dir: dir, checkpoint: true, ordinaryOrder: true, budget: 64}.builder()
	c := newSeedCheckpoint(dir, 64, roots, []string{"excluded"})
	c.changedRoots, c.names = true, a
	defer closeDecisionTest(t, c.entries)
	c.reconcile = &seedReconcile{names: a, evidence: dir.New(64, walkLess), pending: true}
	defer closeDecisionTest(t, c.reconcile.evidence)
	c.coverage.InventoryComplete = true
	for _, name := range []string{"C:/Data/saved", "C:/Data/changed", "C:/Data/gap/old", "C:/Data/excluded", "C:/Removed/old", "D:/Other/f"} {
		p := filepath.FromSlash(name)
		b.keep(&SnapshotFile{SourcePath: p, BackupPath: name})
	}
	base, _, err := b.finish(&Snapshot{ID: "base"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, base)
	if err := c.unknownPath(filepath.FromSlash("c:/Data/gap")); err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, c.reconcile.folded)
	for _, name := range []string{"C:/Data/saved", "C:/Data/changed", "D:/Other/f"} {
		if err := c.reconcile.mark(filepath.FromSlash(name), walkedPath); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.add(SnapshotFile{SourcePath: filepath.FromSlash("C:/Data/changed"), BackupPath: "new"}, false); err != nil {
		t.Fatal(err)
	}
	failed := filepath.FromSlash("c:/Data/failed")
	if err := c.add(SnapshotFile{SourcePath: "shadow", OriginalPath: failed}, true); err != nil {
		t.Fatal(err)
	}
	s := &Snapshot{ID: "part"}
	sink, err := newManifestSink(&bytes.Buffer{}, s)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	if err := c.merge(t.Context(), base, s, newSDTable(), sink, &streamResult{observe: func(f SnapshotFile) { files[filepath.ToSlash(f.SourcePath)] = f.BackupPath }}); err != nil {
		t.Fatal(err)
	}
	if len(s.IncompleteFilePaths) != 1 || s.IncompleteFilePaths[0] != failed {
		t.Errorf("stored failure paths %q", s.IncompleteFilePaths)
	}
	if len(files) != 4 || files["C:/Data/saved"] != "C:/Data/saved" || files["C:/Data/changed"] != "new" || files["C:/Data/gap/old"] != "C:/Data/gap/old" || files["D:/Other/f"] != "D:/Other/f" || c.outcomes.DroppedDeleted != 0 || c.outcomes.DroppedByFilter != 2 {
		t.Fatalf("files %v, outcomes %+v", files, c.outcomes)
	}
}

func TestAutoNameJournal(t *testing.T) {
	dir := testSpool(t)
	a := windowsSelection(t, "c:/Data", "D:/Other")
	b := newJournalReplay(dir, 64)
	b.names = a
	w := joinWalk{sorted: dir.New(64, walkLess), names: a}
	defer closeDecisionTest(t, w.sorted)
	for _, n := range []string{"C:/Data/f", "D:/Other/f"} {
		key := filepath.FromSlash(n)
		raw, err := encodeWalkRecord(backupFile{sourcePath: key, snapshotPath: n}, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := w.sorted.Add(append(spoolKey(key), raw...)); err != nil {
			t.Fatal(err)
		}
		line := journalEntryLine{SnapshotFile: SnapshotFile{SourcePath: strings.Replace(key, "C:", "c:", 1), BackupPath: n}}
		data, err := json.Marshal(line)
		if err != nil {
			t.Fatal(err)
		}
		if err := b.add(line, data, 0); err != nil {
			t.Fatal(err)
		}
	}
	replay, err := b.finish(&journalRead{tornAt: noTornTail})
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, replay)
	j := &snapshotJournal{replay: replay, appendOnly: true}
	if err := w.each(t.Context(), j, func(f backupFile, _ uint64, line *journalEntryLine) error {
		j.current = line
		if line == nil || line.BackupPath != f.snapshotPath || j.currentFor(f.sourcePath) == nil {
			t.Errorf("missed receipt %q", f.sourcePath)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestAutoNameVolumeForms(t *testing.T) {
	a := windowsSelection(t, "c:/Users")
	for _, tc := range []struct{ path, want string }{
		{`\\?\c:\Data\Doc`, `\\?\C:\Data\Doc`},
		{`\\?\UNC\s\share\c\Doc`, `\\?\UNC\s\share\c\Doc`},
		{`\\s\share\c\Doc`, `\\s\share\c\Doc`},
		{`c:\DATA\Doc`, `C:\DATA\Doc`},
	} {
		if got := a.liveKey(tc.path); got != tc.want {
			t.Errorf("%q got %q want %q", tc.path, got, tc.want)
		}
	}
}

func TestAutoNameCancelDuringBase(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	a := windowsSelection(t, "Data")
	a.ctx = ctx
	a.stat = func(string) (os.FileInfo, error) { cancel(); return nil, os.ErrNotExist }
	p := newMockProvider()
	storeManifest(t, p, &Snapshot{ID: "base", BackupIdentity: "mine", Files: []SnapshotFile{{SourcePath: filepath.Join("DATA", "file"), BackupPath: "first"}, {SourcePath: filepath.Join("DATA", "other"), BackupPath: "second"}}})
	opts := baseSpoolOptions{auto: a, dir: testSpool(t), budget: 64, checkpoint: true, ordinaryOrder: true}
	base, _, _ := opts.server(ctx, p, "base", "mine", attestationOfStored(t, p, "base"))
	if base != nil {
		defer closeDecisionTest(t, base)
		t.Fatal("cancelled comparison returned a base")
	}
}

func TestAutoNameContinuation(t *testing.T) {
	m, p, _ := checkpointManager(t)
	id := brokeredJournalID
	m.config.Paths = []string{"C:/Users", "c:/Data"}
	storeManifest(t, p.backing, &Snapshot{ID: id, BackupIdentity: m.runBackupIdentity(), CoverageKind: checkpointKind, Coverage: &SeedCoverage{FromCompleteBase: true}, Files: []SnapshotFile{{SourcePath: filepath.FromSlash("c:/Data/f"), BackupPath: "prior"}}})
	att := attestationOfStored(t, p.backing, id)
	m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
	b := m.config.Seed.Block
	b.SliceKind, b.Ordinal, b.BaseEpoch, b.BaseSnapshotID, b.BaseManifestSHA256 = "reconcile", 2, 1, &id, &att.ManifestSHA256
	dir, err := openFileSpool(m.GetStagingDir(), 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	r := &streamRun{workspace: dir, budget: 64, resumePlain: true}
	defer closeDecisionTest(t, dir)
	if err := r.prepare(t.Context(), m, nil); err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, r.base)
	if r.base.names == nil {
		t.Fatal("missing comparison for continuation")
	}
	if r.base.names.matches(&Snapshot{BackupIdentity: m.runBackupIdentity()}) {
		t.Fatal("continuation relaxed identity")
	}
}

func TestAutoNameJournalBatch(t *testing.T) {
	j := &snapshotJournal{snapshotID: "id", appendOnly: true, replay: &journalSpool{names: windowsSelection(t, "c:/Data")}}
	p := &digestIssuer{t: t, match: true}
	lines := make([]journalEntryLine, 2)
	for i := range lines {
		name := fmt.Sprint(i)
		e := digestEntry(j, name)
		e.SourcePath = filepath.Join("c:/Data", name)
		lines[i] = journalEntryLine{SnapshotFile: e, Verification: &journalVerification{Upload: &uploadEvidence{"B", abcMD5}}}
	}
	v := resumeVerifier{journal: j, snapshotID: j.snapshotID, seed: true, checker: p, deferLookahead: true}
	ahead := lines
	v.nextReplay = func() (journalEntryLine, bool) {
		if len(ahead) == 0 {
			return journalEntryLine{}, false
		}
		line := ahead[0]
		ahead = ahead[1:]
		return line, true
	}
	for i := range lines {
		j.current = &lines[i]
		if ok, err := v.metadataMatch(t.Context(), filepath.Join("C:/Data", fmt.Sprint(i)), lines[i].SnapshotFile); err != nil || !ok {
			t.Fatalf("match %v: %v", ok, err)
		}
	}
	if p.heads != 1 {
		t.Fatalf("digest batches %d, want 1", p.heads)
	}
}

func TestAutoNameDistinctMembership(t *testing.T) {
	first, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := windowsSelection(t, "Data")
	a.stat = func(p string) (os.FileInfo, error) {
		if p == "Data" {
			return first, nil
		}
		return second, nil
	}
	// Windows Rel treats the two spellings as the same directory.
	a.rel = func(root, key string) (string, error) {
		return filepath.Rel(strings.ToLower(root), strings.ToLower(key))
	}
	c := seedCheckpoint{names: a, roots: []string{"Data"}, changedRoots: true}
	key := a.liveKey(filepath.Join("DATA", "file"))
	if !c.excluded(key, "") {
		t.Fatal("kept a file under a distinct, removed folder")
	}
}

func TestAutoNameOverlapBothWalks(t *testing.T) {
	info, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a := windowsSelection(t, "U", filepath.Join("U", "R1", "c"))
	a.stat = func(string) (os.FileInfo, error) { return info, nil }
	dir := testSpool(t)
	walk := newWalkSink(dir, 64)
	defer closeDecisionTest(t, walk.sorted)
	b := baseSpoolOptions{auto: a, dir: dir, checkpoint: true, ordinaryOrder: true, budget: 64}.builder()
	var prev Snapshot
	for i, part := range []string{"r1", "R1"} {
		key := filepath.Join("U", part, "c", "e25")
		f := SnapshotFile{SourcePath: key, ModTime: info.ModTime(), Size: 1, BackupPath: fmt.Sprint(i)}
		prev.Files = append(prev.Files, f)
		b.keep(&f)
		if err := walk.add(backupFile{sourcePath: key, snapshotPath: fmt.Sprintf("path_%d/e25", i), size: 1, modTime: info.ModTime()}); err != nil {
			t.Fatal(err)
		}
	}
	base, _, err := b.finish(&prev, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, base)
	pass := streamPass{dir: dir, budget: 64, id: "new", provider: newMockProvider()}
	s, err := pass.join(t.Context(), walk, base)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, s)
	idx := a.buildPreviousIndex(&prev)
	n := 0
	if err := s.emit(t.Context(), func(d fileDecision) error {
		decision, _, _ := a.decideFileHashed(d.file, idx)
		if d.kind != slotReference || decision != decideReference {
			t.Errorf("missed overlapping walk %q", d.file.sourcePath)
		}
		n++
		return nil
	}); err != nil || n != 2 {
		t.Fatalf("entries %d: %v", n, err)
	}
}
