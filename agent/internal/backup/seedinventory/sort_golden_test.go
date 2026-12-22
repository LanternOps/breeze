package seedinventory

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestInventorySegmentsGolden(t *testing.T) {
	o := fixture(t)
	o.LiveRoots = []string{"/data"}
	f, err := os.Create(filepath.Join(o.Dir, "segments"))
	if err != nil {
		t.Fatal(err)
	}
	s := store{Options: o, ctx: t.Context(), data: stream{f, sha256.New(), func(int) error { return nil }}}
	for i := range 300 {
		dir := "other"
		if i%3 == 0 {
			dir = "Users/me"
		}
		if err := s.add(Record{Path: fmt.Sprintf("path_0/%s/%03d", dir, 299-i), Size: int64(i % 7), Mtime: int64(i), Volume: 3, FileID: [16]byte{byte(i)}}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.flush(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(f.Name())
	if err != nil {
		t.Fatal(err)
	}
	// The three compactions now write consecutive groups of 32 original
	// runs (0–31, 32–63, 64–95) with the same table and path encoding.
	if got := fmt.Sprintf("%x", sha256.Sum256(b)); got != "950363a300673dc474b71123c66fcfa9ca196f04fcf6b41ddfb6068d25361a85" {
		t.Fatalf("segments %s", got)
	}
}

const inventoryGoldenCount = 65 * 4

func TestInventoryMergeGolden(t *testing.T) {
	// Distinct keys pin the segment bytes and merge output from origin/main
	// before extsort, including compaction when the 65th run spills.
	got, _ := inventoryMergeFixture(t, inventoryGoldenCount, func(i int) int { return inventoryGoldenCount - i })
	if got != "9a9f2ec54f4a8a1a74471770311fd317d7e8cea986a1c08b64fa56d12a3097e9" {
		t.Fatalf("inventory digest %s", got)
	}
}

func TestInventoryMergeDuplicateKeys(t *testing.T) {
	// Equal keys must keep insertion order. This deliberately replaces the
	// pre-extsort heap's unspecified tie order. No production caller has
	// written a seed inventory, so there are no existing files to migrate.
	got, records := inventoryMergeFixture(t, inventoryGoldenCount, func(i int) int { return (inventoryGoldenCount - i) % 13 })
	if got != "b7d0c5aaf8dfa027425f2eedc2a84190e34e71d6b990d048a86c215908fdf689" {
		t.Errorf("duplicate inventory digest %s", got)
	}
	// Each path has one size and profile. Mtime is its insertion index.
	last := make(map[string]int64)
	for _, r := range records {
		if prev, ok := last[r.Path]; ok && r.Mtime <= prev {
			t.Fatalf("%s: insertion index %d followed by %d", r.Path, prev, r.Mtime)
		}
		last[r.Path] = r.Mtime
	}
}

func inventoryMergeFixture(t *testing.T, count int, keyAt func(int) int) (string, []Record) {
	t.Helper()
	o := fixture(t)
	o.LiveRoots = []string{"/data"}
	o.segmentSize = 4
	f, err := os.Create(filepath.Join(o.Dir, "segments"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	digest := sha256.New()
	s := store{Options: o, ctx: t.Context(), data: stream{f, digest, func(int) error { return nil }}}

	for i := range count {
		key := keyAt(i)
		r := Record{Path: fmt.Sprintf("path_0/other/%02d", key), Size: int64(key % 3), Mtime: int64(i), FileID: [16]byte{byte(i)}}
		if err := s.add(r); err != nil {
			t.Fatal(err)
		}
	}
	if len(s.Runs) < 2 || len(s.Runs) > 64 || !slices.ContainsFunc(s.Runs, func(r run) bool { return r.Count > o.segmentSize }) {
		t.Fatalf("expected compacted and fresh runs, got %+v", s.Runs)
	}
	s.SeedInventoryComplete = true
	if !s.validCursor() {
		t.Fatal("compacted cursor rejected")
	}
	merged := make([]Record, 0, count)
	if err := s.merge(func(r Record) error {
		var header [width]byte
		encode(header[:], r)
		digest.Write(header[:])
		digest.Write([]byte(r.Path))
		merged = append(merged, r)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	// Like the original merge, keep every record, including duplicates.
	if len(merged) != count {
		t.Fatalf("merged %d records, want %d", len(merged), count)
	}
	return fmt.Sprintf("%x", digest.Sum(nil)), merged
}

func TestInventoryNestedCompaction(t *testing.T) {
	// More than maxRuns full groups forces a merge of already merged runs.
	const runs = maxRuns*(maxRuns/2) + 1
	_, records := inventoryMergeFixture(t, 4*runs, func(int) int { return 1 })
	for i, r := range records {
		if r.Mtime != int64(i) {
			t.Fatalf("record %d has insertion index %d", i, r.Mtime)
		}
	}
}
