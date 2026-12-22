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
	if vol := strings.TrimSuffix(root, "."); len(vol) == 2 && vol[1] == ':' {
		if !strings.EqualFold(vol, key[:2]) || len(key) > 2 && os.IsPathSeparator(key[2]) {
			return "", errors.New("Rel: can't make " + key + " relative to " + root)
		}
		return key[2:], nil
	}
	if len(key) >= len(root) && strings.EqualFold(key[:len(root)], root) {
		return filepath.Rel(root, root+key[len(root):])
	}
	return filepath.Rel(root, key)
}

func TestAutoNameBareDrive(t *testing.T) {
	for _, root := range []string{"C:", "c:", "C:."} {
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
	// Read without a shadow copy, a bare drive names files relative to the
	// current folder of the drive. Those still belong to it.
	a := windowsSelection(t, "C:")
	a.rel = windowsRel
	if rel, err := a.relative("C:", "C:drivers"); err != nil || rel != "drivers" {
		t.Errorf("relative name %q: %v", rel, err)
	}
	if rel, err := a.relative("C:", "D:/Data"); err == nil && filepath.IsLocal(rel) {
		t.Error("another drive belongs to C:")
	}
}

// A drive that cannot be read, or lists nothing, protects all of its files.
func TestAutoNameBareDriveGap(t *testing.T) {
	a := windowsSelection(t, "C:")
	a.rel = windowsRel
	m := newNameMerge(t, a, []string{"C:"}, &Snapshot{ID: "base"}, "C:/Data/f", "c:relative")
	if err := m.c.unknownPath("C:."); err != nil {
		t.Fatal(err)
	}
	if _, got := m.run(t); !slices.Equal(got, []string{"old:C:/Data/f", "old:c:relative"}) {
		t.Errorf("files %q", got)
	}
}
