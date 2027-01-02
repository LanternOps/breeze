package backup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/storagesession"
)

const closingSlice = 4

type seedScaleSlice struct {
	Entries      int64
	Outcomes     seedOutcomes
	CoverageKind string
	seedScalePhase
	Ordinal, ResolveCalls, Uploads int
	PublishSeconds                 float64
	ManifestBytes                  int64
	MemoryPassed, ManifestPassed   bool
	seedScaleManifest
}

// The fake store retains just the current manifest, streamed to disk.
// Record publication through completion of the manifest PUT.
type scaleStore struct {
	seedScaleTransport
	resolves, uploads atomic.Int64
	lastUpload        atomic.Pointer[seedScaleStamp]
	published         seedScaleStamp
	workspace         string
	publishWorkspace  int64
	part              int
	offset            int64
}

func (s *scaleStore) measurePublish() (err error) {
	if s.workspace != "" && s.part == 0 && s.publishWorkspace == 0 {
		s.publishWorkspace, err = seedScaleWorkspaceBytes(s.workspace)
	}
	return err
}

func (s *scaleStore) RoundTrip(r *http.Request) (*http.Response, error) {
	if path.Base(r.URL.Path) == "objects:resolve" {
		s.resolves.Add(1)
	}
	if r.Method == http.MethodPut && r.URL.Path == "/unpublished" {
		// A small run can write and remove its entire spool between
		// sampler ticks. Measure it while publication still holds it open.
		if err := s.measurePublish(); err != nil {
			return nil, errors.Join(err, r.Body.Close())
		}
		// The writer sends parts sequentially. Rewind a retry to the same
		// offset, even if the preceding PUT only wrote a prefix.
		part := 1
		if raw := r.URL.Query().Get("partNumber"); raw != "" {
			n, err := strconv.Atoi(raw)
			if err != nil || n < 1 || n > 1 && n != s.part && n != s.part+1 {
				return nil, errors.Join(fmt.Errorf("unexpected manifest part %q", raw), r.Body.Close())
			}
			part = n
		}
		f, err := os.OpenFile("base.json", os.O_CREATE|os.O_WRONLY, 0600)
		if err != nil {
			return nil, errors.Join(err, r.Body.Close())
		}
		if part == 1 {
			s.offset = 0
		} else if part != s.part {
			s.offset, err = f.Seek(0, io.SeekEnd)
		}
		if err == nil {
			err = f.Truncate(s.offset)
		}
		if err == nil {
			_, err = f.Seek(s.offset, io.SeekStart)
		}
		if err != nil {
			return nil, errors.Join(err, f.Close(), r.Body.Close())
		}
		s.part = part
		r.Body = struct {
			io.Reader
			io.Closer
		}{io.TeeReader(r.Body, f), r.Body}
		res, err := s.seedScaleTransport.RoundTrip(r)
		s.published = seedScaleNow()
		return res, errors.Join(err, f.Close())
	}
	if name, ok := strings.CutPrefix(r.URL.Path, "/part/"); ok && r.Method == http.MethodPut {
		if err := s.measurePublish(); err != nil {
			return nil, errors.Join(err, r.Body.Close())
		}
		if err := os.MkdirAll("parts", 0700); err != nil {
			return nil, errors.Join(err, r.Body.Close())
		}
		f, err := os.Create(filepath.Join("parts", path.Base(name)))
		if err != nil {
			return nil, errors.Join(err, r.Body.Close())
		}
		r.Body = struct {
			io.Reader
			io.Closer
		}{io.TeeReader(r.Body, f), r.Body}
		res, err := s.seedScaleTransport.RoundTrip(r)
		return res, errors.Join(err, f.Close())
	}
	res, err := s.seedScaleTransport.RoundTrip(r)
	if err == nil && r.Method == http.MethodPut {
		s.uploads.Add(1)
		now := seedScaleNow()
		s.lastUpload.Store(&now)
	}
	return res, err
}

func TestSeedScaleManifestRetry(t *testing.T) {
	t.Chdir(t.TempDir())
	store := &scaleStore{}
	for _, tc := range []struct{ query, body, want string }{
		{"", "one", "one"},
		{"", "one", "one"},
		{"?partNumber=1", "first", "first"},
		{"?partNumber=1", "first", "first"},
		{"?partNumber=2", "last", "firstlast"},
		{"?partNumber=2", "last", "firstlast"},
	} {
		req := httptest.NewRequest(http.MethodPut, "/unpublished"+tc.query, strings.NewReader(tc.body))
		res, err := store.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		if got, err := os.ReadFile("base.json"); err != nil || string(got) != tc.want {
			t.Errorf("PUT %q: got %q, want %q, err=%v", tc.query, got, tc.want, err)
		}
	}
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
	var baseEntries int64
	for ordinal := 1; ordinal <= closingSlice; ordinal++ {
		t.Setenv("BREEZE_BACKUP_ACCEPTANCE_ORDINAL", strconv.Itoa(ordinal))
		s := measureSeedSlice(t, 11).Slices[0]
		s.checkEntries(t, baseEntries)
		baseEntries = s.Entries
		if s.PeakWorkspaceBytes == 0 {
			t.Fatalf("slice %d missed the workspace between sampler ticks", ordinal)
		}
	}
}

func (s seedScaleSlice) checkEntries(t *testing.T, base int64) {
	t.Helper()
	o := s.Outcomes
	if o.Carried+o.Replaced+o.DroppedDeleted+o.DroppedByFilter != base || (s.Ordinal == closingSlice && s.Entries != base) {
		t.Fatalf("base entries %d, slice %+v", base, s)
	}
}

// One rename per hundred files gives a deletion and an addition without
// growing the fixture. Change a separate file's size even on coarse clocks.
func changeSeedScaleTree(t *testing.T, count int) int {
	t.Helper()
	n := max(1, count/100)
	for i := range n {
		old, _ := seedScaleFile(i*100 + 2)
		if err := os.Rename(old, filepath.Join(filepath.Dir(old), fmt.Sprintf("added-%d", i))); err != nil {
			t.Fatal(err)
		}
		changed, size := seedScaleFile(i*100 + 1)
		if err := os.Truncate(changed, size+1); err != nil {
			t.Fatal(err)
		}
	}
	return n
}

func measureSeedSlice(t *testing.T, count int) seedScaleResult {
	ordinal, err := strconv.Atoi(os.Getenv("BREEZE_BACKUP_ACCEPTANCE_ORDINAL"))
	if err != nil || ordinal < 1 || ordinal > closingSlice {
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
	wantKind, limit := checkpointKind, quota
	if ordinal == closingSlice {
		block.SliceKind, wantKind = "reconcile", selectionComplete
		quota = 2 * changeSeedScaleTree(t, count)
		limit = count // leave room to exhaust the walk after the last upload
	}
	var capabilities []string
	if seedScaleSegments() {
		capabilities = append(capabilities, storagesession.CapabilityManifestSegments)
	}
	p := &scaleWriter{newParallelWriterID(t, store, id(ordinal), capabilities...), store, limit}
	stage := privateStreamStage(t, filepath.Dir(root))
	m := seedFixtureManager(p, root, stage, id(ordinal))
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
	store.workspace = filepath.Join(stage, ".breeze-file-spool")
	s.seedScalePhase = measureSeedScalePhase(t, store.workspace, func() {
		job, err := m.runWithPass(t.Context(), nil, &streamRun{result: streamResult{limits: seedScaleLimits(t)}})
		if err != nil || job.Snapshot == nil || job.Snapshot.CoverageKind != wantKind ||
			job.Snapshot.Coverage == nil || job.Snapshot.Coverage.Ordinal != ordinal ||
			job.FilesBackedUp < count*min(ordinal, 3)/3 { // directory metadata can add entries
			t.Fatalf("slice %d: job=%+v err=%v", ordinal, job, err)
		}
		s.CoverageKind = job.Snapshot.CoverageKind
		s.Entries, s.Outcomes = job.SeedResult.FilesCovered, job.SeedResult.Outcomes
		if ordinal == closingSlice && (s.Outcomes.DroppedDeleted != int64(quota/2) || job.ReferencedFiles != count-quota || job.ErrorCount != 0 || job.SeedResult.OutstandingFiles != 0) {
			t.Fatalf("reconcile refs=%d errors=%d result=%+v", job.ReferencedFiles, job.ErrorCount, job.SeedResult)
		}
	})
	s.PeakWorkspaceBytes = max(s.PeakWorkspaceBytes, store.publishWorkspace)
	info, err := os.Stat("base.json")
	if err != nil {
		t.Fatal(err)
	}
	s.ManifestBytes = info.Size()
	if s.ManifestBytes <= 1<<20 {
		data, err := os.ReadFile("base.json")
		if err != nil {
			t.Fatal(err)
		}
		if logical, err := s.read(data); err == nil {
			s.ManifestBytes = logical
		}
	}
	s.Uploads = int(store.uploads.Load())
	s.ResolveCalls = int(store.resolves.Load())
	if last := store.lastUpload.Load(); last != nil {
		s.PublishSeconds = seedScaleSeconds(*last, store.published)
	}
	if s.Uploads != quota || s.ResolveCalls == 0 || s.PublishSeconds <= 0 || s.ManifestBytes == 0 || s.HeapBytes == 0 || s.PeakRSSBytes == 0 || count >= 20000 && s.PeakWorkspaceBytes == 0 {
		t.Fatalf("want %d uploads and complete measurements: %+v", quota, s)
	}
	r := seedScaleResult{
		Pass: "seed", Files: count, BaseFiles: min(count, 2_000_000),
		PeakHeapBytes: s.PeakHeapBytes, PeakRSSBytes: s.PeakRSSBytes, ManifestBytes: s.ManifestBytes,
		seedScaleManifest: s.seedScaleManifest,
	}
	s.MemoryPassed = r.withinBudget()
	s.ManifestPassed, s.HeapPassed, s.RSSPassed = r.ManifestPassed, r.HeapPassed, r.RSSPassed
	r.Slices = []seedScaleSlice{s}
	return r
}
