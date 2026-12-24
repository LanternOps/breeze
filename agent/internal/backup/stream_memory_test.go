package backup

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// The store generates the base during download, discards uploads and never
// retains plans or manifest bytes. Two roots see each source, one quarter
// resumed from verified lines, one quarter referenced and half uploaded.
type memoryStore struct {
	*mockProvider
	digest         providers.UploadDigest
	identity       string
	count, planned int
	sample         func()
}

func memoryEntry(i int, id string) SnapshotFile {
	return SnapshotFile{SourcePath: fmt.Sprintf("tree/%08d", i), BackupPath: fmt.Sprintf("snapshots/%s/files/%08d.gz", id, i), Size: 4, ModTime: time.Unix(1, 0).UTC(), Checksum: digestBytes([]byte("data")).SHA256}
}

func (p *memoryStore) Download(key, local string) (err error) {
	if key != "snapshots/base/manifest.json" {
		return providers.ErrObjectNotFound
	}
	f, err := os.Create(local)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	w := bufio.NewWriter(f)
	enc := json.NewEncoder(w)
	if _, err = fmt.Fprintf(w, `{"id":"base","backupIdentity":%q,"files":[`, p.identity); err != nil {
		return err
	}
	for i := 1; i < p.count/2; i += 4 {
		if i > 1 {
			if err = w.WriteByte(','); err != nil {
				return err
			}
		}
		if err = enc.Encode(memoryEntry(i, "base")); err != nil {
			return err
		}
	}
	if _, err = w.WriteString("]}"); err != nil {
		return err
	}
	return w.Flush()
}

func (p *memoryStore) PrepareUploads(plan []providers.PlannedUpload) {
	p.sample()
	p.planned += len(plan)
}

func (p *memoryStore) UploadWithDigest(_ context.Context, local, key string) (providers.UploadDigest, error) {
	if isManifestPath(key) {
		return digestLocalFile(local)
	}
	if !strings.Contains(key, "/"+longNameDir+"/") {
		return providers.UploadDigest{}, fmt.Errorf("unexpected upload %q", key)
	}
	return p.digest, nil
}

func memoryJournal(t *testing.T, stage, identity string, n int) {
	t.Helper()
	seedVerifiedJournal(t, stage, identity, "current", "")
	f, err := os.OpenFile(filepath.Join(defaultTestJournal(t), journalFileName(identity)), os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := f.Close(); err != nil {
			t.Error(err)
		}
	}()
	w := bufio.NewWriter(f)
	enc := json.NewEncoder(w)
	proof := &journalVerification{BaseGeneration: journalBaseGeneration("current", ""), VerifiedAt: time.Now(), StoredObjectCheck: storedCheckOK}
	for i := 0; i < n/2; i += 4 {
		if err := enc.Encode(journalEntryLine{SnapshotFile: memoryEntry(i, "current"), Verification: proof}); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
}

func memoryHeap() uint64 {
	// Drop sync.Pool victim caches before measuring live spans.
	runtime.GC()
	runtime.GC()
	var stats runtime.MemStats
	runtime.ReadMemStats(&stats)
	return stats.HeapInuse
}

type streamPeaks struct{ walk, join, emission, result, closed uint64 }

func measureStreamingRun(t *testing.T, n int) (peaks streamPeaks) {
	t.Helper()
	stage := t.TempDir()
	paths := []string{"tree", "tree"}
	p := &memoryStore{mockProvider: newMockProvider(), count: n}
	p.listResult[snapshotRootDir] = []string{"snapshots/base/manifest.json"}
	m := NewBackupManager(BackupConfig{Provider: p, AgentID: "device", StagingDir: stage, Paths: paths})
	p.identity = m.runBackupIdentity()
	memoryJournal(t, stage, journalIdentity(p, paths), n)
	prefix := strings.Repeat(strings.Repeat("a", 205)+"/", 5)
	if objectKeyFitsStore(prefix) {
		t.Fatal("prefix fits store")
	}
	// Share one sparse file for the actual stat calls. Its size exercises
	// the byte limit on plans, keeping each sample to 128 uploads and
	// reducing span fragmentation from the temporary decoded decisions.
	dir := t.TempDir()
	// Keep record widths independent of ordinary variations in TMPDIR.
	src := createTempFile(t, dir, strings.Repeat("x", max(1, 95-len(dir))), "")
	if err := os.Truncate(src, 32<<20); err != nil {
		t.Fatal(err)
	}
	var err error
	p.digest, err = digestLocalFile(src)
	if err != nil {
		t.Fatal(err)
	}
	run := &streamRun{budget: 512 << 10}
	run.source = func(w *walkSink) error {
		for root := range 2 {
			for i := range n / 2 {
				e := memoryEntry(i, "current")
				f := backupFile{snapshotPath: fmt.Sprintf("path_%d/%s%08d", root, prefix, i), sourcePath: e.SourcePath, size: e.Size, modTime: e.ModTime}
				if i%4 >= 2 {
					f.originalPath, f.sourcePath, f.size = f.sourcePath, src, p.digest.Size
				}
				if err := w.add(f); err != nil {
					return err
				}
			}
		}
		return nil
	}
	// Sample inside the join's external-sort writes, while its cursors and
	// scratch data are live. Planner callbacks see each full emission window.
	old := fileSpoolFreeSpace
	defer func() { fileSpoolFreeSpace = old }()
	walkProbes, probes := 0, 0
	fileSpoolFreeSpace = func(string) (uint64, uint64, error) {
		if run.walk != nil && run.result.total < n {
			walkProbes++
			if walkProbes%8 == 0 {
				peaks.walk = max(peaks.walk, memoryHeap())
			}
		} else if run.result.total == n && p.planned == 0 {
			probes++
			if probes%16 == 0 {
				peaks.join = max(peaks.join, memoryHeap())
			}
		}
		return 1 << 34, 1 << 34, nil
	}
	// The planner samples while the decision merge is live. Each open run
	// retains a 32 KiB reader and one encoded head (at most extsort.MaxRuns,
	// 64). In a 20k -> 40k probe the live merge grew from 38 to 45 readers:
	// 11.47 B per added file just for buffers, before heads and span rounding.
	// Compaction caps this source of the observed ~14.5 B/file growth.
	// Claim and taint bitmaps still scale in bits per row.
	p.sample = func() { peaks.emission = max(peaks.emission, memoryHeap()) }
	run.consume = func(job *BackupJob, err error, index ResultFileIndex) {
		if err != nil {
			t.Fatal(err)
		}
		if !index.Spilled() || index.Len() != n || job.Snapshot.Files != nil || job.ReferencedFiles != n/4 || p.planned != n/2 || !run.walk.sorted.Spilled() {
			t.Fatalf("files=%d refs=%d planned=%d spill=%t", index.Len(), job.ReferencedFiles, p.planned, index.Spilled())
		}
		if err := index.WriteJSON(io.Discard); err != nil {
			t.Fatal(err)
		}
		peaks.result = memoryHeap()
	}
	job, err := m.runWithPass(t.Context(), nil, run)
	if err != nil {
		t.Fatal(err)
	}
	peaks.closed = memoryHeap()
	runtime.KeepAlive(job)
	runtime.KeepAlive(run)
	return peaks
}

func TestStreamingRunMemory(t *testing.T) {
	// HeapInuse includes every goroutine in this process. Isolate the
	// comparison from previous tests and their race-detector history.
	const child = "BREEZE_STREAM_MEMORY_CHILD"
	if os.Getenv(child) != "1" {
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestStreamingRunMemory$", "-test.v", "-test.count=1")
		cmd.Env = append(os.Environ(), child+"=1")
		out, err := cmd.CombinedOutput()
		t.Logf("isolated streaming measurement:\n%s", out)
		if err != nil || !strings.Contains(string(out), "closed HeapInuse") {
			t.Fatalf("streaming memory comparison failed or did not run: %v", err)
		}
		return
	}

	// Keep scheduler caches comparable. Avoid logging one line per long key.
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(2))
	previous := log
	log = slog.New(slog.DiscardHandler)
	defer func() { log = previous }()
	small, large := measureStreamingRun(t, 20_000), measureStreamingRun(t, 40_000)
	compare := func(t *testing.T, small, large streamPeaks, added, limit uint64) {
		t.Helper()
		check := func(stage string, a, b uint64) {
			t.Logf("%s HeapInuse %d -> %d (%.2f B per added file)", stage, a, b, (float64(b)-float64(a))/float64(added))
			if a == 0 || b == 0 || b > a+limit*added {
				t.Errorf("%s: missing sample or growth above %d B/file", stage, limit)
			}
		}
		check("walk", small.walk, large.walk)
		check("join", small.join, large.join)
		check("emission", small.emission, large.emission)
		check("result", small.result, large.result)
		check("closed", small.closed, large.closed)
	}
	compare(t, small, large, 20_000, 64)
	t.Run("40k-80k", func(t *testing.T) {
		compare(t, large, measureStreamingRun(t, 80_000), 40_000, 24)
	})
}
