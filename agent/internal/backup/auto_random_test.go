package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"math/rand"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
	"github.com/breeze-rmm/agent/internal/backup/vss"
)

type fuzzProvider struct {
	*fakeIssuer
	mu              sync.Mutex
	until           time.Time
	quota           int            // file uploads left before the local objects limit; <0 unlimited
	fail            map[string]int // base name -> number of failures (99 = always)
	crashAt         int            // op number at which the process dies; 0 never
	stopAt          int            // op number at which a stop is requested
	request         func()
	crash           func()
	dead            bool
	ops             int
	published       bool
	lostAck         bool
	puts            map[string]int
	disabled        bool
	shadows         *trialShadows
	uploaded        int64
	deliveries      int
	deliveredStatus string
	memoryPass      bool
	deliveredBytes  int64
	progressBytes   int64
	retryProgress   *int64
}

func (p *fuzzProvider) DigestStorageIdentity() string                        { return "fuzz" }
func (p *fuzzProvider) DigestCapable() bool                                  { return true }
func (p *fuzzProvider) ProbeDigests(context.Context) (string, string, error) { return "A", "A", nil }
func (p *fuzzProvider) EnableDigests(string, string) error                   { return nil }
func (p *fuzzProvider) DigestsEnabled() bool                                 { return false }
func (p *fuzzProvider) TimeUntilDeadline() time.Duration                     { return time.Until(p.until) }
func (p *fuzzProvider) CheckDigests(context.Context, []string, func(string) (int64, string, string)) (map[string]bool, error) {
	return nil, errors.New("unexpected head")
}

func (p *fuzzProvider) EnableSeedBudget(float64) error { return nil }
func (p *fuzzProvider) DisableSeedBudget() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.disabled, p.quota = true, -1
}

func (p *fuzzProvider) op() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.dead {
		return errTestSessionGone
	}
	p.ops++
	if p.stopAt != 0 && p.ops == p.stopAt && p.request != nil {
		p.request()
	}
	if p.crashAt != 0 && p.ops == p.crashAt {
		p.dead = true
		p.crash()
		return errTestSessionGone
	}
	return nil
}

func (p *fuzzProvider) StoredObjectDigest(ctx context.Context, key string) (providers.UploadDigest, error) {
	if err := p.op(); err != nil {
		return providers.UploadDigest{}, err
	}
	return p.fakeIssuer.StoredObjectDigest(ctx, key)
}

func (p *fuzzProvider) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if ctx.Err() != nil {
		return providers.UploadDigest{}, ctx.Err()
	}
	file := strings.Contains(key, "/files/")
	if file || isManifestPath(key) {
		if err := p.op(); err != nil {
			return providers.UploadDigest{}, err
		}
	} else {
		p.mu.Lock()
		dead := p.dead
		p.mu.Unlock()
		if dead {
			return providers.UploadDigest{}, errTestSessionGone
		}
	}
	if file {
		p.mu.Lock()
		if n := p.fail[path.Base(key)]; n > 0 {
			if n < 99 {
				p.fail[path.Base(key)]--
			}
			p.mu.Unlock()
			return providers.UploadDigest{}, errors.New("status 500")
		}
		if p.quota == 0 {
			p.mu.Unlock()
			return providers.UploadDigest{}, providers.ErrSeedObjectsLimit
		}
		if p.quota > 0 {
			p.quota--
		}
		p.mu.Unlock()
	}
	if err := ctx.Err(); err != nil {
		return providers.UploadDigest{}, err
	}
	d, err := p.fakeIssuer.UploadWithDigest(ctx, local, key)
	if err == nil && (file || isManifestPath(key)) {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.puts != nil {
			p.puts[key]++
		}
		if file {
			p.uploaded += d.Size
		} else {
			p.published = true
			if p.lostAck {
				p.dead = true
				p.crash()
				return providers.UploadDigest{}, errTestSessionGone
			}
		}
	}
	return d, err
}

type fuzzPlanner struct{ *fuzzProvider }

func (fuzzPlanner) PrepareUploads([]providers.PlannedUpload) {}

func fuzzTree(t *testing.T, r *rand.Rand, root string, n int) {
	dirs := []string{"", "a", "a/b", "c", "Zed", "c/d d"}
	for range n {
		name := path.Join(dirs[r.Intn(len(dirs))], fmt.Sprintf("%c%02d", 'a'+rune(r.Intn(26)), r.Intn(40)))
		fuzzWrite(t, r, filepath.Join(root, name))
	}
}

func fuzzWrite(t *testing.T, r *rand.Rand, name string) {
	if err := os.MkdirAll(filepath.Dir(name), 0755); err != nil {
		return
	}
	if info, err := os.Lstat(name); err == nil && !info.Mode().IsRegular() {
		return
	}
	size := r.Intn(12)
	if r.Intn(8) == 0 {
		size = 0
	}
	b := make([]byte, size)
	for i := range b {
		b[i] = byte('a' + r.Intn(26))
	}
	if err := os.WriteFile(name, b, 0644); err != nil {
		t.Fatal(err)
	}
	at := time.Unix(1700000000+int64(r.Intn(1<<20)), 0)
	if err := os.Chtimes(name, at, at); err != nil {
		t.Fatal(err)
	}
}

func fuzzMutate(t *testing.T, r *rand.Rand, root string) {
	var files []string
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			files = append(files, p)
		}
		return nil
	})
	for _, f := range files {
		switch r.Intn(9) {
		case 0:
			_ = os.Remove(f)
		case 1:
			fuzzWrite(t, r, f)
		case 2: // same content, new time
			at := time.Unix(1710000000+int64(r.Intn(1<<20)), 0)
			_ = os.Chtimes(f, at, at)
		case 3:
			_ = os.Rename(f, f+"-moved")
		case 4: // file becomes a directory
			if r.Intn(4) == 0 {
				_ = os.Remove(f)
				fuzzWrite(t, r, filepath.Join(f, "inner"))
			}
		case 5:
			_ = os.Chmod(f, 0600)
		case 6:
			if r.Intn(3) == 0 {
				_ = os.Remove(f)
				_ = os.Symlink("target", f)
			}
		case 7:
			if r.Intn(3) == 0 {
				_ = os.Link(f, f+"-hard")
			}
		}
	}
	if r.Intn(5) == 0 {
		_ = os.RemoveAll(filepath.Join(root, "c"))
	}
	if r.Intn(5) == 0 {
		_ = os.Rename(filepath.Join(root, "a"), filepath.Join(root, "renamed"))
	}
	fuzzTree(t, r, root, r.Intn(8))
}

type fuzzWorld struct {
	t     *testing.T
	roots []string
	stage string
	store *mockProvider
	n     int
	base  string
	att   *BaseAttestation
}

type trialShadows struct {
	fakeVSSProvider
	onRelease func()
}

func (v *trialShadows) ReleaseShadowCopy(session *vss.VSSSession) error {
	err := v.fakeVSSProvider.ReleaseShadowCopy(session)
	if v.onRelease != nil {
		v.onRelease()
	}
	return err
}

type fuzzOpts struct {
	lostAck         bool
	block           *SeedBlock
	fault           *trialFault
	observe         bool
	auto            bool
	quota           int
	fail            map[string]int
	crashAt, stopAt int
	workers         int
	planner         bool
	job             string
	takeover        bool
	budget          int
}

func (w *fuzzWorld) run(o fuzzOpts) (*BackupJob, *Snapshot, *fuzzProvider, error) {
	t := w.t
	w.n++
	id := fmt.Sprintf("snapshot-20261128T101500Z-%024x", w.n)
	is := newFakeIssuer(id)
	is.backing = w.store
	p := &fuzzProvider{fakeIssuer: is, puts: map[string]int{}, lostAck: o.lostAck, until: time.Now().Add(24 * time.Hour), quota: o.quota, fail: o.fail, crashAt: o.crashAt, stopAt: o.stopAt}
	p.resume = func(string) (providers.ResumeMode, error) {
		if o.takeover {
			return providers.ResumeTakeover, nil
		}
		return providers.ResumeWrite, nil
	}
	image := ""
	p.crash = func() {
		image = privateStreamStage(t, t.TempDir())
		if err := os.CopyFS(image, crashStageFS{os.DirFS(w.stage)}); err != nil {
			t.Error(err)
		}
		_ = filepath.WalkDir(image, func(q string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() {
				return os.Chmod(q, 0700)
			}
			return os.Chmod(q, 0600)
		})
	}
	var prov providers.BackupProvider = p
	if o.planner {
		prov = fuzzPlanner{p}
	}
	m := seedFixtureManager(prov, w.roots[0], w.stage, o.job)
	m.config.Paths = w.roots
	base := w.base
	m.config.BaseSnapshotID, m.config.BaseAttestation = &base, w.att
	m.config.Seed = &SeedConfig{ConfigID: "cfg"}
	if o.block != nil {
		m.config.Seed.Block = o.block
	} else if o.auto {
		m.config.Seed.Block = &SeedBlock{ProtocolVersion: 1, AutoSlice: true, Ordinal: 1, SliceKind: "reconcile", LayoutFingerprint: "layout", FilterFingerprint: "filter",
			SliceMaxSeconds: 28800, StopPublishSeconds: 900, LowWaterFraction: 0.1, ReserveSeconds: 7200, BaseSnapshotID: &base, BaseManifestSHA256: &w.att.ManifestSHA256}
	}
	defer setUploadConcurrencyForTest(o.workers)()
	ctx := WithSeedStop(t.Context(), func(f func()) func() { p.mu.Lock(); p.request = f; p.mu.Unlock(); return func() {} })
	run := &streamRun{budget: o.budget, resumePlain: true}
	if o.observe || o.fault != nil {
		p.shadows = &trialShadows{fakeVSSProvider: fakeVSSProvider{session: &vss.VSSSession{ID: "shadow", ShadowPaths: map[string]string{}}}}
		m.config.VSSEnabled, m.config.VSSProvider = true, p.shadows
		run.consume = func(j *BackupJob, _ error, index ResultFileIndex) {
			p.memoryPass = index == nil
			p.deliveries++
			p.deliveredStatus, p.deliveredBytes = j.Status, *j.UploadedBytes
		}
		m.SetProgressFn(func(progress RunProgress) {
			if p.disabled && progress.Phase == "preparing" {
				p.retryProgress = progress.UploadedBytes
			}
			if progress.UploadedBytes != nil {
				p.progressBytes = *progress.UploadedBytes
			}
		})
		if o.fault != nil {
			var cancel context.CancelFunc
			ctx, cancel = context.WithCancel(ctx)
			defer cancel()
			defer o.fault.install(run, p, cancel)()
		}
	}
	job, err := m.runWithPass(ctx, nil, run)
	if v := p.shadows; v != nil && (v.createCalls != v.releaseCalls || p.deliveries != 1 || len(executionGuard) != 0) {
		t.Errorf("shadows %d/%d, deliveries %d, locks %d", v.createCalls, v.releaseCalls, p.deliveries, len(executionGuard))
	}
	if image != "" {
		w.stage = image
	}
	var s *Snapshot
	if job != nil && job.Snapshot != nil {
		raw, ok := w.store.files[path.Join(snapshotRootDir, job.Snapshot.ID, snapshotManifestKey)]
		if ok {
			s = new(Snapshot)
			if e := json.Unmarshal(raw, s); e != nil {
				t.Fatal(e)
			}
		}
	}
	return job, s, p, err
}

func comparisonKey(f SnapshotFile, prefix string, ignoreMode bool) string {
	if ignoreMode {
		f.Mode, f.ModeBits = 0, 0
	}
	ref := "own"
	if f.HasContent() && !strings.HasPrefix(f.BackupPath, prefix) {
		ref = f.BackupPath
	}
	if !f.HasContent() {
		ref = "-"
	}
	return fmt.Sprintf("%s|%s|%s|%d|%s|%s|%o|%o|%s", journalEntryKey(f), f.Kind, f.LinkTarget, f.Size, f.Checksum, f.ModTime.UTC().Format(time.RFC3339Nano), f.Mode, f.ModeBits, ref)
}

func fuzzIteration(t *testing.T, seed int64) {
	r := rand.New(rand.NewSource(seed))
	ignoreMode := false
	fuzzKey := func(f SnapshotFile, prefix string) string { return comparisonKey(f, prefix, ignoreMode) }
	defer SetUploadRetryDelaysForTest(0)()
	root := t.TempDir()
	fuzzTree(t, r, root, 4+r.Intn(30))
	createTempFile(t, root, "anchor", "anchor")
	roots := []string{root}
	if r.Intn(3) == 0 {
		if err := os.MkdirAll(filepath.Join(root, "a"), 0755); err != nil {
			t.Fatal(err)
		}
		createTempFileIn(t, filepath.Join(root, "a"), "keep", "keep")
		roots = append(roots, filepath.Join(root, "a"))
	}
	w := newTrialWorld(t, roots...)
	budget := []int{256, 4096, 1 << 20}[r.Intn(3)]
	workers := []int{1, 2, 8}[r.Intn(3)]
	planner := r.Intn(2) == 0
	var base Snapshot
	if err := json.Unmarshal(w.store.files[path.Join(snapshotRootDir, w.base, snapshotManifestKey)], &base); err != nil {
		t.Fatal(err)
	}
	for range 1 + r.Intn(2) {
		fuzzMutate(t, r, root)
	}
	if len(roots) > 1 {
		if _, err := os.Stat(roots[1]); err != nil {
			createTempFileIn(t, roots[1], "keep", "keep")
		}
	}
	fail := map[string]int{}
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			switch r.Intn(14) {
			case 0:
				fail[filepath.Base(p)+".gz"] = 1
			case 1:
				fail[filepath.Base(p)+".gz"] = 99
			}
		}
		return nil
	})
	delete(fail, "anchor.gz")
	// Ordinary oracle on a private copy of the store and the state folder.
	ref := &fuzzWorld{t: t, roots: roots, stage: privateStreamStage(t, t.TempDir()), store: newMockProvider(), base: w.base, att: w.att, n: 1000}
	ref.store.files = maps.Clone(w.store.files)
	oj, reference, op, err := ref.run(fuzzOpts{quota: -1, fail: maps.Clone(fail), workers: workers, planner: planner, job: "job-o", budget: budget})
	if err != nil || reference == nil {
		t.Fatalf("oracle: %v", err)
	}
	job := "11111111-2222-3333-4444-000000000001"
	desc := fmt.Sprintf("seed %d workers %d planner %t budget %d", seed, workers, planner, budget)
	attempts := r.Intn(3)
	takeover := false
	for a := range attempts {
		auto := r.Intn(4) != 0
		crash := 1 + r.Intn(op.ops+1)
		desc += fmt.Sprintf(" crash(auto=%t at %d takeover=%t)", auto, crash, takeover)
		j, s, p, err := w.run(fuzzOpts{auto: auto, quota: -1, fail: maps.Clone(fail), crashAt: crash, workers: workers, planner: planner, job: job, takeover: takeover, budget: budget})
		if err == nil && s != nil && p.dead && !p.published {
			t.Fatalf("%s: published after death %+v", desc, j)
		}
		if err == nil {
			break // it finished before the crash point
		}
		if r.Intn(2) == 0 {
			job = fmt.Sprintf("11111111-2222-3333-4444-%012d", 100+a)
			takeover = true
		} else {
			takeover = false
		}
		if r.Intn(3) == 0 {
			fuzzMutate(t, r, root)
			if len(roots) > 1 {
				if _, err := os.Stat(roots[1]); err != nil {
					createTempFileIn(t, roots[1], "keep", "keep")
				}
			}
			ref = &fuzzWorld{t: t, roots: roots, stage: privateStreamStage(t, t.TempDir()), store: newMockProvider(), base: w.base, att: w.att, n: 2000 + 10*a}
			ref.store.files = maps.Clone(w.store.files)
			for k := range ref.store.files {
				if !strings.Contains(k, w.base) {
					delete(ref.store.files, k)
				}
			}
			oj, reference, op, err = ref.run(fuzzOpts{quota: -1, fail: maps.Clone(fail), workers: workers, planner: planner, job: "job-o", budget: budget})
			if err != nil || reference == nil {
				t.Fatalf("oracle: %v", err)
			}
			desc += " mutated"
			ignoreMode = true // a resumed entry keeps the metadata of its journal line, also in ordinary runs
		}
	}
	quota, stopAt := -1, 0
	switch r.Intn(4) {
	case 0, 1:
		quota = r.Intn(op.ops + 1)
	case 2:
		stopAt = 1 + r.Intn(op.ops+1)
	}
	auto := r.Intn(5) != 0
	if !auto {
		quota, stopAt = -1, 0
	}
	// A crashed attempt of the same job may have been resumed already.
	desc += fmt.Sprintf(" final(auto=%t quota=%d stopAt=%d takeover=%t)", auto, quota, stopAt, takeover)
	j, s, p, err := w.run(fuzzOpts{auto: auto, quota: quota, fail: maps.Clone(fail), stopAt: stopAt, workers: workers, planner: planner, job: job, takeover: takeover, budget: budget})
	if err != nil {
		if auto && stopAt > 0 && errors.Is(err, errBackupStopped) && j.Status == jobStatusStopped && s == nil && !p.published {
			return
		}
		t.Errorf("%s: %v", desc, err)
		return
	}
	bad := func(format string, args ...any) {
		t.Errorf("%s:\n  %s", desc, fmt.Sprintf(format, args...))
	}
	if s == nil {
		if auto && j.SeedResult != nil && j.SeedResult.StopReason != "" {
			return
		}
		bad("no snapshot: %+v", j)
		return
	}
	prefix := "snapshots/" + s.ID + "/"
	oprefix := "snapshots/" + reference.ID + "/"
	for _, f := range s.Files {
		if !f.HasContent() {
			continue
		}
		data, ok := w.store.files[f.BackupPath]
		if !ok {
			bad("%s references missing object %s", journalEntryKey(f), f.BackupPath)
			continue
		}
		if digestBytes(data).SHA256 != f.Checksum || int64(len(data)) != f.Size {
			bad("%s object differs from its entry", journalEntryKey(f))
		}
	}
	fit := auto && j.SeedResult.Fit
	if !auto || fit || s.CoverageKind == "" {
		if auto && !fit && j.SeedDecline == nil {
			bad("ordinary snapshot without a fit: %+v", j.SeedResult)
		}
		var got, want []string
		for _, f := range s.Files {
			got = append(got, fuzzKey(f, prefix))
		}
		for _, f := range reference.Files {
			want = append(want, fuzzKey(f, oprefix))
		}
		if !slices.Equal(got, want) {
			var d []string
			for _, g := range got {
				if !slices.Contains(want, g) {
					d = append(d, "+"+strings.TrimPrefix(g, root))
				}
			}
			for _, g := range want {
				if !slices.Contains(got, g) {
					d = append(d, "-"+strings.TrimPrefix(g, root))
				}
			}
			bad("complete snapshot differs from the ordinary one (order only: %t)\n   %s\nerrors %d/%d warn %q", len(d) == 0, strings.Join(d, "\n   "), j.ErrorCount, oj.ErrorCount, j.Warning)
		}
		if j.ErrorCount != oj.ErrorCount || s.IncompleteFiles != reference.IncompleteFiles || j.Status != oj.Status {
			bad("errors %d/%d incomplete %d/%d status %s/%s", j.ErrorCount, oj.ErrorCount, s.IncompleteFiles, reference.IncompleteFiles, j.Status, oj.Status)
		}
		return
	}
	if s.CoverageKind != checkpointKind {
		bad("kind %s", s.CoverageKind)
	}
	// Checkpoint: each path has either its new entry or its base entry.
	type pair struct{ old, new map[string]bool }
	all := map[string]*pair{}
	at := func(k string) *pair {
		if all[k] == nil {
			all[k] = &pair{map[string]bool{}, map[string]bool{}}
		}
		return all[k]
	}
	for _, f := range base.Files {
		at(journalEntryKey(f)).old[fuzzKey(f, prefix)] = true
	}
	for _, f := range reference.Files {
		at(journalEntryKey(f)).new[fuzzKey(f, oprefix)] = true
	}
	seen := map[string]bool{}
	for _, f := range s.Files {
		k := journalEntryKey(f)
		seen[k] = true
		p := all[k]
		if p == nil {
			bad("unknown entry %s", k)
			continue
		}
		e := fuzzKey(f, prefix)
		if !p.new[e] && !p.old[e] {
			bad("%s mixes old and new:\n  %s\n old %v\n new %v", k, e, p.old, p.new)
		}
		if _, err := os.Lstat(k); err != nil {
			bad("resurrected %s", k)
		}
	}
	for k, p := range all {
		if seen[k] {
			continue
		}
		info, err := os.Lstat(k)
		if err != nil {
			continue
		}
		if len(p.old) > 0 && len(p.new) > 0 {
			bad("lost base entry %s (%s)", k, info.Mode())
			continue
		}
	}
	if j.SeedResult.StopReason == "" || j.SeedResult.StopReason == "inventory_exhausted" {
		bad("checkpoint with stop reason %q", j.SeedResult.StopReason)
	}
}

// Set BREEZE_AUTO_SLICE_TRIALS to exercise a longer deterministic sequence.
func TestAutoSliceRandomComparison(t *testing.T) {
	// Keep the fixed seed order. Leave room for the last pair on a busy
	// machine. An explicit count always replays exactly that many pairs.
	start := time.Now()
	n := 128
	v := os.Getenv("BREEZE_AUTO_SLICE_TRIALS")
	if v != "" {
		var err error
		n, err = strconv.Atoi(v)
		if err != nil || n <= 0 {
			t.Fatalf("invalid trial count %q", v)
		}
	}
	for i := int64(1); i <= int64(n); i++ {
		t.Run(fmt.Sprint(i), func(t *testing.T) { fuzzIteration(t, i) })
		t.Run(fmt.Sprintf("series-%d", i), func(t *testing.T) { fuzzSeriesIteration(t, i) })
		if v == "" && time.Since(start) >= 18*time.Second {
			t.Logf("compared %d pairs of ordinary and series trials", i)
			break
		}
	}
}
