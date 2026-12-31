package backup

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

type constantStore struct {
	*fakeIssuer
	digest providers.UploadDigest
	reads  *atomic.Int64
	slow   string // this object is answered only once the others are far ahead
}

func (p constantStore) StoredObjectDigest(_ context.Context, key string) (providers.UploadDigest, error) {
	p.reads.Add(1)
	for end := time.Now().Add(time.Minute); key == p.slow && p.reads.Load() < resumeCheckAhead-resumeCheckWindow && time.Now().Before(end); {
		time.Sleep(10 * time.Millisecond)
	}
	return p.digest, nil
}

func (p constantStore) PrepareDownloads([]string) {}

// TestResumeCheckMemory prints the peak heap of the check pass. Every entry reads
// the same file, so the number of files costs no disk. Set
// BREEZE_RESUME_CHECK_MEMORY_FILES to run it, and BREEZE_RESUME_CHECK_MEMORY_SLOW
// to hold back the first object until the bound on the entries ahead is reached.
func TestResumeCheckMemory(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("BREEZE_RESUME_CHECK_MEMORY_FILES"))
	if n <= 0 {
		t.Skip("set BREEZE_RESUME_CHECK_MEMORY_FILES to measure")
	}
	defer debug.SetGCPercent(debug.SetGCPercent(10))
	dir := t.TempDir()
	src := settledFile(t, dir, "src", "abcd")
	info, err := os.Stat(src)
	if err != nil {
		t.Fatal(err)
	}
	digest := digestBytes([]byte("abcd"))
	path := filepath.Join(dir, "journal")
	j, _, err := createFreshJournalWithID(testJournalPath(t, path), "memory", checkFixtureID)
	if err != nil {
		t.Fatal(err)
	}
	w, err := openWalkSpool(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, w)
	walk := newWalkSink(w.Dir, 0)
	defer closeDecisionTest(t, walk.sorted)
	for i := range n {
		name := fmt.Sprintf("C:/Users/someone/Documents/a folder with a name/%05d/a file with a name %09d.txt", i/1000, i)
		if err := walk.add(backupFile{sourcePath: src, originalPath: name, snapshotPath: name[3:], size: 4, modTime: info.ModTime()}); err != nil {
			t.Fatal(err)
		}
		if err := j.appendLine(SnapshotFile{SourcePath: src, OriginalPath: name, BackupPath: "snapshots/" + checkFixtureID + "/files/" + name[3:] + ".gz", Size: 4, ModTime: info.ModTime(), Checksum: digest.SHA256}); err != nil {
			t.Fatal(err)
		}
	}
	j.header.VerifyStoredEntries = true
	if err := j.rewriteHeader(); err != nil {
		t.Fatal(err)
	}
	j.Abandon()
	j, resumed, err := openSpoolingJournal(testJournalPath(t, path), "memory", time.Hour, w, 0)
	if err != nil || !resumed {
		t.Fatal(resumed, err)
	}
	defer j.Abandon()
	stop, peak := make(chan struct{}), make(chan uint64)
	go func() {
		var most uint64
		for {
			select {
			case <-stop:
				peak <- most
				return
			case <-time.After(20 * time.Millisecond):
				var m runtime.MemStats
				runtime.ReadMemStats(&m)
				most = max(most, m.HeapAlloc)
			}
		}
	}()
	started := time.Now()
	p := constantStore{fakeIssuer: newFakeIssuer(checkFixtureID), digest: digest, reads: new(atomic.Int64)}
	if os.Getenv("BREEZE_RESUME_CHECK_MEMORY_SLOW") != "" {
		p.slow = "snapshots/" + checkFixtureID + "/files/Users/someone/Documents/a folder with a name/00000/a file with a name 000000000.txt.gz"
	}
	s, err := (streamPass{dir: w.Dir, workspace: w, id: checkFixtureID, provider: p, journal: j}).join(t.Context(), walk, nil)
	close(stop)
	most := <-peak
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, s)
	if s.resumedCount != n {
		t.Fatalf("reused %d of %d", s.resumedCount, n)
	}
	t.Logf("%d files in %s, peak heap %.1f MiB", n, time.Since(started).Round(time.Second), float64(most)/(1<<20))
}
