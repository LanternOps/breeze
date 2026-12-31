package backup

import (
	"context"
	"encoding/json"
	"errors"
	"path"
	"strings"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// An ordinary upload has no seed receipt. The next writer must compare
// the actual stored bytes before continuing another job's snapshot.
type plainReplayWriter struct {
	*seriesWriter
	readErr error
}

func (p *plainReplayWriter) StoredObjectDigest(ctx context.Context, key string) (providers.UploadDigest, error) {
	if p.readErr != nil {
		return providers.UploadDigest{}, p.readErr
	}
	return p.fakeIssuer.StoredObjectDigest(ctx, key)
}

func TestAutoSliceJournalTakeover(t *testing.T) {
	for _, mode := range []string{"ordinary", "auto", "same-job", "series", "upgrade", "changed", "missing", "calls", "objects", "auto-calls"} {
		t.Run(mode, func(t *testing.T) {
			s := newSeriesServer(t, 1)
			seriesID := s.next.SeriesID
			autoTrial(t, s)
			source := settledFile(t, s.root, "new", "abc")
			block := s.next
			writer := func(snapshot, job string) (*BackupManager, *plainReplayWriter) {
				issuer := newFakeIssuer(snapshot)
				issuer.backing = s.store
				p := &plainReplayWriter{seriesWriter: &seriesWriter{
					checkpointSession: &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: issuer, t: t, identity: "series-store", single: "A"}},
					until:             time.Now().Add(24 * time.Hour),
				}}
				p.remaining.Store(10)
				m := seedFixtureManager(p, s.root, s.stage, job)
				m.config.BaseSnapshotID, m.config.BaseAttestation = &s.base, s.att
				m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &block}
				return m, p
			}
			first, p := writer(brokeredJournalID, "0b7f3c2e-5a1d-4c8e-9f60-000000000003")
			if mode == "upgrade" {
				first.config.Seed = nil
			}
			interrupted := errors.New("test interruption after journal append")
			run := &streamRun{budget: 1024}
			run.result.checkpoint = func(saved bool, _ SnapshotFile) error {
				if saved {
					return interrupted
				}
				return nil
			}
			if _, err := first.runWithPass(t.Context(), nil, run); !errors.Is(err, interrupted) || manifestPublished(p.fakeIssuer, brokeredJournalID) {
				t.Fatalf("expected interruption before publication: %v", err)
			}
			// Exercise the non-spooling reader used on fallback or downgrade.
			j, resumed, err := openSnapshotJournal(s.stage, journalIdentity(p, first.config.Paths), journalMaxAge)
			if err != nil || !resumed {
				t.Fatalf("journal not readable: resumed=%t err=%v", resumed, err)
			}
			j.Abandon()
			entry, ok := j.entries[source]
			if !ok || len(j.entries) != 1 || entry.SeedRoot != "" || entry.CapturedLive || len(j.verifications) != 0 || j.header.FormatVersion != 2 {
				t.Errorf("expected one plain upload in a v2 journal, got %+v, verifications=%v", j.entries, j.verifications)
			}
			next, p := writer(brokeredIssuedID, brokeredOtherJob)
			p.resume = func(snapshot string) (providers.ResumeMode, error) {
				if snapshot != brokeredJournalID {
					t.Errorf("unexpected resume %q", snapshot)
				}
				if mode == "same-job" {
					return providers.ResumeWrite, nil
				}
				return providers.ResumeTakeover, nil
			}
			wantKind := selectionComplete
			var uploads int32
			reads := 1
			switch mode {
			case "ordinary":
				next.config.Seed = nil
				// HEAD confirms the upload, so nothing is read back.
				wantKind, reads = "", 0
			case "auto":
				wantKind = ""
			case "same-job":
				next.config.JobID = first.config.JobID
				// No further data transfer is required on a same-job retry.
				p.remaining.Store(0)
				wantKind, reads = "", 0
			case "auto-calls":
				p.readErr = providers.ErrSeedCallsLimit
				wantKind, reads = checkpointKind, 0
			default:
				block.AutoSlice, block.SeriesID = false, seriesID
				block.Ordinal, block.BaseEpoch = 2, 1
				switch mode {
				case "changed":
					rewriteKeepingStat(t, source, "xyz")
					uploads, reads = 1, 0
				case "missing":
					delete(s.store.files, entry.BackupPath)
					uploads = 1
				case "calls", "objects":
					p.readErr = providers.ErrSeedCallsLimit
					if mode == "objects" {
						p.readErr = providers.ErrSeedObjectsLimit
					}
					wantKind, reads = checkpointKind, 0
				}
			}
			retry := &streamRun{budget: 1024, resumePlain: true}
			job, err := next.runWithPass(t.Context(), nil, retry)
			if err != nil || job.Snapshot == nil || job.Snapshot.ID != brokeredJournalID || job.Snapshot.CoverageKind != wantKind {
				t.Fatalf("resume want %q, got %+v, %v", wantKind, job.Snapshot, err)
			}
			if p.puts.Load() != uploads || p.storedDigests != reads {
				t.Errorf("PUTs=%d readbacks=%d want %d/%d", p.puts.Load(), p.storedDigests, uploads, reads)
			}
			if p.readErr != nil && (job.SeedResult.StopReason != strings.TrimPrefix(mode, "auto-") || job.SeedResult.BytesRemaining != 3) {
				t.Fatalf("incomplete readback: %+v", job.SeedResult)
			}
			if (mode == "auto" || mode == "same-job") && !job.SeedResult.Fit {
				t.Fatal("auto resume did not report a fit")
			}
			var manifest Snapshot
			if err := json.Unmarshal(s.store.files[path.Join(snapshotRootDir, brokeredJournalID, snapshotManifestKey)], &manifest); err != nil {
				t.Fatal(err)
			}
			found := false
			for _, f := range manifest.Files {
				if journalEntryKey(f) == source {
					found = true
					expected := "abc"
					if mode == "changed" {
						expected = "xyz"
					}
					if f.BackupPath != entry.BackupPath || string(s.store.files[f.BackupPath]) != expected || f.Checksum != digestBytes([]byte(expected)).SHA256 {
						t.Fatalf("wrong stored entry %+v", f)
					}
				}
			}
			if found != (p.readErr == nil) {
				t.Fatalf("interrupted file in manifest=%t", found)
			}
		})
	}
}

func TestAutoSliceJournalKeys(t *testing.T) {
	s := &decisionSpool{prefix: path.Join(snapshotRootDir, brokeredJournalID), verifier: &resumeVerifier{resumePlain: true}}
	small := backupFile{snapshotPath: "path_0/entry"}
	long := backupFile{snapshotPath: "path_0/" + strings.Repeat("a", 1025)}
	for _, tc := range []struct {
		file backupFile
		key  string
		want bool
	}{
		{small, s.natural(small), true},
		{small, caseTwinBackupPath(s.prefix, small.snapshotPath), true},
		{long, longNameBackupPath(s.prefix, long.snapshotPath), true},
		{small, caseTwinBackupPath(s.prefix, "path_1/entry"), false},
		{small, longNameBackupPath(s.prefix, small.snapshotPath), false},
		{long, longNameBackupPath("other", long.snapshotPath), false},
	} {
		if got := s.seedReceiptMatches(tc.file, journalEntryLine{SnapshotFile: SnapshotFile{BackupPath: tc.key}}); got != tc.want {
			t.Errorf("key %s reusable=%t want %t", tc.key, got, tc.want)
		}
	}
}
