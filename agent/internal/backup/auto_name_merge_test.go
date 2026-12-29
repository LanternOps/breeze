package backup

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// nameMerge runs the real checkpoint merge under the Windows naming rules
// on every platform. The base is indexed first, as in a run.
type nameMerge struct {
	c    *seedCheckpoint
	base *baseSpool
}

func newNameMerge(t *testing.T, a *autoSelection, roots []string, prior *Snapshot, names ...string) *nameMerge {
	t.Helper()
	dir := testSpool(t)
	b := baseSpoolOptions{auto: a, dir: dir, checkpoint: true, ordinaryOrder: true, budget: 64}.builder()
	for _, name := range names {
		b.keep(&SnapshotFile{SourcePath: filepath.FromSlash(name), BackupPath: "old:" + name})
	}
	base, _, err := b.finish(prior, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeDecisionTest(t, base) })
	c := newSeedCheckpoint(dir, 64, roots, nil)
	c.changedRoots, c.names = true, a
	c.reconcile = &seedReconcile{names: a, evidence: dir.New(64, walkLess), emission: dir.New(64, walkLess), pending: true}
	c.coverage.InventoryComplete = true
	t.Cleanup(func() {
		closeDecisionTest(t, c.entries)
		closeDecisionTest(t, c.reconcile.evidence)
		closeDecisionTest(t, c.reconcile.emission)
		if c.reconcile.folded != nil {
			closeDecisionTest(t, c.reconcile.folded)
		}
	})
	return &nameMerge{c, base}
}

func (m *nameMerge) walked(t *testing.T, kind byte, names ...string) {
	t.Helper()
	for _, name := range names {
		if err := m.c.reconcile.mark(filepath.FromSlash(name), kind); err != nil {
			t.Fatal(err)
		}
	}
}

func (m *nameMerge) uploaded(t *testing.T, names ...string) {
	t.Helper()
	m.walked(t, walkedPath, names...)
	for _, name := range names {
		if err := m.c.add(SnapshotFile{SourcePath: filepath.FromSlash(name), BackupPath: "new:" + name}, false); err != nil {
			t.Fatal(err)
		}
	}
}

// The objects in manifest order.
func (m *nameMerge) run(t *testing.T, junctions ...SnapshotJunction) (*Snapshot, []string) {
	t.Helper()
	s := &Snapshot{ID: "part", Junctions: junctions}
	var out bytes.Buffer
	sink, err := newManifestSink(&out, s)
	if err != nil {
		t.Fatal(err)
	}
	var objects []string
	if err := m.c.merge(t.Context(), m.base, s, newSDTable(), sink, &streamResult{}); err != nil {
		t.Fatal(err)
	}
	if err := sink.Finish(s); err != nil {
		t.Fatal(err)
	}
	var written Snapshot
	if err := json.Unmarshal(out.Bytes(), &written); err != nil {
		t.Fatal(err)
	}
	for _, f := range written.Files {
		objects = append(objects, f.BackupPath)
	}
	return s, objects
}

// Go on Windows reads a bare drive as the current folder of that drive and
// cannot relate a rooted path to it. It ignores case in the root.
func windowsRel(root, key string) (string, error) {
	// Windows cleans "C:" to "C:." and leaves "C:/" as it is. This platform
	// cleans "C:/" to "C:", which therefore stands for the root of the drive.
	if vol := strings.TrimSuffix(root, "."); len(vol) == 2 && vol[1] == ':' {
		rooted := len(key) > 2 && os.IsPathSeparator(key[2])
		if !strings.EqualFold(vol, key[:2]) || rooted != (vol == root) {
			return "", errors.New("Rel: can't make " + key + " relative to " + root)
		}
		return filepath.Clean(strings.TrimPrefix(key[2:], "/")), nil
	}
	if len(key) >= len(root) && strings.EqualFold(key[:len(root)], root) {
		return filepath.Rel(root, root+key[len(root):])
	}
	return filepath.Rel(root, key)
}

func TestAutoNameBareDrive(t *testing.T) {
	for _, root := range []string{"C:/", "c:/"} {
		t.Run(root, func(t *testing.T) {
			a := windowsSelection(t, root, "D:/New")
			a.rel = windowsRel
			prior := &Snapshot{ID: "base"}
			m := newNameMerge(t, a, []string{root, "D:/New"}, prior, "C:/Data/deleted", "c:/Data/saved", "C:/Data/waiting", "D:/Old/f")
			m.uploaded(t, "D:/New/f")
			m.walked(t, walkedPath, "C:/Data/saved", "C:/Data/waiting")
			_, got := m.run(t)
			if want := []string{"old:c:/Data/saved", "old:C:/Data/waiting", "new:D:/New/f"}; !slices.Equal(got, want) {
				t.Errorf("files %q, want %q", got, want)
			}
			if o := m.c.outcomes; o.DroppedByFilter != 1 || o.DroppedDeleted != 1 {
				t.Errorf("outcomes %+v", o)
			}
		})
	}
	a := windowsSelection(t, "C:")
	a.rel = windowsRel
	for _, name := range []string{"D:/Data", "C:drivers"} {
		if rel, err := a.relative("C:/", name); err == nil && filepath.IsLocal(rel) {
			t.Errorf("%s belongs to C:", name)
		}
	}
}

// A closing backup keeps the order it always had: a bare drive letter puts
// the entries of its drive under their full names, before the numbered folders.
func TestAutoNameBareDriveOrder(t *testing.T) {
	a := windowsSelection(t, "D:/New", "C:")
	a.rel = windowsRel
	m := newNameMerge(t, a, []string{"D:/New", "C:/"}, &Snapshot{ID: "base"}, "C:/Data/saved")
	m.c.selection = []string{"D:/New", "C:."} // as Windows cleans it
	m.c.reconcile.pending = false
	m.uploaded(t, "D:/New/f")
	m.walked(t, walkedPath, "C:/Data/saved")
	s, got := m.run(t)
	if s.CoverageKind != selectionComplete || !slices.Equal(got, []string{"old:C:/Data/saved", "new:D:/New/f"}) {
		t.Errorf("%s holds %q", s.CoverageKind, got)
	}
}

// A drive that cannot be read, or lists nothing, protects all of its files.
// Names relative to its current folder come from an earlier agent that read
// the wrong folder (#13810).
func TestAutoNameBareDriveGap(t *testing.T) {
	a := windowsSelection(t, "C:")
	a.rel = windowsRel
	m := newNameMerge(t, a, []string{"C:/"}, &Snapshot{ID: "base"}, "C:/Data/f", "c:relative")
	if err := m.c.unknownPath("C:/"); err != nil {
		t.Fatal(err)
	}
	if _, got := m.run(t); !slices.Equal(got, []string{"old:C:/Data/f"}) {
		t.Errorf("files %q", got)
	}
}

// lookupResult answers each folder lookup with a fixed error or identity.
func lookupResult(t *testing.T, a *autoSelection, fail func(string) bool, distinct bool) {
	t.Helper()
	one, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	two, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a.stat = func(p string) (os.FileInfo, error) {
		switch {
		case fail != nil && fail(p):
			return nil, os.ErrDeadlineExceeded
		case distinct && !slices.Contains(a.windowsRoots, p):
			return two, nil
		}
		return one, nil
	}
}

// A folder typed in another case whose lookup fails is not evidence of a
// deletion. Keep what the walk did not replace, and never both copies.
func TestAutoNameUnansweredLookup(t *testing.T) {
	always := func(string) bool { return true }
	for _, tc := range []struct {
		name     string
		fail     func(string) bool
		distinct bool
		closing  bool
		want     []string
		outcomes seedOutcomes
		unknown  int64
	}{
		{name: "same", want: []string{"new:C:/DATA/changed", "old:C:/Data/waiting"}, outcomes: seedOutcomes{Carried: 1, Replaced: 2, DroppedDeleted: 2}},
		{name: "distinct", distinct: true, want: []string{"new:C:/DATA/changed"}, outcomes: seedOutcomes{DroppedByFilter: 5}},
		{name: "unanswered", fail: always, want: []string{"new:C:/DATA/changed", "old:C:/Data/deleted", "old:C:/Data/folder/deep", "old:C:/Data/waiting"}, outcomes: seedOutcomes{Carried: 3, Replaced: 2}, unknown: 1},
		{name: "old spelling only", fail: func(p string) bool { return p == filepath.FromSlash("C:/Data") }, want: []string{"new:C:/DATA/changed", "old:C:/Data/deleted", "old:C:/Data/folder/deep", "old:C:/Data/waiting"}, outcomes: seedOutcomes{Carried: 3, Replaced: 2}, unknown: 1},
		{name: "closing", fail: always, closing: true, want: []string{"new:C:/DATA/changed", "new:C:/DATA/waiting", "old:C:/Data/deleted", "old:C:/Data/folder/deep"}, outcomes: seedOutcomes{Carried: 2, Replaced: 3}, unknown: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			roots := []string{"C:/DATA"}
			a := windowsSelection(t, roots...)
			a.rel = windowsRel
			lookupResult(t, a, tc.fail, tc.distinct)
			m := newNameMerge(t, a, roots, &Snapshot{ID: "base"},
				"C:/Data/changed", "C:/Data/deleted", "C:/Data/folder/deep", "C:/Data/isfolder", "C:/Data/waiting")
			m.uploaded(t, "C:/DATA/changed")
			m.walked(t, implicitDir, "C:/DATA/isfolder")
			if tc.closing {
				m.c.reconcile.pending = false
				m.uploaded(t, "C:/DATA/waiting")
			} else {
				m.walked(t, walkedPath, "C:/DATA/waiting")
			}
			s, got := m.run(t)
			if slices.Sort(got); !slices.Equal(got, tc.want) {
				t.Errorf("files %q, want %q", got, tc.want)
			}
			if m.c.outcomes != tc.outcomes {
				t.Errorf("outcomes %+v, want %+v", m.c.outcomes, tc.outcomes)
			}
			if m.c.unknownCount != tc.unknown || int64(len(s.Coverage.UnknownSubtrees)) != tc.unknown || tc.unknown == 1 && s.Coverage.UnknownSubtrees[0] != filepath.FromSlash("C:/Data") {
				t.Errorf("unknown folders %d %q", m.c.unknownCount, s.Coverage.UnknownSubtrees)
			}
			job := &BackupJob{Snapshot: s}
			(&SeedResult{}).finish(job, m.c)
			if strings.Contains(job.Warning, "could not check whether a selected folder is the same folder") != (tc.unknown == 1) {
				t.Errorf("warning %q", job.Warning)
			}
			if tc.closing != (s.CoverageKind == selectionComplete) {
				t.Errorf("coverage %q", s.CoverageKind)
			}
		})
	}
}

// Past the limit of remembered spellings there is no lookup and no answer.
func TestAutoNameSpellingLimit(t *testing.T) {
	roots := []string{"C:/abcde"}
	a := windowsSelection(t, roots...)
	a.rel = windowsRel
	lookupResult(t, a, nil, false)
	stats, stat := 0, a.stat
	a.stat = func(p string) (os.FileInfo, error) { stats++; return stat(p) }
	var names, want []string
	for i := 1; i <= 20; i++ {
		b := []byte("abcde")
		for j := range b {
			if i>>j&1 == 1 {
				b[j] -= 'a' - 'A'
			}
		}
		names = append(names, "C:/"+string(b)+"/f"+string(rune('a'+i)))
		if i > 16 {
			want = append(want, "old:"+names[i-1])
		}
	}
	m := newNameMerge(t, a, roots, &Snapshot{ID: "base"}, names...)
	m.uploaded(t, "C:/abcde/new")
	_, got := m.run(t)
	slices.Sort(want)
	if slices.Sort(got); !slices.Equal(got[1:], want) || got[0] != "new:C:/abcde/new" {
		t.Errorf("files %q, want %q", got, want)
	}
	if stats != 32 || m.c.outcomes != (seedOutcomes{Carried: 4, DroppedDeleted: 16}) {
		t.Errorf("lookups %d, outcomes %+v", stats, m.c.outcomes)
	}
}

// Overlapping folders in a case-sensitive directory can be two folders. A
// file the walk saw under its own name is never replaced by its twin.
func TestAutoNameUnansweredOverlap(t *testing.T) {
	roots := []string{"U", "U/R1"}
	a := windowsSelection(t, roots...)
	a.rel = windowsRel
	lookupResult(t, a, func(string) bool { return true }, false)
	m := newNameMerge(t, a, roots, &Snapshot{ID: "base"}, "U/r1/twin", "U/r1/gone")
	m.uploaded(t, "U/R1/twin")
	m.walked(t, walkedPath, "U/r1/twin")
	if _, got := m.run(t); !slices.Equal(got, []string{"new:U/R1/twin", "old:U/r1/gone", "old:U/r1/twin"}) {
		t.Errorf("files %q", got)
	}
}

// A gap and a partly read folder can meet: one copy still.
func TestAutoNameUnansweredGap(t *testing.T) {
	roots := []string{"C:/DATA"}
	a := windowsSelection(t, roots...)
	a.rel = windowsRel
	lookupResult(t, a, func(string) bool { return true }, false)
	m := newNameMerge(t, a, roots, &Snapshot{ID: "base"}, "C:/Data/gap/a", "C:/Data/gap/b")
	m.uploaded(t, "C:/DATA/gap/a")
	if err := m.c.unknownPath(filepath.FromSlash("C:/DATA/gap")); err != nil {
		t.Fatal(err)
	}
	if _, got := m.run(t); !slices.Equal(got, []string{"new:C:/DATA/gap/a", "old:C:/Data/gap/b"}) {
		t.Errorf("files %q", got)
	}
}

// The window can close during a later scan. Everything unseen stays, but
// what this slice already holds under the selected spelling is not kept twice.
func TestAutoNameUnansweredInterruptedScan(t *testing.T) {
	roots := []string{"C:/DATA", "D:/Other"}
	a := windowsSelection(t, roots...)
	a.rel = windowsRel
	lookupResult(t, a, func(string) bool { return true }, false)
	link := func(p, target string) SnapshotJunction {
		return SnapshotJunction{SourcePath: filepath.FromSlash(p), Target: target}
	}
	m := newNameMerge(t, a, roots, &Snapshot{ID: "base", Junctions: []SnapshotJunction{link("C:/Data/link", "old"), link("C:/Data/unseen", "old")}}, "C:/Data/a", "C:/Data/b", "D:/Other/unseen")
	m.uploaded(t, "C:/DATA/a")
	m.c.coverage.InventoryComplete, m.c.stop = false, errSliceEnd
	s, got := m.run(t, link("C:/DATA/link", "new"))
	if !slices.Equal(got, []string{"new:C:/DATA/a", "old:C:/Data/b", "old:D:/Other/unseen"}) {
		t.Errorf("files %q", got)
	}
	if want := []SnapshotJunction{link("C:/DATA/link", "new"), link("C:/Data/unseen", "old")}; !slices.Equal(s.Junctions, want) {
		t.Errorf("junctions %+v", s.Junctions)
	}
}

// A folder that is now a file or a link under the selected spelling cannot
// still hold its former content.
func TestAutoNameUnansweredChangedKind(t *testing.T) {
	roots := []string{"C:/DATA"}
	a := windowsSelection(t, roots...)
	a.rel = windowsRel
	lookupResult(t, a, func(string) bool { return true }, false)
	earlier := SnapshotJunction{SourcePath: filepath.FromSlash("C:/Data/earlier"), Target: "old"}
	m := newNameMerge(t, a, roots, &Snapshot{ID: "base", Junctions: []SnapshotJunction{earlier}}, "C:/Data/a/old", "C:/Data/a b", "C:/Data/link/old")
	m.uploaded(t, "C:/DATA/a")
	link := SnapshotJunction{SourcePath: filepath.FromSlash("C:/DATA/link"), Target: "new"}
	s, got := m.run(t, link)
	if !slices.Equal(s.Junctions, []SnapshotJunction{link, earlier}) {
		t.Errorf("junctions %+v", s.Junctions)
	}
	if !slices.Equal(got, []string{"new:C:/DATA/a", "old:C:/Data/a b"}) {
		t.Errorf("files %q", got)
	}
}

// Without an answer, one file can have a third spelling in this slice: that
// of an overlapping folder, or the one on disk below a newly chosen parent.
func TestAutoNameUnansweredThirdSpelling(t *testing.T) {
	for _, tc := range []struct {
		name            string
		roots           []string
		prior           []string
		uploaded, later []string
		want            []string
	}{
		{"overlapping folders", []string{"U/R0", "U/R0/AB"},
			[]string{"U/r0/ab/f", "U/r0/ab/f"}, []string{"U/R0/ab/f"}, []string{"U/R0/AB/f"}, []string{"new:U/R0/ab/f"}},
		{"parent of a folder typed in another case", []string{"U/r0"},
			[]string{"U/R0/AB/f", "U/R0/AB/g"}, []string{"U/r0/ab/f"}, []string{"U/r0/ab/g"}, []string{"new:U/r0/ab/f", "old:U/R0/AB/g"}},
		{"case twins", []string{"U/r0"},
			[]string{"U/R0/f", "U/R0/F"}, []string{"U/r0/f"}, []string{"U/r0/F"}, []string{"new:U/r0/f", "old:U/R0/F"}},
		{"selected file is now a folder", []string{"U/r0", "U/r1"},
			[]string{"U/R0", "U/R1"}, []string{"U/r0/inner"}, []string{"U/r1"}, []string{"new:U/r0/inner", "old:U/R1"}},
		{"file beside a folder in another case", []string{"U/r0"},
			[]string{"U/R0/D/f", "U/R0/D/gone"}, []string{"U/r0/d"}, []string{"U/r0/D/f"}, []string{"new:U/r0/d", "old:U/R0/D/f"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := windowsSelection(t, tc.roots...)
			a.rel = windowsRel
			lookupResult(t, a, func(string) bool { return true }, false)
			m := newNameMerge(t, a, tc.roots, &Snapshot{ID: "base"}, tc.prior...)
			m.uploaded(t, tc.uploaded...)
			m.walked(t, walkedPath, tc.later...)
			_, got := m.run(t)
			if slices.Sort(got); !slices.Equal(got, tc.want) {
				t.Errorf("files %q, want %q", got, tc.want)
			}
		})
	}
}

// A file that could not be read is not held. Its last good copy stays, under
// the spelling it has.
func TestAutoNameUnansweredUnreadable(t *testing.T) {
	for _, closing := range []bool{false, true} {
		roots := []string{"C:/DATA"}
		a := windowsSelection(t, roots...)
		a.rel = windowsRel
		lookupResult(t, a, func(string) bool { return true }, false)
		m := newNameMerge(t, a, roots, &Snapshot{ID: "base"}, "C:/Data/locked", "C:/Data/saved")
		m.c.reconcile.pending = !closing
		m.uploaded(t, "C:/DATA/saved")
		m.walked(t, walkedPath, "C:/DATA/locked")
		if err := m.c.add(SnapshotFile{SourcePath: filepath.FromSlash("C:/DATA/locked"), Size: 1}, true); err != nil {
			t.Fatal(err)
		}
		_, got := m.run(t)
		if slices.Sort(got); !slices.Equal(got, []string{"new:C:/DATA/saved", "old:C:/Data/locked"}) {
			t.Errorf("closing=%t: files %q", closing, got)
		}
	}
}

// One folder without an answer does not cast doubt on another whose lookup
// was answered: that one is a folder of its own, and its files are deleted.
func TestAutoNameUnansweredBesideDistinct(t *testing.T) {
	roots := []string{"U", "U/R1", "V/DATA"}
	a := windowsSelection(t, roots...)
	a.rel = windowsRel
	lookupResult(t, a, func(p string) bool { return strings.HasPrefix(p, "V") }, true)
	m := newNameMerge(t, a, roots, &Snapshot{ID: "base"}, "U/r1/gone", "V/Data/unseen")
	m.uploaded(t, "U/R1/f")
	s, got := m.run(t)
	if !slices.Equal(got, []string{"new:U/R1/f", "old:V/Data/unseen"}) || m.c.outcomes != (seedOutcomes{Carried: 1, DroppedDeleted: 1}) {
		t.Errorf("files %q, outcomes %+v", got, m.c.outcomes)
	}
	if want := []string{filepath.FromSlash("V/Data")}; !slices.Equal(s.Coverage.UnknownSubtrees, want) {
		t.Errorf("unknown folders %q", s.Coverage.UnknownSubtrees)
	}
}
