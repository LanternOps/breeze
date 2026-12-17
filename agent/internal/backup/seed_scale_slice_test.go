package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

type seedScaleSlice struct {
	seedScalePhase
	Ordinal, ResolveCalls, Uploads int
	PublishSeconds                 float64
	ManifestBytes                  int64
	MemoryPassed, ManifestPassed   bool
}

// The fake store retains just the current manifest, streamed to disk.
// Record publication through completion of the manifest PUT.
type scaleStore struct {
	seedScaleTransport
	resolves, uploads atomic.Int64
	lastUpload        atomic.Pointer[time.Time]
	published         time.Time
}

func (s *scaleStore) RoundTrip(r *http.Request) (*http.Response, error) {
	if path.Base(r.URL.Path) == "objects:resolve" {
		s.resolves.Add(1)
	}
	if r.Method == http.MethodPut && r.URL.Path == "/unpublished" {
		// The writer sends multipart parts in order above 100 MiB.
		flags := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
		if !s.published.IsZero() {
			flags = os.O_WRONLY | os.O_APPEND
		}
		f, err := os.OpenFile("base.json", flags, 0600)
		if err != nil {
			return nil, errors.Join(err, r.Body.Close())
		}
		r.Body = struct {
			io.Reader
			io.Closer
		}{io.TeeReader(r.Body, f), r.Body}
		res, err := s.seedScaleTransport.RoundTrip(r)
		s.published = time.Now()
		return res, errors.Join(err, f.Close())
	}
	res, err := s.seedScaleTransport.RoundTrip(r)
	if err == nil && r.Method == http.MethodPut {
		s.uploads.Add(1)
		now := time.Now()
		s.lastUpload.Store(&now)
	}
	return res, err
}

type scaleWriter struct {
	*storagesession.WriteProvider
	store *scaleStore
	quota int
}

func (p *scaleWriter) ProbeDigests(context.Context) (string, string, error) { return "B", "", nil }

// Limit each grant before admission. The file pass drains the previous
// grant before it asks for the next one, regardless of worker count.
func (p *scaleWriter) SeedPlanLimit() int {
	return min(p.WriteProvider.SeedPlanLimit(), max(0, p.quota-int(p.store.uploads.Load())))
}

func (p *scaleWriter) SeedAdmissionError() error {
	if p.store.uploads.Load() >= int64(p.quota) {
		return providers.ErrSeedObjectsLimit
	}
	return p.WriteProvider.SeedAdmissionError()
}

// Exercise the measured path on a non-divisible count in CI. RSS verdicts
// need fresh processes and are enforced by TestSeedScale only.
func TestSeedScaleThreeSlices(t *testing.T) {
	t.Chdir(t.TempDir())
	for ordinal := 1; ordinal <= 3; ordinal++ {
		t.Setenv("BREEZE_BACKUP_ACCEPTANCE_ORDINAL", strconv.Itoa(ordinal))
		measureSeedSlice(t, 11)
	}
}

func measureSeedSlice(t *testing.T, count int) seedScaleResult {
	ordinal, err := strconv.Atoi(os.Getenv("BREEZE_BACKUP_ACCEPTANCE_ORDINAL"))
	if err != nil || ordinal < 1 || ordinal > 3 {
		t.Fatal("bad ordinal")
	}
	root, err := filepath.Abs(seedScaleRoot)
	if err != nil {
		t.Fatal(err)
	}
	if ordinal == 1 {
		seedScaleFixture(t, root, count, 0, 0)
	}
	series := "scale"
	id := func(n int) string { return fmt.Sprintf("snapshot-00000000-0000-4000-8000-%012d", n+1) }
	block := &SeedBlock{
		SeriesID: &series, Ordinal: ordinal, BaseEpoch: ordinal - 1, SliceKind: "seed",
		ProtocolVersion: 1, LayoutFingerprint: "layout", FilterFingerprint: "filter",
	}
	store := &scaleStore{}
	quota := count*ordinal/3 - count*(ordinal-1)/3
	p := &scaleWriter{newParallelWriterID(t, store, id(ordinal)), store, quota}
	stage := privateStreamStage(t, filepath.Dir(root))
	m := brokeredManager(p, root, stage, id(ordinal))
	m.config.Seed = &SeedConfig{ConfigID: "scale", Block: block}
	if ordinal > 1 {
		base := id(ordinal - 1)
		d, err := digestLocalFile("base.json")
		if err != nil {
			t.Fatal(err)
		}
		store.baseKey = path.Join(snapshotRootDir, base, snapshotManifestKey)
		m.config.BaseSnapshotID = &base
		m.config.BaseAttestation = &BaseAttestation{ManifestKey: store.baseKey, ManifestSHA256: d.SHA256, ManifestSize: d.Size}
		block.BaseSnapshotID = &base
		block.BaseManifestSHA256 = &d.SHA256
	}
	s := seedScaleSlice{Ordinal: ordinal}
	s.seedScalePhase = measureSeedScalePhase(t, filepath.Join(stage, ".breeze-file-spool"), func() {
		job, err := m.runWithPass(t.Context(), nil, &streamRun{})
		if err != nil || job.Snapshot == nil || job.Snapshot.CoverageKind != checkpointKind ||
			job.Snapshot.Coverage == nil || job.Snapshot.Coverage.Ordinal != ordinal ||
			job.FilesBackedUp < count*ordinal/3 { // directory metadata can add entries
			t.Fatalf("slice %d: job=%+v err=%v", ordinal, job, err)
		}
	})
	info, err := os.Stat("base.json")
	if err != nil {
		t.Fatal(err)
	}
	s.ManifestBytes = info.Size()
	s.Uploads = int(store.uploads.Load())
	s.ResolveCalls = int(store.resolves.Load())
	if last := store.lastUpload.Load(); last != nil {
		s.PublishSeconds = store.published.Sub(*last).Seconds()
	}
	if s.Uploads != quota || s.ResolveCalls == 0 || s.PublishSeconds <= 0 || s.ManifestBytes == 0 || s.HeapBytes == 0 || s.PeakRSSBytes == 0 || count >= 20000 && s.PeakWorkspaceBytes == 0 {
		t.Fatalf("want %d uploads and complete measurements: %+v", quota, s)
	}
	r := seedScaleResult{
		Pass: "seed", Files: count, BaseFiles: min(count, 2_000_000),
		PeakHeapBytes: s.PeakHeapBytes, PeakRSSBytes: s.PeakRSSBytes, ManifestBytes: s.ManifestBytes,
	}
	s.MemoryPassed = r.withinBudget()
	s.ManifestPassed, s.HeapPassed, s.RSSPassed = r.ManifestPassed, r.HeapPassed, r.RSSPassed
	r.Slices = []seedScaleSlice{s}
	return r
}
