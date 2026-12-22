package backup

import (
	"path"
	"testing"
	"time"

	"github.com/breeze-rmm/agent/internal/backup/providers"
)

// A continuation may encounter the plain journal left by an interrupted
// trial. A same-job retry still has to verify both copies in reconcile mode.
func TestAutoSlicePlainJournal(t *testing.T) {
	for _, tc := range []struct {
		name              string
		standing, changed bool
		stored            string
		reuse             bool
		reads             int
	}{
		{"same job", false, false, "abc", true, 1},
		{"stored copy changed", false, false, "xyz", false, 1},
		{"standing record, source changed", true, true, "abc", false, 0},
		{"standing record, stored copy changed", true, false, "xyz", false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			j, _, err := openSnapshotJournal(dir, "store", journalMaxAge)
			if err != nil {
				t.Fatal(err)
			}
			defer j.Abandon()
			src := settledFile(t, dir, "src", "abc")
			entry := journaledEntry(t, src, j.snapshotID, "abc")
			if err := j.Record(entry); err != nil {
				t.Fatal(err)
			}
			if tc.standing {
				rec := journalVerification{StoredObjectCheck: storedCheckOK, VerifiedAt: time.Now().UTC(), BaseGeneration: j.baseGeneration()}
				if err := j.recordVerification(entry, rec); err != nil {
					t.Fatal(err)
				}
			}
			if tc.changed {
				rewriteKeepingStat(t, src, "xyz")
			}
			issuer := &digestIssuer{fakeIssuer: newFakeIssuer(j.snapshotID), t: t, seed: true}
			p := &plainReplayWriter{seriesWriter: &seriesWriter{checkpointSession: &checkpointSession{digestIssuer: issuer}}}
			p.backing.files[entry.BackupPath] = []byte(tc.stored)
			v := newResumeVerifier(j, p, j.snapshotID)
			v.resumePlain = true
			if _, standing := v.standingRecord(src, entry); v.verifyStored || !v.plainReconcile(entry) || standing != tc.standing {
				t.Fatalf("journal fixture: verifyStored=%t, standing=%t", v.verifyStored, standing)
			}
			reuse, checked, err := v.reusable(t.Context(), backupFile{sourcePath: src, size: 3, modTime: entry.ModTime}, entry)
			if err != nil || !checked || reuse != tc.reuse || p.storedDigests != tc.reads {
				t.Fatalf("reuse=%t checked=%t reads=%d: %v", reuse, checked, p.storedDigests, err)
			}
		})
	}
}

func TestAutoSliceResumeBudget(t *testing.T) {
	for _, mode := range []string{"auto takeover", "same job reconcile"} {
		t.Run(mode, func(t *testing.T) {
			s := newSeriesServer(t, 1)
			id := s.next.SeriesID
			autoTrial(t, s)
			src := settledFile(t, s.root, "new", "abc")
			issuer := newFakeIssuer(brokeredIssuedID)
			issuer.backing = s.store
			p := &plainReplayWriter{seriesWriter: &seriesWriter{
				checkpointSession: &checkpointSession{digestIssuer: &digestIssuer{fakeIssuer: issuer, t: t, single: "A", identity: "series-store"}},
				until:             time.Now().Add(24 * time.Hour),
			}}
			m := seedFixtureManager(p, s.root, s.stage, testJobID)
			m.config.BaseSnapshotID, m.config.BaseAttestation = &s.base, s.att
			m.config.Seed = &SeedConfig{ConfigID: "cfg", Block: &s.next}
			priorJob := brokeredOtherJob
			resume := providers.ResumeTakeover
			if mode == "same job reconcile" {
				priorJob, resume = testJobID, providers.ResumeWrite
				s.next.AutoSlice, s.next.SeriesID, s.next.Ordinal, s.next.BaseEpoch = false, id, 2, 1
			}
			p.resume = func(string) (providers.ResumeMode, error) { return resume, nil }
			entry := journaledEntry(t, src, brokeredJournalID, "abc")
			entry.BackupPath = path.Join(snapshotRootDir, brokeredJournalID, snapshotFilesDir, "path_0", "new.gz")
			p.backing.files[entry.BackupPath] = []byte("abc")
			seedBrokeredJournal(t, s.stage, journalIdentity(p, m.config.Paths), brokeredJournalID, priorJob, s.base, entry)
			// No object allowance remains, even for a read-back that would match.
			p.remaining.Store(0)
			j, err := m.runWithPass(t.Context(), nil, &streamRun{budget: 1024, resumePlain: true})
			if err != nil || j.Snapshot == nil || j.Snapshot.ID != brokeredJournalID ||
				j.Snapshot.CoverageKind != checkpointKind || j.SeedResult.StopReason != "objects" || j.SeedResult.BytesRemaining != 3 ||
				p.storedDigests != 0 || p.puts.Load() != 0 {
				t.Fatalf("reads=%d uploads=%d job=%+v: %v", p.storedDigests, p.puts.Load(), j, err)
			}
		})
	}
}
