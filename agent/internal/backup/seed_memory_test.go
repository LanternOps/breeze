package backup

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// The fake broker must retain neither manifest during measurement.
type seedMemorySession struct {
	*checkpointSession
	identity string
	n        int
}

func (p *seedMemorySession) Download(key, local string) (err error) {
	if key != "snapshots/"+brokeredJournalID+"/manifest.json" {
		return providers.ErrObjectNotFound
	}
	s := &Snapshot{ID: brokeredJournalID, BackupIdentity: p.identity}
	f, err := os.Create(local)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, f.Close()) }()
	w := bufio.NewWriter(f)
	sink, err := newManifestSink(w, s)
	if err != nil {
		return err
	}
	for i := range p.n {
		if err := sink.Append(memoryEntry(i, brokeredJournalID)); err != nil {
			return err
		}
	}
	if err := sink.Finish(s); err != nil {
		return err
	}
	return w.Flush()
}

func (p *seedMemorySession) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if isManifestPath(key) {
		return digestLocalFile(local)
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func measureSeedHeap(t *testing.T, n int, kind string) uint64 {
	t.Helper()
	m, p, root := checkpointManager(t)
	session := &seedMemorySession{p, m.runBackupIdentity(), n - 1}
	m.config.Provider = session
	base := brokeredJournalID
	key := "snapshots/" + base + "/manifest.json"
	tmp := filepath.Join(t.TempDir(), "base")
	if err := session.Download(key, tmp); err != nil {
		t.Fatal(err)
	}
	d, err := digestLocalFile(tmp)
	if err != nil {
		t.Fatal(err)
	}
	m.config.BaseSnapshotID = &base
	m.config.BaseAttestation = &BaseAttestation{ManifestKey: key, ManifestSHA256: d.SHA256, ManifestSize: d.Size}
	b := m.config.Seed.Block
	b.SliceKind = kind
	b.Ordinal, b.BaseSnapshotID, b.BaseManifestSHA256 = 2, &base, &d.SHA256
	run := &streamRun{budget: 512 << 10}
	run.source = func(w *walkSink) error {
		for i := range n - 1 {
			f := memoryEntry(i, base)
			if err := w.add(backupFile{sourcePath: f.SourcePath, snapshotPath: fmt.Sprintf("path_0/%08d", i), size: f.Size, modTime: f.ModTime}); err != nil {
				return err
			}
		}
		return w.add(backupFile{sourcePath: filepath.Join(root, "new"), snapshotPath: "path_0/new", size: 3})
	}
	var heap uint64
	run.consume = func(job *BackupJob, err error, index ResultFileIndex) {
		if err != nil {
			t.Fatal(err)
		}
		if kind == "reconcile" && job.Snapshot.CoverageKind != selectionComplete {
			t.Fatal("missing closing reconcile")
		}
		if !run.walk.sorted.Spilled() || !index.Spilled() || index.Len() != n || job.ReferencedFiles != n-1 || !p.published.Load() {
			t.Fatalf("spill=%v files=%d refs=%d published=%v", index.Spilled(), index.Len(), job.ReferencedFiles, p.published.Load())
		}
		heap = memoryHeap()
		runtime.KeepAlive(index)
		runtime.KeepAlive(job)
	}
	if _, err := m.runWithPass(t.Context(), nil, run); err != nil {
		t.Fatal(err)
	}
	runtime.KeepAlive(run)
	return heap
}

func TestSeedSliceMemory(t *testing.T) {
	const child = "BREEZE_SEED_MEMORY_CHILD"
	if os.Getenv(child) != "1" {
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestSeedSliceMemory$", "-test.v", "-test.count=1")
		cmd.Env = append(os.Environ(), child+"=1")
		out, err := cmd.CombinedOutput()
		t.Logf("%s", out)
		if err != nil || !strings.Contains(string(out), "seed HeapInuse") || !strings.Contains(string(out), "reconcile HeapInuse") {
			t.Fatalf("isolated measurement failed or did not run: %v", err)
		}
		return
	}
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(2))
	for _, kind := range []string{"seed", "reconcile"} {
		a, b := measureSeedHeap(t, 10_000, kind), measureSeedHeap(t, 20_000, kind)
		t.Logf("%s HeapInuse %d -> %d (%.2f B/file)", kind, a, b, (float64(b)-float64(a))/10_000)
		if a == 0 || b == 0 || b > a+64*10_000 {
			t.Fatal("missing sample or growth above 64 B/file")
		}
	}
}
