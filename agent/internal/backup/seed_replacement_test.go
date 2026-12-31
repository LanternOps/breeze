package backup

import (
	"errors"
	"io"
	"testing"
)

func TestReconcileReplacement(t *testing.T) {
	for _, tc := range []struct {
		name    string
		change  func(*SnapshotFile)
		tainted bool
		want    seedOutcomes
	}{
		{"mode", func(f *SnapshotFile) { f.Mode = 0600 }, false, seedOutcomes{Replaced: 1}},
		{"descriptor", func(f *SnapshotFile) { f.SDIndex = 2 }, false, seedOutcomes{Replaced: 1}},
		{"same", func(*SnapshotFile) {}, false, seedOutcomes{Carried: 1}},
		{"volatile after clean match", func(f *SnapshotFile) { f.Volatile = true }, true, seedOutcomes{Carried: 1, Replaced: 2}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := testSpool(t)
			b := baseSpoolOptions{dir: d, checkpoint: true}.builder()
			c := newSeedCheckpoint(d, 4096, nil, nil)
			c.reconcile = &seedReconcile{}
			slice := newFileSDTable()
			slice.index([]byte("first"))
			slice.index([]byte("second"))
			f := SnapshotFile{SourcePath: "a", BackupPath: "old/a", Checksum: "same", Mode: 0644, SDIndex: 1}
			b.keep(&f)
			if tc.tainted {
				if err := c.add(f, false); err != nil {
					t.Fatal(err)
				}
				// The next two entries share the first file's metadata and digest.
				f.SourcePath = "b"
				f.BackupPath = "old/B"
				b.keep(&f)
				f.BackupPath = "old/b"
				b.keep(&f)
				f.BackupPath = "new/b"
			}
			tc.change(&f)
			if err := c.add(f, false); err != nil {
				t.Fatal(err)
			}
			base, _, err := b.finish(&Snapshot{ID: "prior", SecurityDescriptors: slice.encoded()}, "", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := errors.Join(c.entries.Close(), base.Close()); err != nil {
					t.Error(err)
				}
			}()
			s := &Snapshot{}
			sink, err := newManifestSink(io.Discard, s)
			if err != nil {
				t.Fatal(err)
			}
			if err = c.merge(t.Context(), base, s, slice, sink, &streamResult{}); err != nil {
				t.Fatal(err)
			}
			if c.outcomes != tc.want {
				t.Fatalf("got %+v, want %+v", c.outcomes, tc.want)
			}
		})
	}
}

func TestSameReconcileEntryAllocations(t *testing.T) {
	table := newFileSDTable()
	table.index([]byte("other"))
	table.index(make([]byte, 512))
	merged := table.encoded()
	prior := table.encoded()[1:]
	old, f := SnapshotFile{SDIndex: 1}, SnapshotFile{SDIndex: 2}
	if n := testing.AllocsPerRun(1000, func() {
		if !sameReconcileEntry(old, f, prior, merged) {
			t.Fatal("same descriptor in different slots")
		}
	}); n != 0 {
		t.Fatalf("%v allocations per comparison", n)
	}
}

func TestSameReconcileEntryOwners(t *testing.T) {
	a, b := &FileOwner{UID: 1}, &FileOwner{UID: 2}
	same := *a
	for _, c := range []struct {
		old, now *FileOwner
		want     bool
	}{{nil, nil, true}, {a, &same, true}, {a, b, false}, {nil, a, false}, {a, nil, false}} {
		if got := sameReconcileEntry(SnapshotFile{Owner: c.old}, SnapshotFile{Owner: c.now}, nil, nil); got != c.want {
			t.Errorf("owner %+v, %+v: %v", c.old, c.now, got)
		}
	}
	for i, old := range []*PathUsers{nil, {UIDs: []int{}}, {UIDs: []int{1}}, {UIDs: []int{1, 2}}, {Unknown: true}} {
		for j, now := range []*PathUsers{nil, {UIDs: []int{}}, {UIDs: []int{1}}, {UIDs: []int{1, 2}}, {Unknown: true}} {
			if got := sameReconcileEntry(SnapshotFile{PathUsers: old}, SnapshotFile{PathUsers: now}, nil, nil); got != (i == j) {
				t.Errorf("%+v, %+v: %v", old, now, got)
			}
		}
	}
}
