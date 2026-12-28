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
	"strings"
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
			barriers := 0
			s.beforePlan = func() error {
				if barriers != len(p.sizes) {
					t.Fatal("previous window not drained before replacing grants")
				}
				barriers++
				return nil
			}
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
			if err != nil || n != 5000 || barriers != 4 || fmt.Sprint(p.sizes) != "[2000 2000 999 1]" {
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

func liveDecisionHeap() uint64 {
	runtime.GC()
	var stats runtime.MemStats
	runtime.ReadMemStats(&stats)
	return stats.HeapAlloc
}

func TestDecisionLongPrefixHeap(t *testing.T) {
	const n = 4096
	dir := testSpool(t)
	pass := streamPass{dir: dir, budget: 512 << 10, id: "current", provider: newMockProvider()}
	walk := newWalkSink(dir, pass.budget)
	defer closeDecisionTest(t, walk.sorted)
	prefix := "path_0/" + strings.Repeat(strings.Repeat("a", 205)+"/", 5)
	if objectKeyFitsStore(prefix) {
		t.Fatal("fixture must already exceed the store limit")
	}
	for i := range n {
		name := fmt.Sprintf("%s%05d", prefix, i)
		if err := walk.add(backupFile{snapshotPath: name, sourcePath: name}); err != nil {
			t.Fatal(err)
		}
	}
	s, err := pass.join(t.Context(), walk, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, s)
	var first, peak uint64
	count := 0
	if err := s.emit(t.Context(), func(d fileDecision) error {
		if want := longNameBackupPath(s.prefix, fmt.Sprintf("%s%05d", prefix, count)); d.key != want {
			return fmt.Errorf("got key %s want %s", d.key, want)
		}
		if count == 0 {
			first = liveDecisionHeap()
			peak = first
		}
		count++
		if count%(n/8) == 0 {
			peak = max(peak, liveDecisionHeap())
		}
		return nil
	}); err != nil || count != n {
		t.Fatal(count, err)
	}
	t.Logf("overlong keys: peak retained growth %.2f bytes per file", float64(peak-first)/n)
	if peak > first+n*64 {
		t.Fatalf("overlong keys retained %d bytes", peak-first)
	}
}

func TestDecisionHeap(t *testing.T) {
	measure := func(n int) uint64 {
		workspace, err := openWalkSpool(t.TempDir(), 0)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, workspace)
		dir := workspace.Dir
		const budget = 128 << 10
		b := baseSpoolOptions{dir: dir, budget: budget}.builder()
		replay := newJournalReplay(dir, budget)
		walk := newWalkSink(dir, budget)
		defer closeDecisionTest(t, walk.sorted)
		pass := streamPass{dir: dir, workspace: workspace, budget: budget, id: "current", provider: newMockProvider()}
		now := time.Now().UTC()
		for i := range n / 2 {
			name := fmt.Sprintf("path_0/%08d", i)
			// Hit both right-hand cursors without opening source files.
			old := SnapshotFile{SourcePath: name, BackupPath: "old/" + name, Size: 1}
			b.keep(&old)
			line := journalEntryLine{SnapshotFile: old}
			if i%2 == 0 {
				line.Checksum = "checked"
				line.ModTime = time.Unix(1, 0)
				line.Size = 2
				line.Verification = &journalVerification{BaseGeneration: journalBaseGeneration(pass.id, ""), VerifiedAt: now, StoredObjectCheck: storedCheckOK}
			}
			raw, err := json.Marshal(line)
			if err != nil {
				t.Fatal(err)
			}
			if err := replay.add(line, raw, 0); err != nil {
				t.Fatal(err)
			}
			for root := range 2 {
				if err := walk.add(backupFile{snapshotPath: fmt.Sprintf("path_%d/%08d", root, i), sourcePath: name, size: 2, modTime: time.Unix(1, 0)}); err != nil {
					t.Fatal(err)
				}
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
		var checked int64
		var joinPeak uint64
		pass.markVerified = func(size int64) {
			checked += size
			if checked%int64(n/8) == 0 {
				joinPeak = max(joinPeak, liveDecisionHeap())
			}
		}
		s, err := pass.join(t.Context(), walk, base)
		if err != nil {
			t.Fatal(err)
		}
		defer closeDecisionTest(t, s)
		if checked != int64(n) || s.resumedCount != n/4 || s.resumedBytes != checked || joinPeak == 0 || !s.repeatSpilled {
			t.Errorf("overlap: verified=%d resumed=%d bytes=%d peak=%d repeat spill=%t", checked, s.resumedCount, s.resumedBytes, joinPeak, s.repeatSpilled)
		}
		if !base.entries.Spilled() || !journal.sorted.Spilled() || !walk.sorted.Spilled() || !s.sorted.Spilled() || !s.joinSpilled || !s.resumeSpilled || !s.claimSpilled {
			t.Fatal("expected all stages to spill")
		}
		// Compare completed joins without extsort's 32 KiB per open run.
		// Also check growth between the first and last decision with
		// the same merge cursors open, while claims are still live.
		joined := liveDecisionHeap()
		var first, peak uint64
		count := 0
		if err := s.emit(t.Context(), func(d fileDecision) error {
			count++
			if count == 1 {
				first = liveDecisionHeap()
				peak = first
			}
			if count%(n/8) == 0 {
				peak = max(peak, liveDecisionHeap())
			}
			return nil
		}); err != nil || count != n {
			t.Fatal(count, err)
		}
		runtime.KeepAlive(s)
		t.Logf("%d records: peak live heap during resume join %d, emission %d", n, joinPeak, peak)
		if peak > first+uint64(n)*64 {
			t.Fatalf("claims retained %d bytes", peak-first)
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

// The two roots are separated by the entire tree in emission order. The
// second visit must still observe the first visit's exact proof.
func TestDecisionProofSpool(t *testing.T) {
	w, err := openWalkSpool(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, w)
	pass := streamPass{workspace: w, dir: w.Dir, budget: 1}
	const n = 1000
	w.free = func(string) (uint64, uint64, error) { return 0, 1 << 32, nil }
	if _, err := pass.openRepeatProofs(n); !errors.Is(err, extsort.ErrDiskFull) || !strings.HasPrefix(err.Error(), "disk_full: ") {
		t.Fatalf("repeat preflight: %v", err)
	}
	w.free = nil
	proofs, err := pass.openRepeatProofs(n)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, proofs)
	upload := &uploadEvidence{"B", abcMD5}
	checks := []storedObjectCheck{storedCheckNone, storedCheckOK, storedCheckMismatch, storedCheckMissing}
	for i := range n {
		switch i % 6 {
		case 0:
			continue // unchanged
		case 1:
			err = proofs.save(i, nil) // cleared
		default:
			err = proofs.save(i, &journalVerification{VerifiedAt: time.Unix(1, int64(i)), StoredObjectCheck: checks[i%6-2], Upload: upload})
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	for i := n - 1; i >= 0; i-- {
		original := &journalVerification{Upload: upload}
		line := journalEntryLine{Verification: original}
		if err := proofs.apply(i, &line, "current"); err != nil {
			t.Fatal(err)
		}
		got := line.Verification
		switch i % 6 {
		case 0:
			if got != original {
				t.Fatalf("changed slot %d", i)
			}
		case 1:
			if got != nil {
				t.Fatalf("kept cleared slot %d", i)
			}
		default:
			if got == nil || got.Upload != upload || got.BaseGeneration != "current" || !got.VerifiedAt.Equal(time.Unix(1, int64(i))) || got.StoredObjectCheck != checks[i%6-2] {
				t.Fatalf("slot %d: %+v", i, got)
			}
		}
	}
	if err := proofs.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := w.run.Stat("repeat-proofs"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("repeat file leak: %v", err)
	}
}
