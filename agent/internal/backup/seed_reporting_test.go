package backup

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

func (*checkpointSession) SeedBudgetRemaining() (int64, int64) { return 123, 456 }

func TestSeedReporting(t *testing.T) {
	m, _, _ := checkpointManager(t)
	var last RunProgress
	m.SetProgressFn(func(p RunProgress) { last = p })
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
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
	job, err := m.RunBackupContext(t.Context(), nil)
	if err != nil || job.SeedResult.StopReason != "calls" {
		t.Fatal(job, err)
	}
	seedBrokeredJournal(t, m.GetStagingDir(), journalIdentity(p, m.config.Paths), job.Snapshot.ID, "job", "")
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
	var delivered *SeedResult
	ctx := WithResultConsumer(t.Context(), func(job *BackupJob, _ error, _ ResultFileIndex) { delivered = job.SeedResult })
	job, err := m.RunBackupContext(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if delivered == nil || delivered.Outcomes != (seedOutcomes{Carried: 3}) || delivered.FilesCovered != 4 || job.FilesBackedUp != 4 {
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
