package backup

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/vss"
)

// Each dispatch gets a fresh writer and manager. Only the object store,
// private staging tree and the server's promoted base survive a restart.
type seriesServer struct {
	limits                    manifestLimits
	segments                  bool // the session offers manifest_segments_v1
	plain                     bool // no seed block, whatever the mode
	losePart                  int  // lose the acknowledgement of this manifest part
	onPart                    func(context.Context, int) error
	onRoot                    func() error
	ctx                       context.Context // nil uses the test's
	seedNow                   func() time.Time
	mountStat, nameStat       func(string) (os.FileInfo, error)
	readDir                   func(*os.File, int) ([]os.DirEntry, error)
	root, stage, base         string
	defaultState              bool
	overlap                   bool // selected folders overlap, so names repeat
	behindLink                bool // a selected item lies behind a link, which ordinary backups hold too
	extraRoots                []string
	excludes                  []string
	vss                       *fakeVSSProvider // nil reads the live volume
	storage                   func(map[string]string) (map[string]vss.ShadowStorage, error)
	progress                  ProgressFn
	onUpload                  func(ctx context.Context, name string) error // before each file is stored
	stoppable                 bool
	requestStop               func() // asks the running part to stop, as a planned restart does
	cutOff                    func() // ends the running part at once, as a stop of the service does
	onPublish                 func() // before the manifest of a part is stored
	store                     *mockProvider
	att                       *BaseAttestation
	next                      SeedBlock
	attempts, probes, resumes int
	issued                    time.Time
	restart                   func()
	promoted                  map[int]string
	baseCount                 int64
	remaining                 int64 // work left after the last closing part
	withoutLess               int   // closing parts in a row in which it did not shrink
	counted                   bool
	writes                    map[string]int
	partWrites                map[string]int
}

func newSeriesServer(t *testing.T, n int) *seriesServer {
	t.Helper()
	t.Cleanup(setUploadConcurrencyForTest(1))
	root := t.TempDir()
	for i := range n {
		settledFile(t, root, fmt.Sprintf("f%03d", i), strings.Repeat("x", i+1))
	}
	id := "0b7f3c2e-5a1d-4c8e-9f60-000000000001"
	return &seriesServer{
		root: root, stage: privateStreamStage(t, t.TempDir()), store: newMockProvider(),
		promoted: map[int]string{}, writes: map[string]int{}, partWrites: map[string]int{},
		next: SeedBlock{ProtocolVersion: 1, SeriesID: &id, Ordinal: 1, SliceKind: "seed",
			LayoutFingerprint: "layout", FilterFingerprint: "filter",
			SliceMaxSeconds: 3600, StopPublishSeconds: 900, LowWaterFraction: 0.1, ReserveSeconds: 7200},
	}
}

type seriesWriter struct {
	*checkpointSession
	until        time.Time
	remaining    atomic.Int32
	interrupt    func(context.Context) error
	loseManifest bool
	capture      func() error
	timed        bool
	deadline     bool
	pace         time.Duration
	part         func(context.Context, int) error
	parts        int
	onUpload     func(ctx context.Context, name string) error
	onPublish    func()
}

type seriesReceiptKey struct{}

func (p *seriesWriter) WithUploadEvidence(ctx context.Context, fn func(string, string)) context.Context {
	return context.WithValue(ctx, seriesReceiptKey{}, fn)
}

func (p *seriesWriter) CheckDigests(_ context.Context, keys []string, expected func(string) (int64, string, string)) (map[string]bool, error) {
	matches := map[string]bool{}
	for _, k := range keys {
		size, tier, hash := expected(k)
		data, ok := p.backing.files[k]
		matches[k] = ok && int64(len(data)) == size && tier == "A" && digestBytes(data).SHA256 == hash
	}
	return matches, nil
}

// Only manifest parts may be read back whole. Files are proved by HEAD.
func (p *seriesWriter) StoredObjectDigest(ctx context.Context, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/manifest-parts/") {
		return p.fakeIssuer.StoredObjectDigest(ctx, key)
	}
	return p.checkpointSession.StoredObjectDigest(ctx, key)
}

func (p *seriesWriter) TimeUntilDeadline() time.Duration { return time.Until(p.until) }

func (p *seriesWriter) SeedAdmissionError() error {
	if p.remaining.Load() <= 0 {
		return providers.ErrSeedObjectsLimit
	}
	return nil
}

func (p *seriesWriter) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") {
		if p.onUpload != nil {
			if err := p.onUpload(ctx, strings.TrimSuffix(path.Base(key), ".gz")); err != nil {
				return providers.UploadDigest{}, err
			}
		}
		if p.deadline && path.Base(key) == "f001.gz" {
			return providers.UploadDigest{}, context.DeadlineExceeded
		}
		time.Sleep(p.pace)
		if p.timed {
			delay := time.Second
			if path.Base(key) == "large.gz" {
				delay = time.Hour
			}
			select {
			case <-time.After(delay):
			case <-ctx.Done():
				return providers.UploadDigest{}, ctx.Err()
			}
		}
		if p.puts.Load() == 1 && p.interrupt != nil {
			return providers.UploadDigest{}, p.interrupt(ctx)
		}
		if p.remaining.Add(-1) < 0 {
			return providers.UploadDigest{}, providers.ErrSeedObjectsLimit
		}
	}
	if path.Base(key) == snapshotManifestKey && p.onPublish != nil {
		p.onPublish()
		if err := ctx.Err(); err != nil {
			return providers.UploadDigest{}, err
		}
	}
	d, err := p.checkpointSession.UploadWithDigest(ctx, local, key)
	if fn, ok := ctx.Value(seriesReceiptKey{}).(func(string, string)); ok && err == nil {
		fn("A", d.SHA256)
	}
	if err == nil && strings.Contains(key, "/manifest-parts/") && p.part != nil {
		p.parts++
		if err := p.part(ctx, p.parts); err != nil {
			return providers.UploadDigest{}, err
		}
	}
	if err == nil && p.capture != nil && path.Base(key) == snapshotManifestKey {
		if err := p.capture(); err != nil {
			return d, err
		}
		if !p.loseManifest {
			return d, nil
		}
		return providers.UploadDigest{}, errTestSessionGone
	}
	return d, err
}

func (s *seriesServer) run(t *testing.T, limit int32, mode string) (*BackupJob, error) {
	t.Helper()
	if s.restart != nil {
		s.restart()
		s.restart = nil
	}
	s.attempts++
	id := fmt.Sprintf("snapshot-20261128T101500Z-%024x", s.attempts)
	issuer := newFakeIssuer(id)
	issuer.backing, issuer.segments = s.store, s.segments
	p := &seriesWriter{checkpointSession: &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: issuer, t: t, identity: "series-store", single: "A"}}, until: time.Now().Add(24 * time.Hour)}
	p.remaining.Store(limit)
	p.part, p.capture = s.onPart, s.onRoot
	if s.losePart > 0 {
		p.part = func(_ context.Context, n int) error {
			if n == s.losePart {
				return errTestSessionGone
			}
			return nil
		}
	}
	p.onUpload, p.onPublish = s.onUpload, s.onPublish
	b := s.next
	ctx := t.Context()
	if s.ctx != nil {
		ctx = s.ctx
	}
	switch mode {
	case "deadline":
		p.deadline = true
	case "timed":
		p.timed = true
	case "paced":
		// Longer than a tick of the Windows clock, so a rate is measured.
		p.pace = 40 * time.Millisecond
	case "window", "session", "stop":
		end := time.Now().Add(20 * time.Second)

		if mode == "session" {
			p.until = end.Add(time.Duration(b.ReserveSeconds) * time.Second)
		}
		var stop func()
		if mode == "stop" {
			ctx = WithSeedStop(ctx, func(request func()) func() { stop = request; return func() {} })
		}
		p.interrupt = func(ctx context.Context) error {
			if stop != nil {
				stop()
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(20 * time.Minute):
				return fmt.Errorf("missed stop")
			}
		}
	case "object", "takeover-object":
		if mode == "takeover-object" {
			p.resume = func(string) (providers.ResumeMode, error) { return providers.ResumeTakeover, nil }
		}
		s.issued = time.Now()
		capture := s.crashImage(t, true)
		p.interrupt = func(context.Context) error {
			if err := capture(); err != nil {
				// Fixture failures must not enter the upload retry loop.
				t.Error(err)
			}
			return errTestSessionGone
		}
	case "manifest", "promotion":
		// The upload batch already drained, so flight is gone. In the
		// promotion case let the server receive the result, then restart
		// from this pre-cleanup image with the newly promoted base.
		p.capture = s.crashImage(t, false)
		p.loseManifest = mode == "manifest"
	case "takeover":
		p.resume = func(string) (providers.ResumeMode, error) {
			s.resumes++
			if time.Since(s.issued) >= 108*time.Hour {
				return 0, providers.ErrSnapshotNotResumable
			}
			return providers.ResumeTakeover, nil
		}
	case "resume", "adopt", "redelivery":
		p.resume = func(string) (providers.ResumeMode, error) {
			if mode == "adopt" {
				return providers.ResumeReadOnlyCompletion, nil
			}
			return providers.ResumeWrite, nil
		}
	}
	m := seedFixtureManager(p, s.root, s.stage, fmt.Sprintf("0b7f3c2e-5a1d-4c8e-9f60-%012d", b.Ordinal))
	if s.defaultState {
		m.seedJournalForTest = ""
	}
	if mode == "takeover" || mode == "redispatch" || mode == "takeover-object" || mode == "redelivery" {
		m.config.JobID = brokeredOtherJob
	}
	m.config.Paths = append(m.config.Paths, s.extraRoots...)
	if s.vss != nil {
		m.config.VSSEnabled, m.config.VSSProvider = true, s.vss
		if s.storage != nil {
			m.config.VSSProvider = &storageVSSProvider{fakeVSSProvider: s.vss, storage: s.storage}
		}
	}
	m.SetProgressFn(s.progress)
	base := s.base
	m.config.BaseSnapshotID = &base
	m.config.BaseAttestation = s.att
	m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &b}
	if mode == "ordinary" || s.plain {
		m.config.Seed.Block = nil
	}
	if mode == "ordinary without config" {
		m.config.Seed = nil // a server from before backups in parts
	}
	if s.stoppable {
		ctx = WithSeedStop(ctx, func(request func()) func() { s.requestStop = request; return func() {} })
	}
	ctx, s.cutOff = context.WithCancel(ctx)
	defer s.cutOff()
	job, err := m.runWithPass(ctx, s.excludes, &streamRun{result: streamResult{limits: s.limits}, budget: 1024, seedNow: s.seedNow, mountStat: s.mountStat, nameStat: s.nameStat, readDir: s.readDir})
	if mode == "missing" && b.Ordinal > 1 && p.DigestsEnabled() {
		t.Fatal("missing base reached destination preparation")
	}
	s.probes += p.probes
	for _, key := range p.uploadedKeys() {
		if strings.Contains(key, "/files/") {
			s.writes[path.Base(key)]++
		}
		if path.Base(key) == snapshotManifestKey {
			s.writes[key]++
		}
		if strings.Contains(key, "/manifest-parts/") {
			s.partWrites[key]++
		}
	}
	return job, err
}

func (s *seriesServer) promote(t *testing.T, j *BackupJob) *Snapshot {
	t.Helper()
	if j == nil || j.Snapshot == nil || j.SeedResult == nil || j.SeedResult.Block == nil || !reflect.DeepEqual(*j.SeedResult.Block, s.next) {
		return nil
	}
	// marshalSliceSummary emits all scalar counters (including zeros)
	// when coverage is present. The CLI wire tests check field presence.
	r := j.SeedResult
	c := r.Coverage
	kind := j.Snapshot.CoverageKind
	if kind != checkpointKind && (kind != "selection_complete" || s.next.SliceKind != "reconcile") {
		return nil
	}
	if j.SeedDecline != nil || c == nil ||
		c.CaptureStartedAt.IsZero() || c.CaptureEndedAt.IsZero() || c.CaptureEndedAt.Before(c.CaptureStartedAt) {
		return nil
	}
	switch r.StopReason {
	case "slice_time", "hard_stop", "session_time", "calls", "objects", "inventory_exhausted", "stop_requested", "disk_full", "base_unavailable":
	default:
		return nil
	}
	o := r.Outcomes
	if min(r.FilesCovered, r.BytesCovered, r.FilesInventoried, r.BytesInventoried,
		r.UnknownSubtrees, r.OutstandingFiles, r.LiveRoots, r.BytesRemaining, o.Carried, o.Replaced, o.DroppedDeleted, o.DroppedByFilter) < 0 ||
		o.Carried+o.Replaced+o.DroppedDeleted+o.DroppedByFilter != s.baseCount {
		return nil
	}
	id := j.Snapshot.ID
	statement := decodeAttestation(t, j)
	if !reflect.DeepEqual(statement.ParentSnapshotID, s.next.BaseSnapshotID) || statement.SnapshotID != id || !reflect.DeepEqual(statement.DispatchedBaseSnapshotID, s.next.BaseSnapshotID) {
		return nil
	}
	assertObjectsMatchStorage(t, s.store, statement)
	att := attestationOfStored(t, s.store, id)
	var wire Snapshot
	if err := json.Unmarshal(storedLogical(t, s.store, id), &wire); err != nil {
		t.Fatal(err)
	}
	if len(wire.Files) == 0 || wire.BaseSnapshotID != s.base || wire.ID != id || wire.CoverageKind != kind || wire.Coverage == nil ||
		!c.CaptureStartedAt.Equal(wire.Coverage.CaptureStartedAt) ||
		!c.CaptureEndedAt.Equal(wire.Coverage.CaptureEndedAt) || c.InventoryComplete != wire.Coverage.InventoryComplete ||
		wire.Coverage.Ordinal != s.next.Ordinal || !sameSeedSeries(wire.Coverage.SeriesID, s.next.SeriesID) ||
		j.SeedResult.FilesCovered != int64(len(wire.Files)) || j.SeedResult.BytesCovered != wire.Size {
		return nil
	}
	if s.next.SliceKind == "reconcile" && (c.CutoffAt == nil || wire.Coverage.CutoffAt == nil || !c.CutoffAt.Equal(*wire.Coverage.CutoffAt)) {
		return nil
	}
	seen := map[string]bool{}
	var size int64
	for _, f := range wire.Files {
		if seen[f.SourcePath] && !s.overlap {
			t.Fatalf("duplicate %q", f.SourcePath)
		}
		seen[f.SourcePath] = true
		if f.Kind != "" {
			if f.BackupPath != "" || f.Size != 0 {
				t.Fatalf("contentless entry %+v", f)
			}
			continue
		}
		data, ok := s.store.files[f.BackupPath]
		if !ok || digestBytes(data).SHA256 != f.Checksum || int64(len(data)) != f.Size {
			t.Fatalf("unbacked entry %+v", f)
		}
		size += f.Size
	}
	if size != wire.Size {
		t.Fatalf("manifest size %d, objects %d", wire.Size, size)
	}
	if s.promoted[s.next.Ordinal] != "" {
		t.Fatal("double promotion")
	}
	s.promoted[s.next.Ordinal] = id
	s.baseCount = int64(len(wire.Files))
	if s.next.SliceKind == "reconcile" && kind == checkpointKind {
		// As promotionFields in backupSeedPromotion.ts counts. The server
		// stops a series at three.
		if s.withoutLess++; !s.counted || r.BytesRemaining < s.remaining {
			s.withoutLess = 0
		}
		s.remaining, s.counted = r.BytesRemaining, true
	}
	s.base, s.att = id, att
	s.next.BaseSnapshotID = &id
	s.next.BaseManifestSHA256 = &att.ManifestSHA256
	s.next.Ordinal++
	s.next.BaseEpoch++
	s.next.WindowClosesAt = nil
	s.next.SliceMaxSeconds = 28800
	return &wire
}

func (s *seriesServer) slice(t *testing.T, limit int32, mode, reason string) *Snapshot {
	t.Helper()
	if mode == "window" || mode == "timed" {
		end := time.Now().Add(20 * time.Second)
		s.next.WindowClosesAt = &end
		s.next.SliceMaxSeconds = 20
	}
	j, err := s.run(t, limit, mode)
	if err != nil {
		t.Fatal(err)
	}
	if reason != "" && j.SeedResult.StopReason != reason {
		t.Fatalf("stop %q want %q", j.SeedResult.StopReason, reason)
	}
	wire := s.promote(t, j)
	if wire == nil {
		t.Fatalf("rejected slice %d: %+v", s.next.Ordinal, j.SeedResult)
	}
	return wire
}

// Clean series have one PUT per file and manifest. A lost result can
// leave orphan objects and manifests. Only promotions are unique there.
func (s *seriesServer) once(t *testing.T, n int) {
	t.Helper()
	claims := map[int]string{}
	files := 0
	for k, count := range s.writes {
		if count != 1 {
			t.Fatalf("%s written %d times", k, count)
		}
		if path.Base(k) != snapshotManifestKey {
			files++
			continue
		}
		var snapshot Snapshot
		if err := json.Unmarshal(storedLogical(t, s.store, path.Base(path.Dir(k))), &snapshot); err != nil || snapshot.Coverage == nil {
			t.Fatalf("missing checkpoint %s: %v", k, err)
		}
		ordinal := snapshot.Coverage.Ordinal
		if prior := claims[ordinal]; prior != "" {
			t.Fatalf("ordinal %d claimed by %s and %s", ordinal, prior, k)
		}
		claims[ordinal] = k
	}
	if len(claims) != s.next.Ordinal-1 {
		t.Fatalf("claims %v, next %d", claims, s.next.Ordinal)
	}
	if files != n {
		t.Fatalf("wanted %d payloads, writes %v", n, s.writes)
	}
}

func TestSeedSeriesBoundaries(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := newSeriesServer(t, 11)
		start := time.Now()
		for i, hour := range []int{0, 25, 109, 169} {
			time.Sleep(time.Until(start.Add(time.Duration(hour) * time.Hour)))
			wire := s.slice(t, 3, "", "")
			if s.probes != []int{1, 1, 1, 2}[i] {
				t.Fatalf("hour %d probes %d", hour, s.probes)
			}
			if wire.Size != int64([]int{6, 21, 45, 66}[i]) {
				t.Fatalf("hour %d size %d", hour, wire.Size)
			}
		}
		s.once(t, 11)
	})
}

func TestSeedSeriesInterrupt(t *testing.T) {
	for mode, reason := range map[string]string{"window": "hard_stop", "session": "session_time", "stop": "stop_requested"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := newSeriesServer(t, 3)
				if first := s.slice(t, 3, mode, reason); first.Size != 1 {
					t.Fatal(first.Size)
				}
				if last := s.slice(t, 3, "", ""); last.Size != 6 {
					t.Fatal(last.Size)
				}
				s.once(t, 3)
			})
		})
	}
}

func TestSeedSeriesRecovery(t *testing.T) {
	for _, mode := range []string{"object", "manifest", "promotion", "missing"} {
		t.Run(mode, func(t *testing.T) {
			s := newSeriesServer(t, 4)
			j, err := s.run(t, 2, mode)
			if mode != "missing" && s.restart == nil {
				t.Fatal("missing crash image", mode)
			}
			if mode == "object" || mode == "manifest" {
				if err == nil || len(s.writes) == 0 {
					t.Fatalf("did not interrupt %s: %v %v", mode, err, s.writes)
				}
				retry := "resume"
				if mode == "manifest" {
					retry = "adopt"
				}
				j, err = s.run(t, 2, retry)
			}
			if err != nil {
				t.Fatal(err)
			}
			if j.SeedResult == nil || j.SeedResult.Block == nil {
				t.Fatal("missing result")
			}
			valid := j.SeedResult.Block
			wrong := "other"
			for _, alter := range []func(*SeedBlock){
				func(b *SeedBlock) { b.BaseEpoch++ },
				func(b *SeedBlock) { b.Ordinal++ },
				func(b *SeedBlock) { b.SeriesID = &wrong },
			} {
				bad := *valid
				alter(&bad)
				j.SeedResult.Block = &bad
				if s.promote(t, j) != nil {
					t.Fatalf("accepted wrong dispatch echo %+v", bad)
				}
			}
			j.SeedResult.Block = valid
			if s.promote(t, j) == nil || s.promote(t, j) != nil {
				t.Fatal("expected exactly one promotion")
			}
			if mode == "missing" {
				delete(s.store.files, s.att.ManifestKey)
				before := len(s.writes)
				if _, err := s.run(t, 4, "missing"); err == nil || !strings.Contains(err.Error(), "base_unavailable") || len(s.writes) != before {
					t.Fatal("full fallback", err, s.writes)
				}
				return
			}
			if s.next.Ordinal != 2 || s.next.BaseEpoch != 1 || s.base != j.Snapshot.ID {
				t.Fatal("wrong post-promotion dispatch", s.next)
			}
			if last := s.slice(t, 4, "", ""); last.Size != 10 || last.BaseSnapshotID != j.Snapshot.ID {
				t.Fatal(last.Size)
			}
			s.once(t, 4)
		})
	}
}

// The writer grant expires at 24 h. The broker can still grant a later
// job the same prefix until 108 h. At seven days even asking is too late.
func TestSeedSeriesTakeover(t *testing.T) {
	for _, hours := range []int{25, 109, 169} {
		t.Run(fmt.Sprint(hours), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := newSeriesServer(t, 3)
				if _, err := s.run(t, 3, "object"); err == nil || len(s.writes) != 1 {
					t.Fatalf("first PUT: %v %v", err, s.writes)
				}
				time.Sleep(time.Duration(hours) * time.Hour)
				wire := s.slice(t, 3, "takeover", "")
				if wire.Size != 6 || s.resumes != map[int]int{25: 1, 109: 1, 169: 0}[hours] {
					t.Fatalf("size=%d resume calls=%d", wire.Size, s.resumes)
				}
				// The first PUT must be repeated only when the prefix is no
				// longer writable. No manifest can claim that abandoned object.
				for _, f := range wire.Files {
					if f.Kind == "" && !strings.HasPrefix(f.BackupPath, path.Join(snapshotRootDir, wire.ID)+"/") {
						t.Fatal("referenced abandoned prefix", f.BackupPath)
					}
				}
				if hours > 108 {
					if s.writes["f000.gz"] != 2 {
						t.Fatal(s.writes)
					}
					s.writes["f000.gz"]--
				}
				s.once(t, 3)
			})
		})
	}
}

func TestFileBackupExcludedFolder(t *testing.T) {
	for _, pattern := range []string{"g19/d1999/**", "d1999"} {
		t.Run(pattern, func(t *testing.T) {
			s := newSeriesServer(t, 4)
			dir := filepath.Join(s.root, "g19", "d1999")
			child := createTempFileIn(t, dir, "data", "old")
			if err := os.Chmod(dir, 0700); err != nil {
				t.Fatal(err)
			}
			first := s.slice(t, 20, "", "inventory_exhausted")
			check := func(snap *Snapshot, want bool) {
				t.Helper()
				found := map[string]bool{}
				for _, f := range snap.Files {
					found[f.SourcePath] = true
				}
				if found[child] != want || (!want && found[dir]) {
					t.Errorf("paths %v, want subtree present %v", found, want)
				}
			}
			check(first, true)
			s.next.FilterFingerprint = "exclude-folder"
			s.excludes = []string{pattern}
			check(s.slice(t, 20, "", ""), false)
			s.next.SliceKind = "reconcile"
			check(s.slice(t, 20, "", ""), false)
			j, err := s.run(t, 20, "ordinary")
			if err != nil {
				t.Fatal(err)
			}
			var wire Snapshot
			att := attestationOfStored(t, s.store, j.Snapshot.ID)
			if err := json.Unmarshal(s.store.files[att.ManifestKey], &wire); err != nil {
				t.Fatal(err)
			}
			check(&wire, false)
		})
	}
}
