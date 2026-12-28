package backup

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/extsort"
	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func (*checkpointSession) SeedBudgetRemaining() (int64, int64) { return 123, 456 }

func (*checkpointSession) HeadTimeouts() int64 { return 7 }

func TestSeedReporting(t *testing.T) {
	var logs bytes.Buffer
	old := log
	defer func() { log = old }()
	log = slog.New(slog.NewTextHandler(&logs, nil))
	m, _, _ := checkpointManager(t)
	var last RunProgress
	m.SetProgressFn(func(p RunProgress) { last = p })
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(logs.String(), "headTimeouts=7") {
		t.Errorf("missing timeout count: %s", logs.String())
	}
	assertMarker(t, last, true)
	if last.SliceStopReason != "inventory_exhausted" || last.SeedFilesCovered != int64(job.FilesBackedUp) || last.SeedBytesCovered != 3 || last.SeedFilesInventoried != 1 || last.SliceCallsLeft != 123 || last.SliceObjectsLeft != 456 || last.SliceSecondsLeft <= 0 {
		t.Fatalf("%+v", last)
	}
	r := job.SeedResult
	if r == nil || r.Coverage != job.Snapshot.Coverage || r.FilesCovered != 1 || r.BytesCovered != 3 || r.FilesInventoried != 1 || r.BytesInventoried != 3 || r.LiveRoots != 1 || r.StopReason != last.SliceStopReason {
		t.Fatalf("%+v", r)
	}
}

func TestSeedReportingAdoption(t *testing.T) {
	m, p, root := checkpointManager(t)
	createTempFile(t, root, "other", "def")
	defer setUploadConcurrencyForTest(1)()
	p.limit = providers.ErrSeedCallsLimit
	// Preserve the actual publish record as if the helper stopped just
	// before retiring its checkpoint.
	restore := setJournalRemoveFnForTest(func(string) error { return nil })
	job, err := m.RunBackupContext(t.Context(), nil)
	restore()
	if err != nil || job.SeedResult.StopReason != "calls" {
		t.Fatal(job, err)
	}
	p.id = brokeredSecondIssuedID
	p.resume = func(string) (providers.ResumeMode, error) { return providers.ResumeReadOnlyCompletion, nil }
	retry, err := m.RunBackupContext(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	r := retry.SeedResult
	if r == nil || r.Coverage == nil || r.StopReason != "calls" || r.FilesCovered != 1 || r.FilesInventoried != 2 || r.BytesInventoried != 6 {
		t.Fatalf("lost checkpoint on adoption: %+v", r)
	}
}

func TestSeedReportingBaseBalance(t *testing.T) {
	m, p, root := checkpointManager(t)
	id := brokeredJournalID
	dir := SnapshotFile{SourcePath: filepath.Join(root, "folder"), Kind: KindDir}
	link := SnapshotFile{SourcePath: filepath.Join(root, "link"), Kind: KindSymlink, LinkTarget: "folder"}
	storeManifest(t, p.backing, &Snapshot{ID: id, BackupIdentity: m.runBackupIdentity(), Files: []SnapshotFile{dir, link, link}})
	att := attestationOfStored(t, p.backing, id)
	m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
	b := m.config.Seed.Block
	b.BaseSnapshotID, b.BaseManifestSHA256, b.Ordinal, b.BaseEpoch = &id, &att.ManifestSHA256, 2, 1
	var frames []RunProgress
	m.SetProgressFn(func(p RunProgress) { frames = append(frames, p) })
	var delivered *SeedResult
	ctx := WithResultConsumer(t.Context(), func(job *BackupJob, _ error, _ ResultFileIndex) { delivered = job.SeedResult })
	job, err := m.RunBackupContext(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	seenBase := false
	for _, p := range frames {
		if p.SeedFilesCovered == 3 {
			seenBase = true
		}
		if p.SeedFilesCovered >= 3 && p.SeedFilesCoveredOnly != p.SeedFilesCovered-1 {
			t.Fatalf("progress %+v", p)
		}
	}
	if !seenBase || delivered == nil || delivered.FilesCoveredOnly == nil || *delivered.FilesCoveredOnly != 3 || delivered.Outcomes != (seedOutcomes{Carried: 3}) || delivered.FilesCovered != 4 || job.FilesBackedUp != 4 {
		t.Fatalf("job files %d, delivered %+v", job.FilesBackedUp, delivered)
	}
}

func TestSeedReportingSliceClock(t *testing.T) {
	now := time.Unix(1000, 0)
	a := newSeedAdmission(&SeedBlock{SliceMaxSeconds: 3600}, nil, func() time.Time { return now })
	r := seedReporting{admission: a}
	check := func(want int64) {
		t.Helper()
		var p RunProgress
		r.fill(&p)
		if p.SliceSecondsLeft != want {
			t.Fatalf("remaining %d, want %d", p.SliceSecondsLeft, want)
		}
	}
	check(3600)
	now = now.Add(time.Hour)
	check(3600)
	a.started = now
	now = now.Add(time.Minute)
	check(3540)
	now = now.Add(time.Hour)
	check(0)
}

func testPhaseSpace(t *testing.T) {
	// The seed state, inventory, and manifest all reserve the greater of
	// 1 GiB or 2% of the volume. Give every probe the same test volume.
	oldCheck, oldParent, oldSpool := checkSeedSpace, seedParentFreeSpace, fileSpoolFreeSpace
	t.Cleanup(func() { checkSeedSpace, seedParentFreeSpace, fileSpoolFreeSpace = oldCheck, oldParent, oldSpool })
	free := func(string) (uint64, uint64, error) { return 8 << 30, 100 << 30, nil }
	seedParentFreeSpace, fileSpoolFreeSpace = free, free
	checkSeedSpace = func(dir *os.Root, need uint64) error {
		return extsort.CheckSpace(dir.Name(), need, free)
	}
}

func TestSeedSeriesProgress(t *testing.T) {
	testPhaseSpace(t)
	var logs bytes.Buffer
	oldLog := log
	log = slog.New(slog.NewJSONHandler(&logs, nil))
	defer func() { log = oldLog }()
	m, p, root := checkpointManager(t)
	id := brokeredJournalID
	old := SnapshotFile{SourcePath: filepath.Join(root, "old"), BackupPath: "prior/files/old", Size: 41}
	storeManifest(t, p.backing, &Snapshot{ID: id, BackupIdentity: m.runBackupIdentity(), Files: []SnapshotFile{old, {SourcePath: filepath.Join(root, "skip"), BackupPath: "prior/files/skip", Size: 9}}, Size: 50})
	att := attestationOfStored(t, p.backing, id)
	m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
	b := m.config.Seed.Block
	b.BaseSnapshotID, b.BaseManifestSHA256, b.Ordinal, b.BaseEpoch = &id, &att.ManifestSHA256, 2, 1
	var frames []RunProgress
	m.SetProgressFn(func(p RunProgress) { frames = append(frames, p) })
	job, err := m.RunBackupContext(t.Context(), []string{"skip"})
	if err != nil {
		t.Fatal(err)
	}
	checkSliceUploaded(t, job, frames)
	scanned := false
	for _, frame := range frames {
		if frame.Phase == "scanning" && frame.PhaseFiles > 0 && frame.BytesDone == 0 {
			if frame.FilesDone != 0 {
				t.Error("scanned files counted as completed")
			}
			scanned = true
		}
	}
	if !scanned {
		t.Error("missing scan count")
	}
	var phases []string
	for _, p := range frames {
		if len(phases) == 0 || phases[len(phases)-1] != p.Phase {
			phases = append(phases, p.Phase)
		}
	}
	if fmt.Sprint(phases) != "[preparing inventorying scanning uploading publishing]" {
		t.Errorf("phases %v", phases)
	}
	for _, phase := range phases {
		if strings.Count(logs.String(), `"phase":"`+phase+`"`) != 2 || !strings.Contains(logs.String(), `"phase":"`+phase+`","duration"`) {
			t.Errorf("missing start/end duration for %s", phase)
		}
	}
	files, size := int64(1), int64(41)
	seen := map[string]bool{}
	for _, f := range frames {
		if f.SeedPhase == "" {
			continue
		}
		seen[f.SeedPhase] = true
		assertMarker(t, f, true)
		if f.SeedFilesCovered < files || f.SeedBytesCovered < size || f.SeedFilesCovered > 2 || f.SeedBytesCovered > 44 {
			t.Errorf("coverage %s = %d/%d after %d/%d", f.SeedPhase, f.SeedFilesCovered, f.SeedBytesCovered, files, size)
		}
		files, size = f.SeedFilesCovered, f.SeedBytesCovered
	}
	if !seen["inventorying"] || !seen["seeding"] || !seen["publishing"] || files != 2 || size != 44 || files != job.SeedResult.FilesCovered || size != job.SeedResult.BytesCovered {
		t.Fatalf("frames %+v result %+v", frames, job.SeedResult)
	}
}

func TestSeedRunEnd(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	for _, tc := range []struct {
		cause  error
		reason string
	}{{errTestSessionGone, "write session with the Breeze server"}, {errTestDestinationRefused, "destination refused"}} {
		t.Run(tc.reason, func(t *testing.T) {
			m, p, root := checkpointManager(t)
			createTempFile(t, root, "other", "xyz")
			createTempFile(t, root, "third", "xyz")
			p.limit = tc.cause
			var logs bytes.Buffer
			old := log
			defer func() { log = old }()
			log = slog.New(slog.NewTextHandler(&logs, nil))
			_, err := m.RunBackupContext(t.Context(), nil)
			if !errors.Is(err, tc.cause) {
				t.Fatalf("error %v", err)
			}
			for _, want := range []string{tc.reason, "next slice", "filesUploaded=1", "filesFailed=0"} {
				if !strings.Contains(logs.String(), want) {
					t.Errorf("missing %q in %s", want, logs.String())
				}
			}
		})
	}
}

func TestSeedRunEndBudget(t *testing.T) {
	defer setUploadConcurrencyForTest(1)()
	for _, cause := range []error{providers.ErrSeedCallsLimit, providers.ErrSeedObjectsLimit} {
		m, p, root := checkpointManager(t)
		createTempFile(t, root, "other", "xyz")
		p.limit = cause
		var logs bytes.Buffer
		old := log
		log = slog.New(slog.NewTextHandler(&logs, nil))
		job, err := m.RunBackupContext(t.Context(), nil)
		log = old
		if err != nil || job.Snapshot == nil || !strings.Contains(logs.String(), "next slice") || !strings.Contains(logs.String(), "filesUploaded=1") {
			t.Errorf("%v: %v %s", cause, err, logs.String())
		}
	}
}

type delayedSeedEnd struct {
	*checkpointSession
	uploaded chan struct{}
	renewErr error
}

func (p *delayedSeedEnd) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if !strings.Contains(key, "/files/") {
		return p.checkpointSession.UploadWithDigest(ctx, local, key)
	}
	if filepath.Base(local) == "new" {
		d, err := p.checkpointSession.UploadWithDigest(ctx, local, key)
		close(p.uploaded)
		return d, err
	}
	select {
	case <-p.uploaded:
	case <-ctx.Done():
		return providers.UploadDigest{}, ctx.Err()
	}
	if filepath.Base(local) == "a" {
		return providers.UploadDigest{}, &os.PathError{Op: "open", Path: local, Err: os.ErrNotExist}
	}
	return providers.UploadDigest{}, fmt.Errorf("renew: %w", errors.Join(errors.New("attempts spent"), p.renewErr))
}

func TestSeedRunEndOutOfOrder(t *testing.T) {
	defer setUploadConcurrencyForTest(3)()
	m, p, root := checkpointManager(t)
	createTempFile(t, root, "a", "a")
	createTempFile(t, root, "last", "longer")
	m.config.Provider = &delayedSeedEnd{p, make(chan struct{}), lapsedRenewError(t)}
	var logs bytes.Buffer
	old := log
	defer func() { log = old }()
	log = slog.New(slog.NewTextHandler(&logs, nil))
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	run := &streamRun{budget: 256}
	job, err := m.runWithPass(ctx, nil, run)
	if !errors.Is(err, providers.ErrStorageSessionUnavailable) || err.Error() != runEndMessage(err, true, true) || job.ErrorCount != 0 || run.result.failures != 0 || !strings.Contains(logs.String(), "filesUploaded=1 filesFailed=0") {
		t.Fatalf("job=%+v err=%v logs=%s", job, err, logs.String())
	}
}

func TestRunEndGuidance(t *testing.T) {
	if msg := runEndMessage(errors.New("journal read"), true, true); !strings.Contains(msg, "next slice") || strings.Contains(msg, "will resume from") {
		t.Errorf("journal: %s", msg)
	}
	src := t.TempDir()
	a := settledFile(t, src, "a.txt", "alpha")
	staging := t.TempDir()
	ea := journaledEntry(t, a, brokeredJournalID, "alpha")
	backing := continuingIssuer(map[string]string{ea.BackupPath: "alpha"})
	seedVerifiedJournal(t, staging, backupIdentity(backing, []string{src}), brokeredJournalID, brokeredOtherJob, journalEntryLine{SnapshotFile: ea})
	p := &failingDigester{fakeIssuer: backing, err: fmt.Errorf("checking: %w", errors.Join(errTestSessionGone, errors.New("renew")))}
	job, err := brokeredManager(p, src, staging, testJobID).RunBackupContext(t.Context(), nil)
	if !errors.Is(err, errTestSessionGone) || job.Error.Error() != runEndMessage(err, false, true) || !strings.Contains(err.Error(), "write session with the Breeze server") {
		t.Errorf("job=%+v err=%v", job, err)
	}
}

func TestReportSeedBase(t *testing.T) {
	m, provider, root := checkpointManager(t)
	job, err := m.RunBackupContext(t.Context(), []string{"skip", "*.tmp"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name                 string
		excludes             []string
		wantChecks           int
		wantFiles, wantBytes int64
	}{
		{"no excludes", nil, 0, 1, 3},
		{"same set", []string{"*.tmp", "skip"}, 0, 1, 3},
		{"changed set", []string{"new"}, 1, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := testSpool(t)
			c := newSeedCheckpoint(dir, 1024, []string{root}, tc.excludes)
			defer closeDecisionTest(t, c.entries)
			opts := baseSpoolOptions{dir: dir, checkpoint: true}
			att := attestationOfStored(t, provider.backing, job.Snapshot.ID)
			base, why, err := opts.server(t.Context(), provider.backing, job.Snapshot.ID, m.runBackupIdentity(), att)
			if err != nil || why != "" {
				t.Fatalf("reading base: %s %v", why, err)
			}
			defer closeDecisionTest(t, base)
			checks := 0
			if c.exclude != nil {
				base.excluded = func(key, label string) bool {
					checks++
					return c.excluded(key, label)
				}
			}
			var got RunProgress
			if err := reportSeedBase(t.Context(), base, c, func(p RunProgress) { got = p }); err != nil {
				t.Fatal(err)
			}
			assertMarker(t, got, true)
			if got.SeedPhase != "inventorying" || checks != tc.wantChecks || got.SeedFilesCovered != tc.wantFiles || got.SeedBytesCovered != tc.wantBytes {
				t.Fatalf("checks %d, progress %+v", checks, got)
			}
		})
	}
}

func TestReportSeedBasePartial(t *testing.T) {
	dir := testSpool(t)
	b := baseSpoolOptions{dir: dir, checkpoint: true}.builder()
	b.keep(&SnapshotFile{SourcePath: "a", Size: 17})
	// A second row with an out-of-range ordinal leaves the first count known.
	b.keep(&SnapshotFile{SourcePath: "b", Size: 5})
	b.count = 1
	base, _, err := b.finish(&Snapshot{Size: 22}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, base)
	base.excluded = func(string, string) bool { return false }
	var logs bytes.Buffer
	old := log
	defer func() { log = old }()
	log = slog.New(slog.NewTextHandler(&logs, nil))
	var got RunProgress
	if err := reportSeedBase(t.Context(), base, nil, func(p RunProgress) { got = p }); err != nil {
		t.Fatal(err)
	}
	assertMarker(t, got, false)
	if got.SeedPhase != "inventorying" || got.SeedFilesCovered != 1 || got.SeedBytesCovered != 17 || strings.Count(logs.String(), "level=WARN") != 1 {
		t.Fatalf("progress %+v, log %s", got, logs.String())
	}
}

func TestSeedDeadlineClassification(t *testing.T) {
	work, cancel := context.WithCancel(t.Context())
	defer cancel()
	seed := &seedCheckpoint{dispatch: &seedDispatch{work: work, reason: "slice_time"}}
	outcome := fileUploadOutcome{err: fmt.Errorf("upload: %w", context.DeadlineExceeded)}
	if outcome.skipSeedFailure(seed, backupFile{}) {
		t.Error("independent timeout ignored")
	}
	cancel()
	if !outcome.skipSeedFailure(seed, backupFile{}) {
		t.Error("slice cancellation counted as failure")
	}
}

type lostAtPublish struct{ *checkpointSession }

func (p *lostAtPublish) UploadWithDigest(ctx context.Context, local, key string) (providers.UploadDigest, error) {
	if filepath.Base(key) == snapshotManifestKey {
		return providers.UploadDigest{}, fmt.Errorf("publish: %w", errTestSessionGone)
	}
	return p.checkpointSession.UploadWithDigest(ctx, local, key)
}

func TestSeedRunEndAtPublish(t *testing.T) {
	m, p, _ := checkpointManager(t)
	m.config.Provider = &lostAtPublish{p}
	_, err := m.RunBackupContext(t.Context(), nil)
	if !errors.Is(err, errTestSessionGone) || !strings.Contains(err.Error(), "next slice") || strings.Count(err.Error(), "write session with the Breeze server") != 1 {
		t.Fatalf("publish error %v", err)
	}
}

func TestRunEndGuidanceNoJournal(t *testing.T) {
	w, err := openFileSpool(privateStreamStage(t, t.TempDir()), 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, w)
	walk := newWalkSink(w.Dir, 1<<20)
	defer closeDecisionTest(t, walk.sorted)
	files := poolFiles(t, 1)
	if err := walk.add(files[0]); err != nil {
		t.Fatal(err)
	}
	p := newPoolProvider()
	p.hold = func(context.Context, string) error { return errTestSessionGone }
	_, err = createStreamingSnapshot(t.Context(), w, streamPass{provider: p}, walk, nil, nil, nil, &streamResult{})
	if !errors.Is(err, errTestSessionGone) || err.Error() != errTestSessionGone.Error() {
		t.Fatalf("without a checkpoint: %v", err)
	}
}

type waitFrameProvider struct {
	*checkpointSession
	notify func(time.Time)
	frames chan string
}

func (w *waitFrameProvider) SetWriterWaitDeadline(fn func(time.Time)) { w.notify = fn }
func (w *waitFrameProvider) AwaitWriteAccess(ctx context.Context) error {
	if w.notify == nil {
		return errors.New("missing writer progress callback")
	}
	w.notify(time.Unix(123, 0))
	for seen := 0; seen < 2; {
		select {
		case phase := <-w.frames:
			if phase == "waiting_for_previous_writer" {
				seen++
			} else if seen > 0 {
				return errors.New("keepalive lost wait")
			}
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	w.notify(time.Time{})
	return errors.New("end test fence")
}

func TestWriterWaitFrames(t *testing.T) {
	testPhaseSpace(t)
	defer setProgressKeepaliveIntervalForTest(time.Millisecond * 10)()
	for _, seed := range []bool{false, true} {
		m, p, _ := checkpointManager(t)
		if !seed {
			m.config.Seed = nil
		} else {
			id := brokeredJournalID
			storeManifest(t, p.backing, &Snapshot{ID: id, BackupIdentity: m.runBackupIdentity()})
			att := attestationOfStored(t, p.backing, id)
			m.config.BaseSnapshotID, m.config.BaseAttestation = &id, att
			b := m.config.Seed.Block
			b.BaseSnapshotID, b.BaseManifestSHA256, b.Ordinal, b.BaseEpoch = &id, &att.ManifestSHA256, 2, 1
		}
		w := &waitFrameProvider{checkpointSession: p, frames: make(chan string, 20)}
		m.config.Provider = w
		var last RunProgress
		m.SetProgressFn(func(p RunProgress) {
			last = p
			if p.SeedPhase == "waiting_for_previous_writer" {
				if p.WriterWaitUntil != time.Unix(123, 0).UTC().Format(time.RFC3339) {
					t.Errorf("deadline %s", p.WriterWaitUntil)
				}
			} else if p.WriterWaitUntil != "" {
				t.Error("stale deadline")
			}
			select {
			case w.frames <- p.SeedPhase:
			default:
			}
		})
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		_, err := m.RunBackupContext(ctx, nil)
		cancel()
		if last.Phase == "preparing" {
			t.Error("checkpoint preparation already ended before the wait")
		}
		if err == nil || !strings.Contains(err.Error(), "end test fence") || last.SeedPhase == "waiting_for_previous_writer" || w.notify != nil {
			t.Fatalf("seed=%v last=%+v err=%v", seed, last, err)
		}
	}
}

func assertMarker(t *testing.T, p RunProgress, want bool) {
	t.Helper()
	if p.SeedBytesCoveredCumulative != want {
		t.Errorf("marker want %v in %+v", want, p)
	}
}

func TestSeedMarkerUntilMerge(t *testing.T) {
	r := seedReporting{admission: newSeedAdmission(&SeedBlock{}, nil, time.Now)}
	for _, phase := range []string{"inventorying", "", "reconciling", "publishing"} {
		p := RunProgress{SeedPhase: phase}
		r.fill(&p)
		assertMarker(t, p, phase == "publishing")
	}
}

func TestReconcileProgressMarker(t *testing.T) {
	m, p, root := checkpointManager(t)
	if _, err := m.RunBackupContext(t.Context(), nil); err != nil {
		t.Fatal(err)
	}
	base := p.id
	att := attestationOfStored(t, p.backing, base)
	m.config.BaseSnapshotID, m.config.BaseAttestation = &base, att
	b := m.config.Seed.Block
	b.BaseSnapshotID, b.BaseManifestSHA256, b.Ordinal, b.SliceKind = &base, &att.ManifestSHA256, 2, "reconcile"
	p.id = brokeredJournalID
	createTempFile(t, root, "added", "new")
	var frames []RunProgress
	m.SetProgressFn(func(p RunProgress) { frames = append(frames, p) })
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	checkSliceUploaded(t, job, frames)
	var reconciling, published bool
	for _, p := range frames {
		if p.SeedPhase == "publishing" {
			published = true
			assertMarker(t, p, true)
		} else if !published {
			assertMarker(t, p, false)
			reconciling = reconciling || p.SeedPhase == "reconciling"
		}
	}
	if !reconciling || !published {
		t.Fatalf("missing progress frames: %+v", frames)
	}
}

func TestDedupeCheckActivity(t *testing.T) {
	checked := false
	src := createTempFile(t, t.TempDir(), "edited", "after")
	prev := &Snapshot{ID: "prev", Files: []SnapshotFile{{SourcePath: src, BackupPath: "prev/files/edited.gz", Size: 5, ModTime: time.Unix(1, 0), Checksum: digestBytes([]byte("befor")).SHA256}}}
	files := []backupFile{{sourcePath: src, snapshotPath: "edited", size: 5, modTime: time.Unix(2, 0)}}
	var sequence []string
	phases := &runPhases{reporting: &seedReporting{}, report: func(p RunProgress) {
		if p.Phase == "checking" && p.PhaseFiles == 1 && p.BytesDone == 0 {
			if p.FilesDone != 0 {
				t.Error("checked files counted as completed")
			}
			checked = true
		}
		if len(sequence) == 0 || sequence[len(sequence)-1] != p.Phase {
			sequence = append(sequence, p.Phase)
		}
	}}
	phases.start("uploading")
	_, err := createSnapshotWithProgress(t.Context(), &plannerMockProvider{mockProvider: newMockProvider()}, files, phases.progress, nil, prev, nil, func(o *createSnapshotOptions) { o.phases = phases })
	if !checked {
		t.Error("missing check count")
	}
	if err != nil || fmt.Sprint(sequence) != "[uploading checking uploading publishing]" {
		t.Fatalf("activities %v, err %v", sequence, err)
	}
}

func TestStreamingCheckProgressAllReferenced(t *testing.T) {
	defer setProgressThrottleForTest(0)()
	w, err := openFileSpool(privateStreamStage(t, t.TempDir()), 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, w)
	walk := newWalkSink(w.Dir, 4096)
	defer closeDecisionTest(t, walk.sorted)
	builder := baseSpoolOptions{dir: w.Dir, budget: 4096}.builder()
	for _, f := range poolFiles(t, 3) {
		if err := walk.add(f); err != nil {
			t.Fatal(err)
		}
		builder.keep(&SnapshotFile{SourcePath: f.sourcePath, Size: f.size, ModTime: f.modTime, BackupPath: "prior/" + f.snapshotPath})
	}
	base, _, err := builder.finish(&Snapshot{ID: "prior"}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer closeDecisionTest(t, base)
	var counts []int
	phases := &runPhases{reporting: &seedReporting{}, report: func(p RunProgress) {
		if p.Phase == "checking" && p.PhaseFiles > 0 {
			if p.FilesDone != 0 {
				t.Error("checked files counted as completed")
			}
			if p.BytesDone != 0 {
				t.Errorf("check reported %d transferred bytes", p.BytesDone)
			}
			counts = append(counts, p.PhaseFiles)
		}
	}}
	phases.start("uploading")
	var result streamResult
	provider := &plannerMockProvider{mockProvider: newMockProvider()}
	_, err = createStreamingSnapshot(t.Context(), w, streamPass{provider: provider}, walk, base, phases.progress, nil, &result, func(o *createSnapshotOptions) { o.phases = phases })
	if result.reader != nil {
		_ = result.reader.Close()
	}
	if err != nil || result.references != 3 || fmt.Sprint(counts) != "[1 2 3]" {
		t.Fatalf("counts %v references %d err %v", counts, result.references, err)
	}
}

func checkSliceUploaded(t *testing.T, job *BackupJob, frames []RunProgress) {
	t.Helper()
	if job.UploadedBytes == nil || *job.UploadedBytes != 3 {
		t.Errorf("expected three uploaded bytes in job")
	}
	var high int64
	for _, frame := range frames {
		if frame.UploadedBytes != nil {
			high = max(high, *frame.UploadedBytes)
		}
	}
	if high != 3 {
		t.Errorf("uploaded bytes = %d, want 3", high)
	}
}

func TestIncrementalUploadCounts(t *testing.T) {
	for _, mode := range []string{"inmemory", "streaming"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("BREEZE_BACKUP_FILE_PASS", mode)
			root := t.TempDir()
			createTempFile(t, root, "prior", "unchanged")
			m := NewBackupManager(BackupConfig{Paths: []string{root}, StagingDir: t.TempDir(), Provider: newMockProvider(), AgentID: "device"})
			var high int64
			m.SetProgressFn(func(p RunProgress) {
				if p.UploadedBytes != nil {
					high = max(high, *p.UploadedBytes)
				}
			})
			for i, want := range []int64{9, 3, 0} {
				if i == 1 {
					createTempFile(t, root, "added", "new")
				}
				high = 0
				job, err := m.RunBackupContext(t.Context(), nil)
				if err != nil {
					t.Fatal(err)
				}
				if job.UploadedBytes == nil || *job.UploadedBytes != want || high != want || job.BytesBackedUp-job.ReferencedBytes != want {
					t.Fatalf("run %d expected %d uploaded bytes, peak %d, job %+v", i, want, high, job)
				}
			}
		})
	}
}
