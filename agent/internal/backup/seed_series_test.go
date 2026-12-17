package backup

import (
	"context"
	"encoding/json"
	"fmt"
	"path"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// Each dispatch gets a fresh writer and manager. Only the object store,
// private staging tree and the server's promoted base survive a restart.
type seriesServer struct {
	root, stage, base         string
	store                     *mockProvider
	att                       *BaseAttestation
	next                      SeedBlock
	attempts, probes, resumes int
	issued                    time.Time
	writes                    map[string]int
}

func newSeriesServer(t *testing.T, n int) *seriesServer {
	t.Helper()
	t.Cleanup(setUploadConcurrencyForTest(1))
	root := t.TempDir()
	for i := range n {
		settledFile(t, root, fmt.Sprintf("f%03d", i), strings.Repeat("x", i+1))
	}
	id := "series"
	return &seriesServer{
		root: root, stage: privateStreamStage(t, t.TempDir()), store: newMockProvider(), writes: map[string]int{},
		next: SeedBlock{ProtocolVersion: 1, SeriesID: &id, Ordinal: 1, SliceKind: "seed",
			LayoutFingerprint: "layout", FilterFingerprint: "filter", ReserveSeconds: 60},
	}
}

type seriesWriter struct {
	*checkpointSession
	until        time.Time
	remaining    atomic.Int32
	interrupt    func(context.Context) error
	loseManifest bool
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

func (p *seriesWriter) TimeUntilDeadline() time.Duration { return time.Until(p.until) }

func (p *seriesWriter) SeedAdmissionError() error {
	if p.remaining.Load() <= 0 {
		return providers.ErrSeedObjectsLimit
	}
	return nil
}

func (p *seriesWriter) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if strings.Contains(key, "/files/") {
		if p.puts.Load() == 1 && p.interrupt != nil {
			return providers.UploadDigest{}, p.interrupt(ctx)
		}
		if p.remaining.Add(-1) < 0 {
			return providers.UploadDigest{}, providers.ErrSeedObjectsLimit
		}
	}
	d, err := p.checkpointSession.UploadWithDigest(ctx, local, key)
	if fn, ok := ctx.Value(seriesReceiptKey{}).(func(string, string)); ok && err == nil {
		fn("A", d.SHA256)
	}
	if err == nil && p.loseManifest && path.Base(key) == snapshotManifestKey {
		return providers.UploadDigest{}, errTestSessionGone
	}
	return d, err
}

func (s *seriesServer) run(t *testing.T, limit int32, mode string) (*BackupJob, error) {
	t.Helper()
	s.attempts++
	id := fmt.Sprintf("snapshot-20261128T101500Z-%024x", s.attempts)
	issuer := newFakeIssuer(id)
	issuer.backing = s.store
	p := &seriesWriter{checkpointSession: &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: issuer, t: t, identity: "series-store", single: "A"}}, until: time.Now().Add(24 * time.Hour)}
	p.remaining.Store(limit)
	b := s.next
	ctx := t.Context()
	switch mode {
	case "window", "session", "stop":
		end := time.Now().Add(20 * time.Second)

		if mode == "session" {
			p.until = end.Add(time.Minute)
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
			case <-time.After(time.Minute):
				return fmt.Errorf("missed stop")
			}
		}
	case "object":
		s.issued = time.Now()
		p.interrupt = func(context.Context) error { return errTestSessionGone }
	case "manifest":
		p.loseManifest = true
	case "takeover":
		p.resume = func(string) (providers.ResumeMode, error) {
			s.resumes++
			if time.Since(s.issued) >= 108*time.Hour {
				return 0, providers.ErrSnapshotNotResumable
			}
			return providers.ResumeTakeover, nil
		}
	case "resume", "adopt":
		p.resume = func(string) (providers.ResumeMode, error) {
			if mode == "adopt" {
				return providers.ResumeReadOnlyCompletion, nil
			}
			return providers.ResumeWrite, nil
		}
	}
	m := brokeredManager(p, s.root, s.stage, fmt.Sprintf("0b7f3c2e-5a1d-4c8e-9f60-%012d", b.Ordinal))
	if mode == "takeover" {
		m.config.JobID = brokeredOtherJob
	}
	base := s.base
	m.config.BaseSnapshotID = &base
	m.config.BaseAttestation = s.att
	m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &b}
	job, err := m.runWithPass(ctx, nil, &streamRun{budget: 1024})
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
	}
	return job, err
}

func (s *seriesServer) promote(t *testing.T, j *BackupJob) *Snapshot {
	t.Helper()
	if j == nil || j.Snapshot == nil || j.SeedResult == nil || j.SeedResult.Block == nil || !reflect.DeepEqual(*j.SeedResult.Block, s.next) {
		return nil
	}
	id := j.Snapshot.ID
	statement := decodeAttestation(t, j)
	if statement.SnapshotID != id || !reflect.DeepEqual(statement.DispatchedBaseSnapshotID, s.next.BaseSnapshotID) {
		return nil
	}
	assertObjectsMatchStorage(t, s.store, statement)
	att := attestationOfStored(t, s.store, id)
	var wire Snapshot
	if err := json.Unmarshal(s.store.files[att.ManifestKey], &wire); err != nil {
		t.Fatal(err)
	}
	if wire.ID != id || wire.CoverageKind != checkpointKind || wire.Coverage == nil ||
		wire.Coverage.Ordinal != s.next.Ordinal || !sameSeedSeries(wire.Coverage.SeriesID, s.next.SeriesID) ||
		j.SeedResult.FilesCovered != int64(len(wire.Files)) || j.SeedResult.BytesCovered != wire.Size {
		return nil
	}
	seen := map[string]bool{}
	var size int64
	for _, f := range wire.Files {
		if seen[f.SourcePath] {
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
	s.base, s.att = id, att
	s.next.BaseSnapshotID = &id
	s.next.BaseManifestSHA256 = &att.ManifestSHA256
	s.next.Ordinal++
	s.next.BaseEpoch++
	s.next.WindowClosesAt = nil
	return &wire
}

func (s *seriesServer) slice(t *testing.T, limit int32, mode, reason string) *Snapshot {
	t.Helper()
	if mode == "window" {
		end := time.Now().Add(20 * time.Second)
		s.next.WindowClosesAt = &end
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
		if err := json.Unmarshal(s.store.files[k], &snapshot); err != nil || snapshot.Coverage == nil {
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
			if wire.Size != int64([]int{6, 21, 45, 66}[i]) {
				t.Fatalf("hour %d size %d", hour, wire.Size)
			}
		}
		s.once(t, 11)
		if s.probes != 2 {
			t.Fatalf("digest probes %d, want first and after seven days", s.probes)
		}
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
	for _, mode := range []string{"object", "manifest", "promotion", "lost-ack", "missing"} {
		t.Run(mode, func(t *testing.T) {
			s := newSeriesServer(t, 4)
			j, err := s.run(t, 2, mode)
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
			if s.promote(t, j) == nil {
				t.Fatal("promotion failed")
			}
			if mode == "lost-ack" && s.promote(t, j) != nil {
				t.Fatal("promoted stale result")
			}
			if mode == "missing" {
				delete(s.store.files, s.att.ManifestKey)
				before := len(s.writes)
				if _, err := s.run(t, 4, "missing"); err == nil || !strings.Contains(err.Error(), "base_unavailable") || len(s.writes) != before {
					t.Fatal("full fallback", err, s.writes)
				}
				return
			}
			if last := s.slice(t, 4, "", ""); last.Size != 10 {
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
