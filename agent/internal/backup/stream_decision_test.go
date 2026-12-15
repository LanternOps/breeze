package backup

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type windowPlanner struct {
	*parityPlanner
	sizes []int
}

func (p *windowPlanner) PrepareUploads(entries []providers.PlannedUpload) {
	p.sizes = append(p.sizes, len(entries))
	p.parityPlanner.PrepareUploads(entries)
}

func TestDecisionClaims(t *testing.T) {
	for _, collision := range []bool{false, true} {
		t.Run(fmt.Sprint(collision), func(t *testing.T) {
			dir := testSpool(t)
			p := &windowPlanner{parityPlanner: &parityPlanner{parityStore: &parityStore{mockProvider: newMockProvider()}}}
			pass := streamPass{dir: dir, budget: 64 << 10, id: "current", provider: p}
			if collision {
				pass.hash = func(string) uint64 { return 1 }
			}
			walk := newWalkSink(dir, pass.budget)
			defer closeDecisionTest(t, walk.sorted)
			// Reverse join order for each pair. No dependency on case-sensitive storage.
			for i := 4999; i >= 0; i-- {
				f := backupFile{snapshotPath: fmt.Sprintf("path_0/%04d%s", i/2, []string{"A", "a"}[i%2]), sourcePath: fmt.Sprintf("%04d", 5000-i), size: 1}
				if i >= 4998 {
					f.size = 3 << 30
				}
				if err := walk.add(f); err != nil {
					t.Fatal(err)
				}
			}
			s, err := pass.join(t.Context(), walk, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer closeDecisionTest(t, s)
			claims := objectKeyClaims{}
			n := 0
			err = s.emit(t.Context(), func(d fileDecision) error {
				prefix := "snapshots/current"
				name := fmt.Sprintf("path_0/%04d%s", n/2, []string{"A", "a"}[n%2])
				expected := claims.assign(prefix, name, ensureGzipExtension(path.Join(prefix, "files", name)))
				if n >= len(p.plan) || p.plan[n].Key != expected || d.key != expected {
					return fmt.Errorf("claim %d got %s want %s", n, d.key, expected)
				}
				n++
				return nil
			})
			if err != nil || n != 5000 || fmt.Sprint(p.sizes) != "[2000 2000 999 1]" {
				t.Fatalf("claims %d windows %v: %v", n, p.sizes, err)
			}
		})
	}
}

func TestDecisionDeferredHash(t *testing.T) {
	for _, planner := range []bool{false, true} {
		dir := testSpool(t)
		name := filepath.Join(t.TempDir(), "file")
		if err := os.WriteFile(name, []byte("old"), 0600); err != nil {
			t.Fatal(err)
		}
		f := backupFile{sourcePath: name, snapshotPath: "path_0/a", size: 3, modTime: time.Now()}
		walk := newWalkSink(dir, 4096)
		defer closeDecisionTest(t, walk.sorted)
		if err := walk.add(f); err != nil {
			t.Fatal(err)
		}
		b := baseSpoolOptions{dir: dir, budget: 4096}.builder()
		b.keep(&SnapshotFile{SourcePath: name, Size: 3, Checksum: digestBytes([]byte("old")).SHA256, BackupPath: "old"})
		base, _, err := b.finish(&Snapshot{ID: "base"}, "", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, base)
		pass := streamPass{dir: dir, budget: 4096, id: "new", provider: newMockProvider()}
		if planner {
			pass.provider = &parityPlanner{parityStore: &parityStore{mockProvider: newMockProvider()}}
		}
		s, err := pass.join(t.Context(), walk, base)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, s)
		if err := os.WriteFile(name, []byte("new"), 0600); err != nil {
			t.Fatal(err)
		}
		seen := false
		if err := s.emit(t.Context(), func(d fileDecision) error {
			seen = true
			if (d.kind == slotReference) != planner || !d.hashed {
				t.Errorf("planner %t kind %v hashed %t", planner, d.kind, d.hashed)
			}
			return nil
		}); err != nil || !seen {
			t.Fatal(err)
		}
	}
}

func TestDecisionHeap(t *testing.T) {
	measure := func(n int) uint64 {
		dir := testSpool(t)
		const budget = 128 << 10
		b := baseSpoolOptions{dir: dir, budget: budget}.builder()
		replay := newJournalReplay(dir, budget)
		walk := newWalkSink(dir, budget)
		defer closeDecisionTest(t, walk.sorted)
		pass := streamPass{dir: dir, budget: budget, id: "current", provider: newMockProvider()}
		for i := range n {
			name := fmt.Sprintf("path_0/%08d", i)
			// Hit both right-hand cursors without opening source files.
			old := SnapshotFile{SourcePath: name, BackupPath: "old/" + name, Size: 1}
			b.keep(&old)
			line := journalEntryLine{SnapshotFile: old}
			raw, err := json.Marshal(line)
			if err != nil {
				t.Fatal(err)
			}
			if err := replay.add(line, raw, 0); err != nil {
				t.Fatal(err)
			}
			if err := walk.add(backupFile{snapshotPath: name, sourcePath: name, modTime: time.Unix(1, 0)}); err != nil {
				t.Fatal(err)
			}
		}
		base, _, err := b.finish(&Snapshot{ID: "base"}, "", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, base)
		journal, err := replay.finish(&journalRead{tornAt: noTornTail})
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, journal)
		pass.journal = &snapshotJournal{appendOnly: true, replay: journal, snapshotID: pass.id}
		s, err := pass.join(t.Context(), walk, base)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, s)
		if !base.entries.Spilled() || !journal.sorted.Spilled() || !walk.sorted.Spilled() || !s.sorted.Spilled() || !s.joinSpilled || !s.resumeSpilled || !s.claimSpilled {
			t.Fatal("expected all stages to spill")
		}
		// Compare completed joins without extsort's 32 KiB per open run.
		// Also check growth between the first and last decision with
		// the same merge cursors open, while claims are still live.
		heap := func() uint64 {
			runtime.GC()
			var stats runtime.MemStats
			runtime.ReadMemStats(&stats)
			return stats.HeapAlloc
		}
		joined := heap()
		var first, last uint64
		count := 0
		if err := s.emit(t.Context(), func(d fileDecision) error {
			count++
			if count == 1 {
				first = heap()
			}
			if count == n {
				last = heap()
			}
			return nil
		}); err != nil || count != n {
			t.Fatal(count, err)
		}
		runtime.KeepAlive(s)
		if last > first+uint64(n)*64 {
			t.Fatalf("claims retained %d bytes", last-first)
		}
		return joined
	}
	small, large := measure(2000), measure(10000)
	t.Logf("live heap %d -> %d", small, large)
	if large > small+8000*64 {
		t.Fatalf("live heap grew by %d bytes", large-small)
	}
}

// The first upload sorts after the resumed source at join time but
// before it at emission. The recorded path belongs to neither walk row.
func TestDecisionRecordedClaim(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	dir := t.TempDir()
	a := createTempFile(t, dir, "first", "data")
	b := createTempFile(t, dir, "second", "data")
	mt := time.Unix(1234, 0)
	files := []backupFile{
		{sourcePath: a, originalPath: "z", snapshotPath: "path_0/A", size: 4, modTime: mt},
		{sourcePath: b, originalPath: "b", snapshotPath: "path_0/B", size: 4, modTime: mt},
		{sourcePath: b, originalPath: "b", snapshotPath: "path_1/B", size: 4, modTime: mt},
	}
	var buf bytes.Buffer
	buf.Write(corpusJournals(t, 42)["verified"])
	e := SnapshotFile{SourcePath: b, OriginalPath: "b", Size: 4, ModTime: mt, BackupPath: "snapshots/42/files/path_0/a.gz", Checksum: digestBytes([]byte("data")).SHA256}
	if err := json.NewEncoder(&buf).Encode(e); err != nil {
		t.Fatal(err)
	}
	// Intervening evidence displaces b from the journal's short history.
	// The second b must still see its updated proof and avoid a second write.
	last := files[2]
	files = files[:2]
	for _, key := range []string{"c", "d", "e"} {
		files = append(files, backupFile{sourcePath: b, originalPath: key, snapshotPath: "path_0/" + key, size: 4, modTime: mt})
		other := e
		other.OriginalPath = key
		other.BackupPath = "snapshots/42/files/other/" + key
		if err := json.NewEncoder(&buf).Encode(other); err != nil {
			t.Fatal(err)
		}
	}
	files = append(files, last)
	for _, planner := range []bool{false, true} {
		want := tracePass(t, files, nil, buf.Bytes(), planner, "", 0)
		if len(want.puts) != 2 || want.puts[0].Key != caseTwinBackupPath("snapshots/42", files[0].snapshotPath) {
			t.Fatalf("oracle claims: %v %v", want.puts, want.failure)
		}
		checkJoinTrace(t, files, nil, buf.Bytes(), planner, "", 4096, 42, want)
	}
}

func TestDecisionRawKey(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	source := createTempFile(t, t.TempDir(), "file", "data")
	files := []backupFile{{sourcePath: source, snapshotPath: "path_0/bad\xff", size: 4, modTime: time.Unix(1, 0)}}
	initial := corpusJournals(t, 42)["verified"]
	want := tracePass(t, files, nil, initial, false, "", 0)
	checkJoinTrace(t, files, nil, initial, false, "", 4096, 42, want)
}

// Each input fits in a single record. A one-byte sorter budget forces
// exactly one write each for join order, decision order and claims.
func TestDecisionSpillFailures(t *testing.T) {
	for failAt := 1; failAt <= 3; failAt++ {
		dir := filepath.Join(t.TempDir(), "spool")
		if _, err := TrustedStateDir(dir); err != nil {
			t.Fatal(err)
		}
		writes := 0
		d, err := extsort.OpenWithFreeSpace(dir, func(string) (uint64, uint64, error) {
			writes++
			if writes == failAt {
				return 0, 1 << 32, nil
			}
			return 1 << 32, 1 << 32, nil
		})
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, d)
		walk := newWalkSink(d, 4096)
		defer closeDecisionTest(t, walk.sorted)
		for _, source := range []string{"first", "second"} {
			if err := walk.add(backupFile{snapshotPath: "same", sourcePath: source}); err != nil {
				t.Fatal(err)
			}
		}
		pass := streamPass{dir: d, budget: 1, id: "id", provider: newMockProvider()}
		if _, err := pass.join(t.Context(), walk, nil); !errors.Is(err, extsort.ErrDiskFull) {
			t.Fatalf("write %d: %v", failAt, err)
		}
		s, err := pass.join(t.Context(), walk, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, s)
		n := 0
		if err := s.emit(t.Context(), func(d fileDecision) error {
			n++
			if d.file.sourcePath != "first" {
				t.Fatal("lost first path")
			}
			return nil
		}); err != nil || n != 1 {
			t.Fatal(n, err)
		}
	}
}
